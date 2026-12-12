// The deterministic validator. Pure functions: no files, network or model.
// The error messages are sent back to the agent for its repair attempt, so each one says
// what to change.
import type { Issue } from './backend/types.ts';
import type { ToolCallRecord } from './logger.ts';
import { type Decision, type RepoConfig, TriageOutput, type TriageResult } from './schemas.ts';

/** What the result is checked against. */
export interface Fixtures {
  files: ReadonlyMap<string, string>; // path as cited → content without line numbers
  issues: ReadonlyMap<number, Issue>;
  repoConfig: RepoConfig;
}

export interface Validation {
  ok: boolean;
  errors: string[];
}

const DECISIONS = TriageOutput.shape.result.options.map((option) => option.shape.decision.value);

// Rule 7: only a new_bug is a confirmed bug, so only it can have a severity.
const NO_SEVERITY: Decision[] = ['duplicate', 'needs_info', 'not_a_bug', 'out_of_scope'];

// Rule 6: each inner list is a requirement, met by a successful call to any of its tools.
// Exported for the evaluation's trajectory grader, so the two checks can't drift apart.
export const REQUIRED_CALLS: Record<Decision, string[][]> = {
  new_bug: [['search_issues'], ['read_file']],
  not_a_bug: [['search_issues'], ['read_file']],
  needs_info: [['search_issues'], ['read_file']],
  duplicate: [['search_issues', 'get_issue']],
  out_of_scope: [],
};

/**
 * Rule 1: submit_result was called, once, with schema-valid arguments.
 * Takes the raw argument string of every submit_result call the model made.
 */
export function parseSubmission(calls: string[]): { result?: TriageResult; errors: string[] } {
  const fail = (...errors: string[]) => ({ errors });
  if (calls.length === 0) {
    return fail('You did not call submit_result. Finish by calling submit_result with {"result": {...}}; do not answer in plain text.');
  }
  if (calls.length > 1) return fail(`You called submit_result ${calls.length} times. Call it exactly once.`);

  let args: unknown;
  try {
    args = JSON.parse(calls[0]);
  } catch {
    return fail('The submit_result arguments are not valid JSON. Send one JSON object: {"result": {...}}.');
  }
  const parsed = TriageOutput.safeParse(args);
  if (parsed.success) return { result: parsed.data.result, errors: [] };

  const errors = parsed.error.issues.map((issue) => {
    const where = issue.path.join('.') || 'arguments';
    if (where === 'result.decision') return `Invalid result.decision: it must be one of ${DECISIONS.join(', ')}.`;
    return `Invalid ${where}: ${issue.message}.`;
  });
  // The messages above name one problem each. Also give the whole shape, so the one
  // repair attempt doesn't fix one field and miss the next.
  const decision = (args as { result?: { decision?: unknown } } | null)?.result?.decision;
  const chosen = TriageOutput.shape.result.options.find((option) => option.shape.decision.value === decision);
  if (chosen) {
    const fields = Object.entries(chosen.shape).map(([name, schema]) =>
      schema.safeParse(undefined).success ? `${name} (optional)` : name,
    );
    errors.push(`Send {"result": {...}} with exactly these fields for ${decision}: ${fields.join(', ')}.`);
  } else {
    errors.push('Send {"result": {...}} with exactly the fields of the chosen decision.');
  }
  return fail(...errors);
}

const normalise = (text: string) => text.replace(/\s+/g, ' ').trim();
const shorten = (text: string) => (text.length > 120 ? `${text.slice(0, 120)}…` : text);

function quoteIn(quote: string, ...texts: string[]): boolean {
  const wanted = normalise(quote);
  // A blank quote is a substring of everything, so it proves nothing.
  return wanted !== '' && texts.some((text) => normalise(text).includes(wanted));
}

/** Rules 2–7, for a result that already passed rule 1. */
export function validate(result: TriageResult, toolCalls: ToolCallRecord[], fixtures: Fixtures): Validation {
  const { files, issues, repoConfig } = fixtures;
  const errors: string[] = [];
  const noFile = (field: string, path: string) =>
    `${field}: file not found: ${path}. Use a path exactly as returned by list_files.`;
  const noIssue = (field: string, number: number) =>
    `${field}: issue #${number} does not exist. Use search_issues to find real issue numbers.`;

  // Rule 2: only allowed values.
  for (const label of result.labels) {
    if (!repoConfig.labels.includes(label)) {
      errors.push(`Label "${label}" is not allowed. Choose from: ${repoConfig.labels.join(', ')}.`);
    }
  }
  const components = [...repoConfig.components, 'unknown'];
  if (!components.includes(result.component)) {
    errors.push(`Component "${result.component}" is not allowed. Choose from: ${components.join(', ')}.`);
  }
  if (!repoConfig.severities.includes(result.severity)) {
    errors.push(`Severity "${result.severity}" is not allowed. Choose from: ${repoConfig.severities.join(', ')}.`);
  }

  // Rules 3 and 4: every quote really is where it says it is.
  for (const item of result.evidence) {
    if (item.source === 'file') {
      const content = files.get(item.path);
      if (content === undefined) errors.push(noFile('Evidence', item.path));
      else if (!quoteIn(item.quote, content)) {
        errors.push(
          `Quote not found in ${item.path}: '${shorten(item.quote)}'. Quote text exactly as returned by read_file, without the "<number> | " prefix and without "...": copy one whole line.`,
        );
      }
    } else {
      const issue = issues.get(item.number);
      if (!issue) errors.push(noIssue('Evidence', item.number));
      else if (!quoteIn(item.quote, issue.title, issue.body)) {
        errors.push(
          `Quote not found in issue #${item.number}: '${shorten(item.quote)}'. Quote text exactly from its title or body, as returned by get_issue.`,
        );
      }
    }
  }
  if (result.decision === 'duplicate') {
    for (const number of result.duplicate_of) {
      if (!issues.has(number)) errors.push(noIssue('duplicate_of', number));
    }
  }

  // Rule 5: referenced files exist.
  if (result.decision === 'new_bug') {
    for (const { path } of result.likely_files) {
      if (!files.has(path)) errors.push(noFile('likely_files', path));
    }
    const fix = result.suggested_fix;
    if (fix && !files.has(fix.path)) errors.push(noFile('suggested_fix', fix.path));
  }

  // Rule 6: the required investigation happened. Failed calls don't count.
  const succeeded = new Set(toolCalls.filter((call) => !call.error).map((call) => call.name));
  for (const anyOf of REQUIRED_CALLS[result.decision]) {
    if (!anyOf.some((name) => succeeded.has(name))) {
      // Say why earlier tries failed, or the model repeats them.
      const failure = toolCalls.findLast((call) => anyOf.includes(call.name))?.error;
      errors.push(
        `Decision ${result.decision} requires a successful ${anyOf.join(' or ')} call, and there is none. Call it, wait for its result, then call submit_result in a later reply.` +
          (failure ? ` Your last try failed: ${failure}` : ''),
      );
    }
  }

  // Rule 7: consistency.
  if (result.decision === 'new_bug' && !result.evidence.some((item) => item.source === 'file')) {
    errors.push('new_bug needs at least one file quote in evidence. Read the file with read_file and quote a line.');
  }
  if (result.decision === 'duplicate') {
    for (const number of result.duplicate_of) {
      if (!result.evidence.some((item) => item.source === 'issue' && item.number === number)) {
        errors.push(`duplicate_of includes #${number} but evidence has no quote from issue #${number}. Add one.`);
      }
    }
  }
  if (NO_SEVERITY.includes(result.decision) && result.severity !== 'none') {
    errors.push(`Severity must be "none" for ${result.decision}, not "${result.severity}". Only new_bug has a severity.`);
  }

  return { ok: errors.length === 0, errors };
}
