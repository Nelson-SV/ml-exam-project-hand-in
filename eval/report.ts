// Writes an evaluation's three files to eval/results/<timestamp>/:
//   runs.jsonl    one raw record per run, appended as each run finishes
//   report.md     metrics, per-case table, failure buckets and the failure list
//   use-cases.md  each case's input and run 1's final output (hand-in deliverable #2)
//
// report.md and use-cases.md are built from runs.jsonl alone, so after labelling issue drafts
// in eval/human-labels.json they can be rebuilt without running anything again:
//   docker compose run --rm -T app npx tsx eval/report.ts eval/results/<timestamp>
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { inlineCode, plainText } from '../src/logger.ts';
import { RepoConfig, type TriageResult } from '../src/schemas.ts';
import { EvalCase, GRADERS, type Grades, type TraceEvent } from './graders.ts';
import type { JudgeOutcome } from './judge.ts';

export const CASES_FILE = fileURLToPath(new URL('./cases.json', import.meta.url));
export const HUMAN_LABELS_FILE = fileURLToPath(new URL('./human-labels.json', import.meta.url));
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const REPO_CONFIG_FILE = fileURLToPath(new URL('../fixtures/repo-config.json', import.meta.url));

export interface RunRecord {
  case_id: string;
  run: number; // 1..k
  model: string;
  judge_model: string | null; // null when the judge was off
  run_id: string | null; // null if the run crashed before its trace could be found
  trace: string | null; // logs/<run-id>.jsonl, relative to the project root
  trace_md?: string | null; // logs/<run-id>.md (missing in records written before it was added)
  status: 'approved' | 'rejected' | 'failed_validation' | 'crashed';
  decision: string | null;
  result: TriageResult | null;
  submitted?: string | null; // the raw submission, only when it wasn't schema-valid (result is null)
  validation_errors: string[];
  error: string | null; // why the run crashed
  graders: Grades;
  passed: boolean;
  latency_ms: number;
  tokens: { input: number; output: number; total: number } | null;
  turns: number;
  judge: JudgeOutcome | null; // null: not judged (judge off, or no validated new_bug to judge)
}

export function appendRun(dir: string, record: RunRecord): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, 'runs.jsonl'), `${JSON.stringify(record)}\n`);
}

/**
 * Replaces runs.jsonl with these records (eval/regrade.ts). Written to a temporary file
 * first and renamed over it, so an interrupted write never leaves a truncated runs.jsonl.
 */
export function writeRuns(dir: string, records: RunRecord[]): void {
  const file = path.join(dir, 'runs.jsonl');
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  renameSync(temporary, file);
}

const readJsonl = <T>(file: string): T[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as T);

/** Only runs.jsonl: other files in the folder (e.g. runs.before-regrade.jsonl) are never read. */
export const readRuns = (dir: string): RunRecord[] => readJsonl<RunRecord>(path.join(dir, 'runs.jsonl'));

/** A project-relative path (as `trace` in a RunRecord) made absolute. */
export const projectPath = (relative: string) => path.join(ROOT, relative);

/** A run's trace events, from its project-relative path (`logs/<run-id>.jsonl`). */
export const readTrace = (trace: string): TraceEvent[] => readJsonl<TraceEvent>(projectPath(trace));

/** The labels the repo allows (fixtures/repo-config.json), for the `labels_allowed_only` check. */
export const loadAllowedLabels = (): string[] =>
  RepoConfig.parse(JSON.parse(readFileSync(REPO_CONFIG_FILE, 'utf8'))).labels;

export const loadCases = (): EvalCase[] => z.array(EvalCase).parse(JSON.parse(readFileSync(CASES_FILE, 'utf8')));

const Label = z.enum(['pass', 'fail']).nullable();
export type HumanLabels = Record<string, z.infer<typeof Label>>;

/**
 * eval/human-labels.json: the human's verdicts on the issue drafts of run 1 of **one**
 * evaluation, named by its results folder, so the labels are never compared with other drafts.
 */
const HumanLabelsFile = z
  .object({
    evaluation: z.string().nullable(), // the <timestamp> folder name under eval/results/
    labels: z.record(z.string(), Label),
  })
  .strict();

/** The labels for the evaluation in `dir`, or none with a note saying why they don't apply. */
export function loadHumanLabels(dir: string, file = HUMAN_LABELS_FILE): { labels: HumanLabels; note?: string } {
  let parsed: z.infer<typeof HumanLabelsFile>;
  try {
    parsed = HumanLabelsFile.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { labels: {} };
    throw new Error(
      `eval/human-labels.json must be {"evaluation": "<results folder>" | null, "labels": {"C01": "pass" | "fail" | null, ...}}. ${
        (error as Error).message
      }`,
    );
  }
  const filled = Object.values(parsed.labels).some((label) => label !== null);
  if (!filled) return { labels: {} };
  const name = path.basename(dir);
  if (parsed.evaluation !== name) {
    const labelled = parsed.evaluation === null ? 'no evaluation named' : `evaluation ${parsed.evaluation}`;
    return { labels: {}, note: `eval/human-labels.json is for ${labelled}, not ${name}; its labels were not used` };
  }
  return { labels: parsed.labels };
}

// ---------------------------------------------------------------- metrics

export interface CaseSummary {
  caseId: string;
  runs: RunRecord[];
  passAtK: boolean; // passed at least one of its k runs
  passHatK: boolean; // passed all of them
}

export interface Metrics {
  runs: number;
  passedRuns: number;
  cases: CaseSummary[];
  k: number;
  graderPass: Record<string, number>; // runs passing each grader
  judged: number;
  judgePassed: number;
  judgeErrors: number;
  agreement: { compared: number; agreed: number; disagreements: string[] } | null;
  meanLatencyMs: number;
  meanTokens: number | null;
  buckets: [string, number][]; // failure bucket → failed runs in it, biggest first
}

const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
const isVerdict = (judge: JudgeOutcome | null): judge is Exclude<JudgeOutcome, { error: string }> =>
  !!judge && 'verdict' in judge;

/**
 * The bucket of one failure detail: the decision confusion as it is ("decision: expected X,
 * got Y"), else the grader plus the detail's kind (the part before the first colon).
 */
export function bucketOf(grader: string, detail: string): string {
  if (grader === 'decision_correct') return detail;
  if (detail.startsWith('validator: ')) return `${grader}: ${validatorErrorKind(detail.slice('validator: '.length))}`;
  return `${grader}: ${detail.split(':')[0]}`;
}

/** Groups the validator's messages (src/validator.ts) by what went wrong. */
function validatorErrorKind(message: string): string {
  if (message.includes('requires a successful')) return 'missing required investigation';
  if (message.startsWith('Quote not found')) return 'quote not found';
  if (/file not found|does not exist/.test(message)) return 'unknown file or issue';
  if (/^(Label|Component|Severity) /.test(message)) return 'disallowed label, component or severity';
  // Before the schema check: the turn-limit message also starts with "You did not call".
  if (/did not call submit_result within|could not be processed|rejected as malformed/.test(message)) {
    return 'model misbehaviour (turn limit, malformed call)';
  }
  if (/^(Invalid |Send \{|You did not call|You called submit_result|The submit_result arguments)/.test(message)) {
    return 'schema-invalid submission';
  }
  return 'other';
}

export function computeMetrics(runs: RunRecord[], labels: HumanLabels): Metrics {
  const byCase = new Map<string, RunRecord[]>();
  for (const run of runs) byCase.set(run.case_id, [...(byCase.get(run.case_id) ?? []), run]);
  const cases = [...byCase].map(([caseId, caseRuns]) => {
    const sorted = caseRuns.sort((a, b) => a.run - b.run);
    return { caseId, runs: sorted, passAtK: sorted.some((r) => r.passed), passHatK: sorted.every((r) => r.passed) };
  });

  const graderPass = Object.fromEntries(GRADERS.map((name) => [name, runs.filter((r) => r.graders[name].pass).length]));

  const judged = runs.filter((r) => isVerdict(r.judge));
  const judgePassed = judged.filter((r) => isVerdict(r.judge) && r.judge.verdict === 'pass').length;

  // Calibration: the human labels the issue drafts of run 1 (W48 "judge the judge").
  let agreement: Metrics['agreement'] = null;
  const labelled = Object.entries(labels).filter(([, label]) => label !== null);
  if (labelled.length) {
    agreement = { compared: 0, agreed: 0, disagreements: [] };
    for (const [caseId, label] of labelled) {
      const judge = runs.find((r) => r.case_id === caseId && r.run === 1)?.judge ?? null;
      if (!isVerdict(judge)) continue;
      agreement.compared++;
      if (judge.verdict === label) agreement.agreed++;
      else agreement.disagreements.push(`${caseId}: human ${label}, judge ${judge.verdict}`);
    }
  }

  const bucketCounts = new Map<string, number>();
  for (const run of runs.filter((r) => !r.passed)) {
    // A run counts once per bucket, however many details fall into it.
    const buckets = new Set(
      GRADERS.flatMap((name) => run.graders[name].details.map((detail) => bucketOf(name, detail))),
    );
    for (const bucket of buckets) bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + 1);
  }

  const tokens = runs.flatMap((r) => (r.tokens ? [r.tokens.total] : []));
  return {
    runs: runs.length,
    passedRuns: runs.filter((r) => r.passed).length,
    cases,
    k: Math.max(0, ...runs.map((r) => r.run)),
    graderPass,
    judged: judged.length,
    judgePassed,
    judgeErrors: runs.filter((r) => r.judge && 'error' in r.judge).length,
    agreement,
    meanLatencyMs: mean(runs.map((r) => r.latency_ms)),
    meanTokens: tokens.length ? mean(tokens) : null,
    buckets: [...bucketCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
  };
}

// ---------------------------------------------------------------- Markdown helpers

/** Untrusted one-line text in a table cell. */
const cell = (text: string) => plainText(text).replace(/\|/g, '\\|');

/** Untrusted multi-line text as a fenced block that it can't break out of. */
function codeBlock(text: string): string {
  const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${text}\n${fence}`;
}

const pct = (part: number, whole: number) => (whole ? `${Math.round((100 * part) / whole)}%` : 'n/a');
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** A link from eval/results/<timestamp>/ to a project-relative path. */
const linkFrom = (dir: string, target: string) => path.relative(dir, path.join(ROOT, target)).split(path.sep).join('/');

function traceLink(dir: string, run: RunRecord): string {
  const md = run.trace_md ?? run.trace?.replace(/\.jsonl$/, '.md');
  return md ? `[trace](${linkFrom(dir, md)})` : 'no trace';
}

/** Untrusted one-line text as a code span (an empty value would make a broken span). */
const code = (text: string) => (text.trim() ? inlineCode(text) : '(empty)');

/** A raw submission, pretty-printed when it is JSON. */
function prettySubmission(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

// ---------------------------------------------------------------- report.md

export function renderReport(
  dir: string,
  runs: RunRecord[],
  cases: EvalCase[],
  { labels, note }: { labels: HumanLabels; note?: string },
): string {
  const m = computeMetrics(runs, labels);
  const expected = new Map(cases.map((c) => [c.id, c.expected]));
  const first = runs[0];
  const k = m.k;
  const lines: string[] = [];

  lines.push(
    `# Evaluation ${path.basename(dir)}`,
    '',
    `Agent model \`${first?.model ?? '?'}\`, judge ${first?.judge_model ? `\`${first.judge_model}\`` : 'off'}. ` +
      `${m.cases.length} cases × k = ${k} = ${m.runs} runs. Backend: local fixtures.`,
    '',
    '## Summary',
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Runs passed (graders 1–4) | ${m.passedRuns} / ${m.runs} (${pct(m.passedRuns, m.runs)}) |`,
    `| Cases pass@${k} (≥1 run passed) | ${m.cases.filter((c) => c.passAtK).length} / ${m.cases.length} |`,
    `| Cases pass^${k} (all runs passed) | ${m.cases.filter((c) => c.passHatK).length} / ${m.cases.length} |`,
    ...GRADERS.map((name) => `| Grader \`${name}\` | ${m.graderPass[name]} / ${m.runs} (${pct(m.graderPass[name], m.runs)}) |`),
    `| Judge: issue draft quality pass | ${m.judged ? `${m.judgePassed} / ${m.judged} judged (${pct(m.judgePassed, m.judged)})` : 'not run'}${m.judgeErrors ? `, ${m.judgeErrors} judge errors` : ''} |`,
    `| Judge vs human labels (run-1 issue drafts) | ${
      m.agreement
        ? `${m.agreement.agreed} / ${m.agreement.compared} agree (${pct(m.agreement.agreed, m.agreement.compared)})`
        : (note ?? 'no labels in eval/human-labels.json')
    } |`,
    `| Mean latency per run | ${seconds(m.meanLatencyMs)} |`,
    `| Mean tokens per run | ${m.meanTokens === null ? 'not available' : Math.round(m.meanTokens)} |`,
    '',
    'A run passes only if all four code graders pass. The judge is reported separately and does not count. ' +
      'Only `new_bug` results that passed the validator are judged (their GitHub issue draft), so the draft is checked against evidence known to be real.',
    '',
  );
  if (m.agreement?.disagreements.length) {
    lines.push('Judge/human disagreements:', '', ...m.agreement.disagreements.map((d) => `- ${d}`), '');
  }

  lines.push(
    '## Per case',
    '',
    `| Case | Expected | Runs (decision, ✅/❌) | ${GRADERS.map((g) => `\`${g}\``).join(' | ')} | pass@${k} | pass^${k} | Judge | Mean latency | Mean tokens |`,
    `|---|---|---|${GRADERS.map(() => '---|').join('')}---|---|---|---|---|`,
  );
  for (const c of m.cases) {
    const runsCell = c.runs.map((r) => `${r.decision ?? r.status} ${r.passed ? '✅' : '❌'}`).join('<br>');
    const graderCells = GRADERS.map((g) => `${c.runs.filter((r) => r.graders[g].pass).length}/${c.runs.length}`);
    const judged = c.runs.filter((r) => isVerdict(r.judge));
    const judgeCell = judged.length
      ? `${judged.filter((r) => isVerdict(r.judge) && r.judge.verdict === 'pass').length}/${judged.length}`
      : '–';
    const tokens = c.runs.flatMap((r) => (r.tokens ? [r.tokens.total] : []));
    lines.push(
      `| ${c.caseId} | ${expected.get(c.caseId)?.decision ?? '?'} | ${runsCell} | ${graderCells.join(' | ')} | ` +
        `${c.passAtK ? '✅' : '❌'} | ${c.passHatK ? '✅' : '❌'} | ${judgeCell} | ` +
        `${seconds(mean(c.runs.map((r) => r.latency_ms)))} | ${tokens.length ? Math.round(mean(tokens)) : '–'} |`,
    );
  }

  lines.push('', '## Failure buckets', '', 'Failed runs per bucket (a run can fall into several).', '');
  if (!m.buckets.length) lines.push('No failures.');
  else lines.push('| Bucket | Failed runs |', '|---|---|', ...m.buckets.map(([b, n]) => `| ${cell(b)} | ${n} |`));

  lines.push('', '## Failure list', '', 'Every failed run with each failing grader: the raw material for error analysis.', '');
  const failed = runs.filter((r) => !r.passed);
  if (!failed.length) lines.push('No failures.');
  for (const run of failed) {
    lines.push(`### ${run.case_id} run ${run.run}: ${run.decision ?? run.status} (${traceLink(dir, run)})`, '');
    for (const name of GRADERS) {
      for (const detail of run.graders[name].details) lines.push(`- \`${name}\`: ${cell(detail)}`);
    }
    lines.push('');
  }

  lines.push(
    '## Judge reasoning',
    '',
    'Separate from passing. Only validated `new_bug` results are judged, on their issue draft. Errors mean the judge reply could not be used.',
    '',
  );
  const judgedRuns = runs.filter((r) => r.judge);
  if (!judgedRuns.length) lines.push('The judge was not run.');
  for (const run of judgedRuns) {
    const judge = run.judge!;
    const head = 'error' in judge ? 'error' : judge.verdict;
    lines.push(`- **${run.case_id} run ${run.run}: ${head}.** ${cell('error' in judge ? judge.error : judge.reasoning)}`);
  }
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------- use-cases.md

function describeResult(result: TriageResult): string[] {
  const lines = [
    `- **Decision:** ${code(result.decision)}`,
    `- **Severity:** ${code(result.severity)} · **Component:** ${code(result.component)} · **Labels:** ${
      result.labels.length ? result.labels.map(code).join(', ') : '(none)'
    }`,
  ];
  const text = (title: string, value: string) => lines.push('', `**${title}**`, '', codeBlock(value));
  text('Summary', result.summary);
  switch (result.decision) {
    case 'new_bug':
      text('Likely files', result.likely_files.map((f) => `${f.path}: ${f.reason}`).join('\n'));
      if (result.suggested_fix) text('Suggested fix', `${result.suggested_fix.path}: ${result.suggested_fix.description}`);
      text('Issue draft (the GitHub issue: this title and body, with the labels above)', `${result.issue_draft.title}\n\n${result.issue_draft.body}`);
      break;
    case 'duplicate':
      lines.push('', `**Duplicate of:** ${result.duplicate_of.map((n) => `#${n}`).join(', ')}`);
      break;
    case 'needs_info':
      lines.push('', `**Reason:** ${code(result.reason)}`);
      text('Questions', result.questions.map((q) => `- ${q}`).join('\n'));
      break;
    case 'not_a_bug':
      lines.push('', `**Category:** ${code(result.category)}`);
      text('Explanation', result.explanation);
      break;
    case 'out_of_scope':
      text('Reason', result.reason);
      break;
  }
  text(
    'Evidence',
    result.evidence.length
      ? result.evidence
          .map((e) => `${e.source === 'file' ? e.path : `issue #${e.number}`}: "${e.quote.replace(/\s+/g, ' ').trim()}"`)
          .join('\n')
      : '(none)',
  );
  text('Reply to reporter', result.reply_to_reporter);
  return lines;
}

export function renderUseCases(dir: string, runs: RunRecord[], cases: EvalCase[]): string {
  const lines = [
    '# Use cases',
    '',
    `Each evaluation case: the bug report sent to the agent, and the final output of run 1 (model \`${
      runs[0]?.model ?? '?'
    }\`). From evaluation \`${path.basename(dir)}\`. Expected answers are in \`eval/cases.json\`.`,
    '',
  ];
  for (const c of cases) {
    const run = runs.find((r) => r.case_id === c.id && r.run === 1);
    if (!run) continue;
    lines.push(
      `## ${c.id}: ${cell(c.title)}`,
      '',
      `Expected decision: \`${c.expected.decision}\`. Run 1: ${run.passed ? 'passed ✅' : 'failed ❌'} (${traceLink(dir, run)}).`,
      '',
      '### Input',
      '',
      codeBlock(`Title: ${c.title}\n\n${c.body}`),
      '',
      '### Output',
      '',
    );
    if (run.result) lines.push(...describeResult(run.result));
    else if (run.error) lines.push(`No result, the run crashed: ${cell(run.error)}.`);
    else if (run.submitted) {
      lines.push('No schema-valid result. What the model submitted in its last attempt:', '', codeBlock(prettySubmission(run.submitted)));
    } else lines.push('No result: the model never produced a schema-valid result.');
    if (run.status === 'failed_validation') {
      lines.push('', '**Rejected by the validator (after the repair attempt):**', '', codeBlock(run.validation_errors.join('\n')));
    }
    lines.push('');
  }
  return lines.join('\n');
}

/** (Re)writes report.md and use-cases.md from runs.jsonl. */
export function writeReport(dir: string): void {
  const runs = readRuns(dir);
  const cases = loadCases();
  writeFileSync(path.join(dir, 'report.md'), renderReport(dir, runs, cases, loadHumanLabels(dir)));
  writeFileSync(path.join(dir, 'use-cases.md'), renderUseCases(dir, runs, cases));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('Usage: npx tsx eval/report.ts eval/results/<timestamp>');
    process.exitCode = 1;
  } else {
    writeReport(path.resolve(dir));
    console.log(`Wrote ${path.join(dir, 'report.md')} and ${path.join(dir, 'use-cases.md')}`);
  }
}
