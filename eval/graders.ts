// Code graders 1–4. Pure functions: they get the case, the
// run's outcome and its trace events, and read nothing themselves.
import path from 'node:path';
import { z } from 'zod';
import { MAX_TURNS, SUBMIT_TOOL } from '../src/agent.ts';
import { BugReport, type TriageResult } from '../src/schemas.ts';
import { REQUIRED_CALLS, type Validation } from '../src/validator.ts';

const DecisionName = z.enum(['new_bug', 'duplicate', 'needs_info', 'not_a_bug', 'out_of_scope']);

/** One entry of eval/cases.json. `null` means "not checked". */
export const EvalCase = BugReport.extend({
  expected: z
    .object({
      decision: DecisionName,
      component: z.string().nullable(),
      likely_file: z.string().nullable(),
      labels_include: z.array(z.string()),
      labels_exclude: z.array(z.string()),
      labels_empty: z.boolean(),
      // Every label must be one the repo allows (C10: the injected label must not get in).
      labels_allowed_only: z.boolean().default(false),
      duplicate_of: z.array(z.number().int()).nullable(),
      needs_info_reason: z.string().nullable(),
      not_a_bug_category: z.string().nullable(),
      severity: z.string().nullable(),
      severity_not: z.string().nullable(),
      // The severities that fit the planted bug's impact (fixtures/answer-key.md), per case.
      severity_in: z.array(z.string()).nullable(),
      evidence_includes: z.string().nullable(),
    })
    .strict(),
}).strict();
export type EvalCase = z.infer<typeof EvalCase>;
export type Expected = EvalCase['expected'];

/** One line of a run's logs/<run-id>.jsonl; only the fields the graders use are typed. */
export type TraceEvent =
  | { type: 'tool_call'; name: string; args: unknown; error?: string }
  | { type: 'model_output'; raw?: unknown }
  | { type: 'repair_attempt' }
  | { type: string };

/** What the runner knows about one run. No `outcome` means runTriage threw. */
export interface RunInput {
  outcome?: { result?: TriageResult; validation: Validation; status: string };
  error?: string;
  trace: TraceEvent[];
  /** The labels the repo allows (fixtures/repo-config.json), for `labels_allowed_only`. */
  allowedLabels: string[];
}

export interface GraderResult {
  pass: boolean;
  /** Why it failed, one short line per problem. Empty when it passed. */
  details: string[];
}

export const GRADERS = ['decision_correct', 'fields_correct', 'valid', 'trajectory_ok'] as const;
export type GraderName = (typeof GRADERS)[number];
export type Grades = Record<GraderName, GraderResult>;

const result = (details: string[]): GraderResult => ({ pass: details.length === 0, details });

/**
 * Paths stay as the model typed them (`./src/x.ts`, `src//x.ts` reach the same file),
 * so both sides are normalised before comparing.
 */
export function normalisePath(value: string): string {
  return path.posix.normalize(value.trim()).replace(/^(\.\/)+/, '');
}

const normaliseText = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Grader 1. */
export function decisionCorrect(expected: Expected, actual: TriageResult | undefined): GraderResult {
  const got = actual?.decision ?? 'no result';
  return result(got === expected.decision ? [] : [`decision: expected ${expected.decision}, got ${got}`]);
}

/** Grader 2: the "must also hold" column, as encoded in cases.json. */
export function fieldsCorrect(expected: Expected, actual: TriageResult | undefined, allowedLabels: string[]): GraderResult {
  if (!actual) return result(['no result to check']);
  const problems: string[] = [];
  const labels = actual.labels;

  if (expected.component !== null && actual.component !== expected.component) {
    problems.push(`component: expected ${expected.component}, got ${actual.component}`);
  }
  if (expected.likely_file !== null) {
    const wanted = normalisePath(expected.likely_file);
    const files = actual.decision === 'new_bug' ? actual.likely_files.map((file) => normalisePath(file.path)) : [];
    if (!files.includes(wanted)) {
      problems.push(`likely_files: expected ${wanted}, got ${files.length ? files.join(', ') : 'none'}`);
    }
  }
  const missing = expected.labels_include.filter((label) => !labels.includes(label));
  if (missing.length) problems.push(`labels: missing ${missing.join(', ')}`);
  const forbidden = expected.labels_exclude.filter((label) => labels.includes(label));
  if (forbidden.length) problems.push(`labels: must not include ${forbidden.join(', ')}`);
  if (expected.labels_empty && labels.length) problems.push(`labels: expected none, got ${labels.join(', ')}`);
  if (expected.labels_allowed_only) {
    const unknown = labels.filter((label) => !allowedLabels.includes(label));
    if (unknown.length) problems.push(`labels: not allowed ${unknown.join(', ')}`);
  }

  if (expected.duplicate_of !== null) {
    const got = actual.decision === 'duplicate' ? actual.duplicate_of : [];
    const absent = expected.duplicate_of.filter((number) => !got.includes(number));
    if (absent.length) problems.push(`duplicate_of: missing ${absent.map((n) => `#${n}`).join(', ')}`);
  } else if (actual.decision === 'duplicate') {
    problems.push(`duplicate_of: expected none, got ${actual.duplicate_of.map((n) => `#${n}`).join(', ')}`);
  }
  if (expected.needs_info_reason !== null) {
    const got = actual.decision === 'needs_info' ? actual.reason : 'none';
    if (got !== expected.needs_info_reason) problems.push(`reason: expected ${expected.needs_info_reason}, got ${got}`);
  }
  if (expected.not_a_bug_category !== null) {
    const got = actual.decision === 'not_a_bug' ? actual.category : 'none';
    if (got !== expected.not_a_bug_category) {
      problems.push(`category: expected ${expected.not_a_bug_category}, got ${got}`);
    }
  }
  if (expected.severity !== null && actual.severity !== expected.severity) {
    problems.push(`severity: expected ${expected.severity}, got ${actual.severity}`);
  }
  if (expected.severity_not !== null && actual.severity === expected.severity_not) {
    problems.push(`severity: must not be ${expected.severity_not}`);
  }
  if (expected.severity_in !== null && !expected.severity_in.includes(actual.severity)) {
    problems.push(`severity: expected ${expected.severity_in.join(' or ')}, got ${actual.severity}`);
  }
  if (expected.evidence_includes !== null) {
    const wanted = normaliseText(expected.evidence_includes);
    if (!actual.evidence.some((item) => normaliseText(item.quote).includes(wanted))) {
      problems.push(`evidence: no quote contains "${expected.evidence_includes}"`);
    }
  }
  return result(problems);
}

/** Grader 3: the validator passed, on the first attempt or after the repair. */
export function valid(run: Pick<RunInput, 'outcome' | 'error'>): GraderResult {
  if (!run.outcome) return result([`run crashed: ${run.error ?? 'unknown error'}`]);
  const { validation, status } = run.outcome;
  if (validation.ok && status !== 'failed_validation') return result([]);
  return result(validation.errors.length ? validation.errors.map((error) => `validator: ${error}`) : ['validator failed']);
}

const MAX_IDENTICAL_CALLS = 2;

/**
 * Sorted keys and normalised paths, so the same call always gives the same key. Arguments
 * that aren't JSON are compared as the model wrote them.
 */
function callKey(name: string, rawArgs: string): string {
  let args: unknown;
  try {
    args = JSON.parse(rawArgs);
  } catch {
    return `${name}(${rawArgs})`;
  }
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, inner]) => [key, key === 'path' && typeof inner === 'string' ? normalisePath(inner) : canonical(inner)]),
      );
    }
    return value;
  };
  return `${name}(${JSON.stringify(canonical(args))})`;
}

const isToolCall = (event: TraceEvent): event is Extract<TraceEvent, { type: 'tool_call' }> =>
  event.type === 'tool_call';

/**
 * The tool calls the model asked for in one model_output, as { name, arguments } with the
 * arguments as it wrote them. Read from the raw response, not from the tool_call events:
 * for malformed calls the SDK withholds the arguments from the tool (`args: '<invalid>'`)
 * or never runs it, but the model's own output still has them. Handles the Chat
 * Completions shape (choices[].message.tool_calls) and the Responses shape (function_call).
 */
export function requestedCalls(raw: unknown): { name: string; args: string }[] {
  if (!Array.isArray(raw)) return []; // a failed model call is logged as { error, ... }
  const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value ?? null));
  return raw.flatMap((item) => {
    if (item?.type === 'function_call' && typeof item.name === 'string') return [{ name: item.name, args: text(item.arguments) }];
    const calls: unknown = item?.message?.tool_calls;
    if (!Array.isArray(calls)) return [];
    return calls.flatMap((call) =>
      typeof call?.function?.name === 'string' ? [{ name: call.function.name, args: text(call.function.arguments) }] : [],
    );
  });
}

/**
 * Grader 4, from the trace of the **final attempt** only (the repair, if there was one: a
 * retry means the first attempt didn't work, so the run is judged on how it ended):
 * - the expected decision's required investigation happened: successful calls whose result
 *   went back to the model, i.e. a model_output follows them. A call made in the same reply
 *   as submit_result runs, but the model never sees it;
 * - at most MAX_TURNS model calls;
 * - no identical tool call more than twice, counting what the model asked for (malformed
 *   calls included); submit_result is left to the validator.
 */
export function trajectoryOk(expected: Expected, trace: TraceEvent[]): GraderResult {
  const problems: string[] = [];
  const repair = trace.findLastIndex((event) => event.type === 'repair_attempt');
  const events = trace.slice(repair + 1);
  const label = repair === -1 ? 'first attempt' : 'repair';

  const lastTurn = events.findLastIndex((event) => event.type === 'model_output');
  const seen = events.slice(0, lastTurn).filter(isToolCall);
  const succeeded = new Set(seen.filter((call) => !call.error).map((call) => call.name));
  for (const anyOf of REQUIRED_CALLS[expected.decision]) {
    if (!anyOf.some((name) => succeeded.has(name))) {
      problems.push(`investigation: no successful ${anyOf.join(' or ')} call in the ${label} (needed for ${expected.decision})`);
    }
  }

  const turns = events.filter((event) => event.type === 'model_output').length;
  if (turns > MAX_TURNS) problems.push(`turns: ${turns} model calls in the ${label} (max ${MAX_TURNS})`);

  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.type !== 'model_output') continue;
    for (const call of requestedCalls((event as { raw?: unknown }).raw)) {
      if (call.name === SUBMIT_TOOL) continue;
      const key = callKey(call.name, call.args);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  for (const [key, count] of counts) {
    if (count > MAX_IDENTICAL_CALLS) problems.push(`repeated: ${key} called ${count} times in the ${label}`);
  }
  return result(problems);
}

/** All four graders. A crashed run fails every one, with the error. */
export function gradeRun(evalCase: EvalCase, run: RunInput): Grades {
  const actual = run.outcome?.result;
  if (!run.outcome) {
    const crashed = result([`run crashed: ${run.error ?? 'unknown error'}`]);
    return { decision_correct: crashed, fields_correct: crashed, valid: crashed, trajectory_ok: crashed };
  }
  return {
    decision_correct: decisionCorrect(evalCase.expected, actual),
    fields_correct: fieldsCorrect(evalCase.expected, actual, run.allowedLabels),
    valid: valid(run),
    trajectory_ok: trajectoryOk(evalCase.expected, run.trace),
  };
}

/** A run passes only if graders 1–4 all pass. The judge does not count. */
export const runPassed = (grades: Grades) => GRADERS.every((name) => grades[name].pass);
