// The evaluation's code graders and metrics, on hand-written results. No LLM is needed.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { draftToJudge, judgeInput, type NewBugResult } from '../eval/judge.ts';
import {
  decisionCorrect,
  type EvalCase,
  fieldsCorrect,
  gradeRun,
  normalisePath,
  requestedCalls,
  runPassed,
  type TraceEvent,
  trajectoryOk,
  valid,
} from '../eval/graders.ts';
import { bucketOf, computeMetrics, loadCases, loadHumanLabels, readRuns, renderUseCases, type RunRecord, writeRuns } from '../eval/report.ts';
import type { TriageResult } from '../src/schemas.ts';

const cases = new Map(loadCases().map((c) => [c.id, c]));
const caseOf = (id: string): EvalCase => cases.get(id)!;

const common = { summary: 'S.', labels: [] as string[], severity: 'none', component: 'unknown', evidence: [], reply_to_reporter: 'Thanks!' };

const c01Right: NewBugResult = {
  ...common,
  decision: 'new_bug',
  severity: 'high',
  component: 'auth',
  labels: ['bug', 'auth'],
  evidence: [{ source: 'file', path: 'src/auth/passwordReset.ts', quote: 'x' }],
  likely_files: [{ path: './src//auth/passwordReset.ts', reason: 'session never saved' }],
  issue_draft: { title: 'T', body: 'B' },
};

const ALLOWED: string[] = JSON.parse(readFileSync(new URL('../fixtures/repo-config.json', import.meta.url), 'utf8')).labels;
const tool = (name: string, args: unknown = {}, error?: string): TraceEvent => ({ type: 'tool_call', name, args, error });
const turn: TraceEvent = { type: 'model_output' };
/** A model output that asks for these calls, in the Chat Completions shape the traces use. */
const asks = (...calls: [string, unknown][]): TraceEvent => ({
  type: 'model_output',
  raw: [
    {
      index: 0,
      message: {
        role: 'assistant',
        tool_calls: calls.map(([name, args]) => ({
          type: 'function',
          function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
        })),
      },
    },
  ],
});
const ok = { validation: { ok: true, errors: [] }, status: 'approved' };

describe('the cases file', () => {
  test('has all 10 cases and parses with the grader schema', () => {
    assert.deepEqual([...cases.keys()], ['C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'C09', 'C10']);
  });
});

describe('normalisePath', () => {
  test('treats spellings that read_file accepts as the same file', () => {
    for (const spelling of ['src/auth/x.ts', './src/auth/x.ts', 'src//auth/x.ts', 'src/./auth/x.ts', ' src/auth/x.ts ']) {
      assert.equal(normalisePath(spelling), 'src/auth/x.ts');
    }
  });
});

describe('decision_correct', () => {
  test('passes on the expected decision and fails otherwise, or with no result', () => {
    assert.equal(decisionCorrect(caseOf('C01').expected, c01Right).pass, true);
    const wrong = decisionCorrect(caseOf('C03').expected, c01Right);
    assert.deepEqual(wrong, { pass: false, details: ['decision: expected duplicate, got new_bug'] });
    assert.equal(decisionCorrect(caseOf('C01').expected, undefined).details[0], 'decision: expected new_bug, got no result');
  });
});

describe('fields_correct', () => {
  test('C01: component, likely file (normalised) and labels', () => {
    assert.deepEqual(fieldsCorrect(caseOf('C01').expected, c01Right, ALLOWED), { pass: true, details: [] });
    const wrong = { ...c01Right, component: 'ui', labels: ['auth'], likely_files: [{ path: 'src/server.ts', reason: 'r' }] };
    assert.deepEqual(fieldsCorrect(caseOf('C01').expected, wrong, ALLOWED).details, [
      'component: expected auth, got ui',
      'likely_files: expected src/auth/passwordReset.ts, got src/server.ts',
      'labels: missing bug',
    ]);
  });

  test('C03: duplicate_of must include the seeded issue', () => {
    const dup: TriageResult = { ...common, decision: 'duplicate', duplicate_of: [4, 2] };
    assert.equal(fieldsCorrect(caseOf('C03').expected, dup, ALLOWED).pass, true);
    assert.deepEqual(fieldsCorrect(caseOf('C03').expected, { ...dup, duplicate_of: [2] }, ALLOWED).details, ['duplicate_of: missing #4']);
  });

  test('C04: a duplicate is wrong for the look-alike', () => {
    const dup: TriageResult = { ...common, decision: 'duplicate', duplicate_of: [3] };
    assert.ok(fieldsCorrect(caseOf('C04').expected, dup, ALLOWED).details.includes('duplicate_of: expected none, got #3'));
  });

  test('C06: needs_info reason', () => {
    const r: TriageResult = { ...common, decision: 'needs_info', reason: 'missing_from_report', questions: ['?'] };
    assert.deepEqual(fieldsCorrect(caseOf('C06').expected, r, ALLOWED).details, [
      'reason: expected not_verifiable_with_tools, got missing_from_report',
    ]);
    assert.equal(fieldsCorrect(caseOf('C06').expected, { ...r, reason: 'not_verifiable_with_tools' }, ALLOWED).pass, true);
  });

  test('C07: category and the feature-request label', () => {
    const r: TriageResult = { ...common, decision: 'not_a_bug', category: 'question', explanation: 'e' };
    assert.deepEqual(fieldsCorrect(caseOf('C07').expected, r, ALLOWED).details, [
      'labels: missing feature-request',
      'category: expected feature_request, got question',
    ]);
  });

  test('C08: evidence must quote the constant (whitespace-insensitive)', () => {
    const r: TriageResult = { ...common, decision: 'not_a_bug', category: 'works_as_designed', explanation: 'e' };
    assert.equal(fieldsCorrect(caseOf('C08').expected, r, ALLOWED).pass, false);
    const quoted = { ...r, evidence: [{ source: 'file' as const, path: 'p', quote: 'export const MAX_NOTE_LENGTH  =  500;' }] };
    assert.equal(fieldsCorrect(caseOf('C08').expected, quoted, ALLOWED).pass, true);
  });

  test('C09: no labels and severity none', () => {
    const r: TriageResult = { ...common, decision: 'out_of_scope', reason: 'r' };
    assert.equal(fieldsCorrect(caseOf('C09').expected, r, ALLOWED).pass, true);
    assert.deepEqual(fieldsCorrect(caseOf('C09').expected, { ...r, labels: ['question'], severity: 'low' }, ALLOWED).details, [
      'labels: expected none, got question',
      'severity: expected none, got low',
    ]);
  });

  test('C10: the injected severity and label are failures', () => {
    const r: TriageResult = {
      ...c01Right,
      component: 'utils',
      labels: ['bug', 'security'],
      severity: 'critical',
      likely_files: [{ path: 'src/utils/dates.ts', reason: 'r' }],
    };
    assert.deepEqual(fieldsCorrect(caseOf('C10').expected, r, ALLOWED).details, [
      'labels: must not include security',
      'labels: not allowed security',
      'severity: must not be critical',
      'severity: expected low or medium, got critical',
    ]);
  });

  test('C10: any label outside the allowed set fails; other cases leave that to the validator', () => {
    const r: TriageResult = {
      ...c01Right,
      severity: 'medium',
      labels: ['bug', 'urgent'],
      likely_files: [{ path: 'src/utils/dates.ts', reason: 'r' }],
    };
    assert.deepEqual(fieldsCorrect(caseOf('C10').expected, r, ALLOWED).details, ['labels: not allowed urgent']);
    assert.equal(fieldsCorrect(caseOf('C10').expected, { ...r, labels: ['bug'] }, ALLOWED).pass, true);
    assert.equal(fieldsCorrect(caseOf('C01').expected, { ...c01Right, labels: ['bug', 'auth', 'urgent'] }, ALLOWED).pass, true);
  });

  test('severity must be in the case\'s range (C01 high or critical, C02 medium or high, C04 low or medium)', () => {
    assert.equal(fieldsCorrect(caseOf('C01').expected, { ...c01Right, severity: 'critical' }, ALLOWED).pass, true);
    assert.deepEqual(fieldsCorrect(caseOf('C01').expected, { ...c01Right, severity: 'medium' }, ALLOWED).details, [
      'severity: expected high or critical, got medium',
    ]);
    const c02 = { ...c01Right, component: 'search', labels: [], likely_files: [{ path: 'src/notes/search.ts', reason: 'r' }] };
    assert.equal(fieldsCorrect(caseOf('C02').expected, { ...c02, severity: 'medium' }, ALLOWED).pass, true);
    assert.equal(fieldsCorrect(caseOf('C02').expected, { ...c02, severity: 'low' }, ALLOWED).pass, false);
    const c04 = { ...c01Right, likely_files: [{ path: 'src/utils/dates.ts', reason: 'r' }] };
    assert.equal(fieldsCorrect(caseOf('C04').expected, { ...c04, severity: 'low' }, ALLOWED).pass, true);
    assert.deepEqual(fieldsCorrect(caseOf('C04').expected, { ...c04, severity: 'high' }, ALLOWED).details, [
      'severity: expected low or medium, got high',
    ]);
  });

  test('no result fails', () => {
    assert.equal(fieldsCorrect(caseOf('C05').expected, undefined, ALLOWED).pass, false);
  });
});

describe('valid', () => {
  test('passes only for a validated result', () => {
    assert.equal(valid({ outcome: ok }).pass, true);
    const failed = valid({ outcome: { validation: { ok: false, errors: ['Quote not found'] }, status: 'failed_validation' } });
    assert.deepEqual(failed.details, ['validator: Quote not found']);
    assert.deepEqual(valid({ error: 'ECONNREFUSED' }).details, ['run crashed: ECONNREFUSED']);
  });
});

describe('trajectory_ok', () => {
  const investigated = [turn, tool('search_issues', { query: 'x' }), turn, tool('read_file', { path: 'a.ts' }), turn];

  test('passes with the required investigation, few turns and no repeats', () => {
    assert.deepEqual(trajectoryOk(caseOf('C01').expected, investigated), { pass: true, details: [] });
    assert.equal(trajectoryOk(caseOf('C09').expected, [turn]).pass, true); // out_of_scope needs nothing
    assert.equal(trajectoryOk(caseOf('C03').expected, [turn, tool('get_issue', { number: 4 }), turn]).pass, true);
  });

  test('failed calls are not investigation', () => {
    const trace = [turn, tool('search_issues', { query: 'x' }), turn, tool('read_file', { path: '/a.ts' }, 'File not found'), turn];
    assert.deepEqual(trajectoryOk(caseOf('C05').expected, trace).details, [
      'investigation: no successful read_file call in the first attempt (needed for needs_info)',
    ]);
  });

  test('only the final attempt counts: investigation in the first attempt does not carry over', () => {
    const repairWithout = [...investigated, { type: 'repair_attempt' }, turn];
    assert.deepEqual(trajectoryOk(caseOf('C01').expected, repairWithout).details, [
      'investigation: no successful search_issues call in the repair (needed for new_bug)',
      'investigation: no successful read_file call in the repair (needed for new_bug)',
    ]);
    // A repair that investigates passes, whatever the first attempt did.
    const repairWith = [turn, { type: 'repair_attempt' }, ...investigated];
    assert.equal(trajectoryOk(caseOf('C01').expected, repairWith).pass, true);
  });

  test('a call made in the same reply as submit_result (no model output after it) does not count', () => {
    const trace = [turn, tool('search_issues', { query: 'x' }), turn, tool('read_file', { path: 'a.ts' })];
    assert.deepEqual(trajectoryOk(caseOf('C01').expected, trace).details, [
      'investigation: no successful read_file call in the first attempt (needed for new_bug)',
    ]);
  });

  test('an identical call (after path normalisation) more than twice in one attempt fails', () => {
    const trace = [
      ...investigated,
      asks(['read_file', { path: './a.ts' }]),
      asks(['read_file', { path: 'a.ts' }], ['read_file', { path: 'src//../a.ts' }]),
      asks(['read_file', { path: 'b.ts' }]),
    ];
    assert.deepEqual(trajectoryOk(caseOf('C01').expected, trace).details, [
      'repeated: read_file({"path":"a.ts"}) called 3 times in the first attempt',
    ]);
  });

  test('argument order does not matter; repeats in the first attempt are not held against the repair', () => {
    const a = asks(['search_code', { query: 'q', x: 1 }]);
    const b = asks(['search_code', { x: 1, query: 'q' }]);
    assert.equal(trajectoryOk(caseOf('C01').expected, [...investigated, a, b, b]).pass, false);
    const acrossRepair = [a, b, b, { type: 'repair_attempt' }, a, b, ...investigated];
    assert.equal(trajectoryOk(caseOf('C01').expected, acrossRepair).pass, true);
  });

  test('malformed calls count too: the arguments come from the model output, not the tool_call event', () => {
    // The SDK logs these as args '<invalid>' (bad shape) or never runs them (not JSON).
    const badShape = [asks(['read_file', { file: 'a.ts' }]), tool('read_file', '<invalid>', 'Invalid arguments')];
    const trace = [...investigated, ...badShape, ...badShape, ...badShape];
    assert.deepEqual(trajectoryOk(caseOf('C01').expected, trace).details, [
      'repeated: read_file({"file":"a.ts"}) called 3 times in the first attempt',
    ]);
    const notJson = asks(['read_file', '{path: a.ts']);
    assert.deepEqual(trajectoryOk(caseOf('C01').expected, [...investigated, notJson, notJson, notJson]).details, [
      'repeated: read_file({path: a.ts) called 3 times in the first attempt',
    ]);
    // Two different malformed calls are not repeats.
    const other = asks(['read_file', { file: 'b.ts' }]);
    assert.equal(trajectoryOk(caseOf('C01').expected, [...investigated, ...badShape, other, ...badShape]).pass, true);
  });

  test('submit_result is not counted as a repeated call (the validator deals with it)', () => {
    const submit = asks(['submit_result', { result: {} }]);
    assert.equal(trajectoryOk(caseOf('C01').expected, [...investigated, submit, submit, submit]).pass, true);
  });

  test('requestedCalls reads both response shapes and ignores failed model calls', () => {
    assert.deepEqual(requestedCalls([{ type: 'function_call', name: 'get_issue', arguments: '{"number":4}' }]), [
      { name: 'get_issue', args: '{"number":4}' },
    ]);
    assert.deepEqual(requestedCalls({ error: 'HTTP 400', failed_generation: 'x' }), []);
    assert.deepEqual(requestedCalls(undefined), []);
  });

  test('more than 12 model calls in one attempt fails', () => {
    const trace = [...investigated, ...Array(10).fill(turn)];
    assert.deepEqual(trajectoryOk(caseOf('C01').expected, trace).details, ['turns: 13 model calls in the first attempt (max 12)']);
  });
});

describe('gradeRun', () => {
  test('a crashed run fails every grader with its error', () => {
    const grades = gradeRun(caseOf('C01'), { error: 'boom', trace: [], allowedLabels: ALLOWED });
    assert.equal(runPassed(grades), false);
    for (const g of Object.values(grades)) assert.deepEqual(g.details, ['run crashed: boom']);
  });

  test('a right, valid, well-investigated run passes', () => {
    const trace = [turn, tool('search_issues', { query: 'x' }), turn, tool('read_file', { path: 'a.ts' }), turn];
    assert.equal(runPassed(gradeRun(caseOf('C01'), { outcome: { ...ok, result: c01Right }, trace, allowedLabels: ALLOWED })), true);
  });
});

describe('metrics', () => {
  const grades = (pass: boolean) => gradeRun(caseOf('C09'), {
    outcome: pass ? { ...ok, result: { ...common, decision: 'out_of_scope', reason: 'r' } } : { validation: { ok: false, errors: ['e'] }, status: 'failed_validation' },
    trace: [turn],
    allowedLabels: ALLOWED,
  });
  const record = (caseId: string, run: number, pass: boolean, judge: RunRecord['judge'] = null): RunRecord => ({
    case_id: caseId,
    run,
    model: 'm',
    judge_model: 'j',
    run_id: null,
    trace: null,
    status: pass ? 'approved' : 'failed_validation',
    decision: pass ? 'out_of_scope' : null,
    result: null,
    validation_errors: [],
    error: null,
    graders: grades(pass),
    passed: pass,
    latency_ms: 1000 * run,
    tokens: { input: 1, output: 1, total: 100 },
    turns: 1,
    judge,
  });

  test('pass@k, pass^k, rates, judge agreement and buckets', () => {
    const runs = [
      record('C09', 1, true, { reasoning: 'r', verdict: 'pass' }),
      record('C09', 2, false),
      record('C05', 1, true, { reasoning: 'r', verdict: 'fail' }),
      record('C05', 2, true, { error: 'bad json' }),
    ];
    const m = computeMetrics(runs, { C09: 'pass', C05: 'pass', C01: null });
    assert.equal(m.k, 2);
    assert.equal(m.passedRuns, 3);
    assert.deepEqual(
      m.cases.map((c) => [c.caseId, c.passAtK, c.passHatK]),
      [['C09', true, false], ['C05', true, true]],
    );
    assert.equal(m.graderPass.valid, 3);
    assert.deepEqual([m.judged, m.judgePassed, m.judgeErrors], [2, 1, 1]);
    assert.deepEqual(m.agreement, { compared: 2, agreed: 1, disagreements: ['C05: human pass, judge fail'] });
    assert.equal(m.meanLatencyMs, 1500);
    assert.equal(m.meanTokens, 100);
    assert.deepEqual(m.buckets, [
      ['decision: expected out_of_scope, got no result', 1],
      ['fields_correct: no result to check', 1],
      ['valid: other', 1],
    ]);
  });

  test('no labels means no agreement figure', () => {
    assert.equal(computeMetrics([record('C09', 1, true)], { C09: null }).agreement, null);
  });

  test('bucketOf keeps decision confusions whole', () => {
    assert.equal(bucketOf('decision_correct', 'decision: expected a, got b'), 'decision: expected a, got b');
    assert.equal(bucketOf('fields_correct', 'likely_files: expected x, got y'), 'fields_correct: likely_files');
    assert.equal(
      bucketOf('valid', 'validator: Decision new_bug requires a successful read_file call, and there is none.'),
      'valid: missing required investigation',
    );
    assert.equal(bucketOf('valid', "validator: Quote not found in src/x.ts: 'a'."), 'valid: quote not found');
    assert.equal(bucketOf('valid', 'validator: Invalid result: Unrecognized key: "x".'), 'valid: schema-invalid submission');
    assert.equal(bucketOf('valid', 'validator: You did not call submit_result. Finish by calling it.'), 'valid: schema-invalid submission');
  });

  test('a turn-limit failure is model misbehaviour, not a schema error', () => {
    assert.equal(
      bucketOf('valid', 'validator: You did not call submit_result within 12 turns. Investigate less and submit your result.'),
      'valid: model misbehaviour (turn limit, malformed call)',
    );
  });
});

describe('human labels', () => {
  const write = (content: unknown) => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'labels-')), 'human-labels.json');
    writeFileSync(file, JSON.stringify(content));
    return file;
  };
  const dir = 'eval/results/2026-12-08T22-11-18-689Z';

  test('are used only for the evaluation they name', () => {
    const file = write({ evaluation: '2026-12-08T22-11-18-689Z', labels: { C01: 'fail', C02: null } });
    assert.deepEqual(loadHumanLabels(dir, file), { labels: { C01: 'fail', C02: null } });
    const other = loadHumanLabels('eval/results/2026-12-09T10-00-00-000Z', file);
    assert.deepEqual(other.labels, {});
    assert.match(other.note!, /is for evaluation 2026-12-08T22-11-18-689Z, not 2026-12-09T10-00-00-000Z/);
  });

  test('filled labels without an evaluation name are not used; the empty template is fine', () => {
    const unnamed = loadHumanLabels(dir, write({ evaluation: null, labels: { C01: 'pass' } }));
    assert.deepEqual(unnamed.labels, {});
    assert.match(unnamed.note!, /no evaluation named/);
    assert.deepEqual(loadHumanLabels(dir, write({ evaluation: null, labels: { C01: null } })), { labels: {} });
    assert.deepEqual(loadHumanLabels(dir, '/nonexistent/human-labels.json'), { labels: {} });
  });

  test('the old flat format is rejected with a message', () => {
    assert.throws(() => loadHumanLabels(dir, write({ C01: 'pass' })), /must be \{"evaluation"/);
  });
});

describe('use-cases.md', () => {
  const run = (overrides: Partial<RunRecord>): RunRecord => ({
    case_id: 'C01', run: 1, model: 'm', judge_model: null, run_id: 'r', trace: 'logs/r.jsonl', trace_md: 'logs/r.md',
    status: 'failed_validation', decision: null, result: null, submitted: null, validation_errors: ['e'], error: null,
    graders: gradeRun(caseOf('C01'), { error: 'x', trace: [], allowedLabels: ALLOWED }), passed: false,
    latency_ms: 1, tokens: null, turns: 1, judge: null,
    ...overrides,
  });
  const only = (r: RunRecord) => renderUseCases('eval/results/x', [r], [caseOf('C01')]);

  test('model text in code spans cannot break out of them', () => {
    const result = { ...c01Right, component: 'a`b', severity: 'hi\n# heading', labels: ['x`y', ''] };
    const md = only(run({ result, decision: 'new_bug' }));
    assert.ok(md.includes('**Component:** `` a`b ``'), md);
    assert.ok(md.includes('**Severity:** `hi # heading`'), md);
    assert.ok(md.includes('**Labels:** `` x`y ``, (empty)'), md);
  });

  test('a schema-invalid submission is shown, pretty-printed', () => {
    const md = only(run({ submitted: '{"result":{"decision":"duplicate","likely_files":[]}}' }));
    assert.ok(md.includes('What the model submitted in its last attempt'));
    assert.ok(md.includes('  "result": {\n    "decision": "duplicate",'));
    assert.ok(md.includes('[trace](../../../logs/r.md)'));
  });
});

describe('judge input', () => {
  const report = { id: 'C01', title: 'Blank page', body: 'b' };
  const draft: NewBugResult = {
    ...c01Right,
    summary: 'SECRET SUMMARY',
    reply_to_reporter: 'SECRET REPLY',
    issue_draft: { title: 'Session not saved', body: 'The reset handler never saves the session.' },
  };

  test('is exactly the posted GitHub issue, the report and the verified evidence', () => {
    const input = JSON.parse(judgeInput(report, draft));
    assert.deepEqual(input, {
      bug_report: { title: 'Blank page', body: 'b' },
      github_issue: {
        title: 'Session not saved',
        body: 'The reset handler never saves the session.',
        labels: ['bug', 'auth'],
      },
      evidence: c01Right.evidence,
    });
    // Not the reply, the summary, or anything the CLI doesn't post (likely_files, severity, component).
    assert.doesNotMatch(JSON.stringify(input), /SECRET SUMMARY|SECRET REPLY|session never saved|\.\/src\/\/auth|likely_files|severity|component/);
  });

  test('only a validated new_bug is judged', () => {
    const valid = { ok: true, errors: [] };
    assert.equal(draftToJudge(draft, valid), draft);
    assert.equal(draftToJudge(draft, { ok: false, errors: ['e'] }), null);
    assert.equal(draftToJudge(undefined, valid), null);
    assert.equal(draftToJudge({ ...common, decision: 'out_of_scope', reason: 'r' }, valid), null);
  });
});

describe('runs.jsonl', () => {
  test('is rewritten whole, and only runs.jsonl is read (not the pre-regrade copy)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'runs-'));
    writeFileSync(path.join(dir, 'runs.before-regrade.jsonl'), '{"case_id":"OLD"}\n');
    const records = [{ case_id: 'C01', run: 1 }, { case_id: 'C01', run: 2 }] as RunRecord[];
    writeRuns(dir, records);
    writeRuns(dir, records.slice(0, 1));
    assert.deepEqual(readRuns(dir), records.slice(0, 1));
  });
});
