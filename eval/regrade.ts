// npm run regrade -- eval/results/<folder> [--no-judge]
// Re-grades an evaluation's runs without running the agent again: for each runs.jsonl
// record, the code graders are recomputed from the stored result and its trace in logs/,
// and the judge is run again on validated new_bug results (their issue draft). Then
// runs.jsonl is rewritten and report.md / use-cases.md are rebuilt.
//
// --no-judge recomputes the code graders only and keeps each run's stored judge verdict.
// It refuses to start if a run's trace is missing from logs/ (e.g. a results folder copied
// without it): an empty trace would fail trajectory_ok and overwrite a real grade.
//
// The first regrade keeps the original as runs.before-regrade.jsonl in the same folder
// (later regrades leave that copy alone). report.ts only ever reads runs.jsonl.
import { copyFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, setupLLM } from '../src/config.ts';
import { redact, secretsOf } from '../src/logger.ts';
import { gradeRun, type RunInput, runPassed } from './graders.ts';
import { draftToJudge, judgeIssueDraft } from './judge.ts';
import { loadAllowedLabels, loadCases, projectPath, readRuns, readTrace, type RunRecord, writeReport, writeRuns } from './report.ts';

const USAGE = 'Usage: npm run regrade -- eval/results/<folder> [--no-judge]';

/** What the runner knew about the run, rebuilt from its record (the validator's verdict is in `status`). */
function runInput(record: RunRecord, allowedLabels: string[]): RunInput {
  const trace = record.trace ? readTrace(record.trace) : []; // null: crashed before a trace existed
  if (record.status === 'crashed') return { error: record.error ?? undefined, trace, allowedLabels };
  const validation = { ok: record.status !== 'failed_validation', errors: record.validation_errors };
  return { outcome: { result: record.result ?? undefined, validation, status: record.status }, trace, allowedLabels };
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ options: { 'no-judge': { type: 'boolean' } }, allowPositionals: true });
  if (positionals.length !== 1) throw new Error(USAGE);
  const dir = path.resolve(positionals[0]);
  const judge = !values['no-judge'];
  const config = loadConfig();
  const client = setupLLM(config);
  const secrets = secretsOf(config);

  const cases = new Map(loadCases().map((c) => [c.id, c]));
  const allowedLabels = loadAllowedLabels();
  const records = readRuns(dir);
  const missing = records.flatMap((r) => (r.trace && !existsSync(projectPath(r.trace)) ? [`${r.case_id} run ${r.run}: ${r.trace}`] : []));
  if (missing.length) {
    throw new Error(`Traces missing from logs/, nothing was changed (trajectory_ok needs them):\n${missing.map((m) => `  ${m}`).join('\n')}`);
  }
  const backup = path.join(dir, 'runs.before-regrade.jsonl');
  if (!existsSync(backup)) copyFileSync(path.join(dir, 'runs.jsonl'), backup);
  console.log(`Regrading ${records.length} runs in ${path.relative(process.cwd(), dir)}${judge ? `, judge ${config.judgeModel}` : ', no judge'}.`);

  const regraded: RunRecord[] = [];
  for (const record of records) {
    const evalCase = cases.get(record.case_id);
    if (!evalCase) throw new Error(`Unknown case ${record.case_id} in runs.jsonl`);
    const input = runInput(record, allowedLabels);
    const graders = gradeRun(evalCase, input);
    const draft = judge ? draftToJudge(input.outcome?.result, input.outcome?.validation) : null;
    const report = { id: evalCase.id, title: evalCase.title, body: evalCase.body };
    const verdict = draft ? await judgeIssueDraft(client, config.judgeModel, report, draft) : null;
    // --no-judge: the stored verdict (and the model that gave it) stay as they were.
    const judged = judge ? { judge_model: config.judgeModel, judge: verdict } : { judge_model: record.judge_model, judge: record.judge };
    const next: RunRecord = { ...record, ...judged, graders, passed: runPassed(graders) };
    regraded.push(JSON.parse(redact(JSON.stringify(next), secrets)) as RunRecord);

    const changed = next.passed !== record.passed ? ` (was ${record.passed ? 'PASS' : 'FAIL'})` : '';
    const shown = verdict ? ` judge ${'verdict' in verdict ? verdict.verdict : 'error'}` : '';
    console.log(`${record.case_id} run ${record.run}: ${next.passed ? 'PASS' : 'FAIL'}${changed}${shown}`);
  }

  writeRuns(dir, regraded);
  writeReport(dir);
  const rel = path.relative(process.cwd(), dir);
  console.log(`\nWrote ${rel}/runs.jsonl, ${rel}/report.md and ${rel}/use-cases.md (original: ${rel}/runs.before-regrade.jsonl)`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
