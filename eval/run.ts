// npm run eval -- [--cases C01,C03] [--k 2] [--pause-ms 2000] [--no-judge]
// Runs every case k times through runTriage, grades each run, optionally judges the issue draft
// of a validated new_bug,
// and writes eval/results/<timestamp>/{runs.jsonl, report.md, use-cases.md}.
//
// No approve callback: a valid result counts as approved, and nothing is created or
// archived (only the CLI does that).
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig, setupLLM } from '../src/config.ts';
import { redact, secretsOf } from '../src/logger.ts';
import { runTriage, type TriageOutcome } from '../src/triage.ts';
import { type EvalCase, gradeRun, runPassed } from './graders.ts';
import { draftToJudge, judgeIssueDraft } from './judge.ts';
import { appendRun, loadAllowedLabels, loadCases, readTrace, type RunRecord, writeReport } from './report.ts';

const LOG_DIR = fileURLToPath(new URL('../logs/', import.meta.url));
const RESULTS_DIR = fileURLToPath(new URL('./results/', import.meta.url));
const USAGE = 'Usage: npm run eval -- [--cases C01,C03] [--k 2] [--pause-ms 2000] [--no-judge]';

function positiveInt(name: string, value: string | undefined, fallback: number, min: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) throw new Error(`--${name} must be an integer ≥ ${min}.\n${USAGE}`);
  return parsed;
}

function parseOptions() {
  const { values } = parseArgs({
    options: {
      cases: { type: 'string' },
      k: { type: 'string' },
      'pause-ms': { type: 'string' },
      'no-judge': { type: 'boolean' },
    },
  });
  return {
    caseIds: values.cases?.split(',').map((id) => id.trim()).filter(Boolean),
    k: positiveInt('k', values.k, 2, 1),
    pauseMs: positiveInt('pause-ms', values['pause-ms'], 2000, 0),
    judge: !values['no-judge'],
  };
}

const traceFiles = () => new Set(existsSync(LOG_DIR) ? readdirSync(LOG_DIR).filter((f) => f.endsWith('.jsonl')) : []);

async function main(): Promise<void> {
  const options = parseOptions();
  const config = loadConfig();
  if (config.backend !== 'local') throw new Error('The evaluation runs on the local backend only. Set TRIAGE_BACKEND=local.');
  const client = setupLLM(config); // the judge's client; runTriage sets up its own the same way

  const all = loadCases();
  const unknown = (options.caseIds ?? []).filter((id) => !all.some((c) => c.id === id));
  if (unknown.length) throw new Error(`Unknown case(s): ${unknown.join(', ')}. Known: ${all.map((c) => c.id).join(', ')}`);
  const cases = options.caseIds ? all.filter((c) => options.caseIds!.includes(c.id)) : all;

  const dir = path.join(RESULTS_DIR, new Date().toISOString().replace(/[:.]/g, '-'));
  // The same secrets the trace logger blanks: API key and GitHub token, plain and JSON-escaped.
  const secrets = secretsOf(config);
  const allowedLabels = loadAllowedLabels();
  console.log(
    `Evaluating ${cases.length} case(s) × k = ${options.k} on ${config.model}` +
      `${options.judge ? `, judge ${config.judgeModel}` : ', no judge'}. Results: ${path.relative(process.cwd(), dir)}`,
  );
  if (options.judge && config.judgeModel === config.model) {
    console.log('Note: JUDGE_MODEL is not set or equals LLM_MODEL, so the agent model judges itself.');
  }

  let first = true;
  for (const evalCase of cases) {
    for (let run = 1; run <= options.k; run++) {
      if (!first && options.pauseMs) await sleep(options.pauseMs);
      first = false;
      const record = await evaluateOnce(evalCase, run, options.judge, client, config, allowedLabels);
      // Keys never reach the results, even if a model or an error message echoes one.
      appendRun(dir, JSON.parse(redact(JSON.stringify(record), secrets)) as RunRecord);
      const failed = Object.entries(record.graders).filter(([, g]) => !g.pass).map(([name]) => name);
      const judge = record.judge ? ` judge ${'verdict' in record.judge ? record.judge.verdict : 'error'}` : '';
      console.log(
        `${evalCase.id} run ${run}/${options.k}: ${record.decision ?? record.status} ` +
          `${record.passed ? 'PASS' : `FAIL (${failed.join(', ')})`}${judge}  ${(record.latency_ms / 1000).toFixed(1)} s`,
      );
    }
  }

  writeReport(dir);
  const rel = path.relative(process.cwd(), dir);
  console.log(`\nWrote ${rel}/report.md, ${rel}/runs.jsonl and ${rel}/use-cases.md`);
}

async function evaluateOnce(
  evalCase: EvalCase,
  run: number,
  judge: boolean,
  client: ReturnType<typeof setupLLM>,
  config: ReturnType<typeof loadConfig>,
  allowedLabels: string[],
): Promise<RunRecord> {
  const report = { id: evalCase.id, title: evalCase.title, body: evalCase.body };
  const before = traceFiles();
  const started = performance.now();
  let outcome: TriageOutcome | undefined;
  let error: string | undefined;
  try {
    outcome = await runTriage(report, { config });
  } catch (thrown) {
    // A crashed run is a failure with its error, never skipped.
    error = thrown instanceof Error ? thrown.message : String(thrown);
  }
  const latency = Math.round(performance.now() - started);

  // The trace file: known from the run id, or (after a crash) the new one for this case.
  const traceFile = outcome
    ? `${outcome.runId}.jsonl`
    : [...traceFiles()].find((file) => !before.has(file) && file.endsWith(`_${evalCase.id}.jsonl`));
  const trace = traceFile && existsSync(path.join(LOG_DIR, traceFile)) ? readTrace(`logs/${traceFile}`) : [];
  const end = trace.find((e) => e.type === 'run_end') as { tokens?: RunRecord['tokens'] } | undefined;

  const graders = gradeRun(evalCase, { outcome, error, trace, allowedLabels });
  const result = outcome?.result;
  // Only a validated new_bug is judged, on its issue draft: its evidence quotes are known to
  // be real, so the judge can check the draft against them.
  const draft = judge ? draftToJudge(result, outcome?.validation) : null;
  const verdict = draft ? await judgeIssueDraft(client, config.judgeModel, report, draft) : null;

  return {
    case_id: evalCase.id,
    run,
    model: config.model,
    judge_model: judge ? config.judgeModel : null,
    run_id: traceFile ? traceFile.replace(/\.jsonl$/, '') : null,
    trace: traceFile ? `logs/${traceFile}` : null,
    trace_md: traceFile ? `logs/${traceFile.replace(/\.jsonl$/, '.md')}` : null,
    status: outcome?.status ?? 'crashed',
    decision: result?.decision ?? null,
    result: result ?? null,
    // The raw submission, kept only when it wasn't schema-valid, so use-cases.md can show it.
    submitted: !result && outcome ? outcome.submitted : null,
    validation_errors: outcome?.validation.errors ?? [],
    error: error ?? null,
    graders,
    passed: runPassed(graders),
    latency_ms: latency,
    tokens: end?.tokens ?? null,
    turns: trace.filter((e) => e.type === 'model_output').length,
    judge: verdict,
  };
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
