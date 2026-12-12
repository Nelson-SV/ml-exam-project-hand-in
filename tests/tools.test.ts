// Run with: npm test. No model is needed: the tools are invoked the way the SDK does it.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, describe, test } from 'node:test';
import { Agent, type Model, run, RunContext, setTracingDisabled, Usage } from '@openai/agents';
import { createGithubBackend, createGithubIssue } from '../src/backend/github.ts';
import { createLocalBackend } from '../src/backend/local.ts';
import {
  MAX_CODE_MATCHES,
  MAX_FILE_LINES,
  MAX_ISSUE_RESULTS,
  type TriageBackend,
} from '../src/backend/types.ts';
import { loadConfig } from '../src/config.ts';
import { createRunId, plainText, redact, RunLogger, secretsOf } from '../src/logger.ts';
import { createTools, type TriageContext } from '../src/tools.ts';

const config = loadConfig({
  LLM_BASE_URL: 'http://host.docker.internal:11434/v1',
  LLM_MODEL: 'test-model',
  LLM_API_KEY: 'secret-api-key-123',
  GITHUB_TOKEN: 'secret-github-token-456',
});

setTracingDisabled(true);

const tmp = await mkdtemp(path.join(tmpdir(), 'tools-test-'));
after(() => rm(tmp, { recursive: true, force: true }));

let runs = 0;
/** The tools wired to a backend, plus a fresh run context and trace. */
function setup(backend: TriageBackend = createLocalBackend()) {
  const report = { id: `T${++runs}`, title: 'Test report', body: 'Something is wrong.' };
  const context: TriageContext = { logger: new RunLogger(report, config, { dir: tmp }), toolCalls: [] };
  const tools = createTools(backend);

  /** Returns what the model would get back, parsed unless it's file content. */
  async function call(name: string, args: unknown): Promise<any> {
    const found = tools.find((candidate) => candidate.name === name);
    assert.ok(found, `no tool called ${name}`);
    const output: unknown = await found.invoke(new RunContext(context), JSON.stringify(args));
    if (typeof output !== 'string' || !output.startsWith('{')) return output;
    return JSON.parse(output);
  }
  return { context, call };
}

const readLines = async (file: string) => (await readFile(file, 'utf8')).trimEnd().split('\n');

describe('tools: happy paths', () => {
  test('the five tools exist', () => {
    const names = createTools(createLocalBackend()).map((tool) => tool.name);
    assert.deepEqual(names, ['list_files', 'search_code', 'read_file', 'search_issues', 'get_issue']);
  });

  test('list_files returns the demo app only', async () => {
    const files: string[] = await setup().call('list_files', {});
    assert.ok(files.includes('src/notes/search.ts'));
    assert.ok(files.includes('public/app.js'));
    assert.ok(files.includes('README.md'));
    assert.ok(!files.some((file) => /answer-key|issues\.json|repo-config|eval|\.\./.test(file)));
  });

  test('search_code is case-insensitive and gives path, line and text', async () => {
    const matches = await setup().call('search_code', { query: 'max_note_length' });
    assert.deepEqual(matches[0], {
      path: 'src/notes/notesService.ts',
      line: 6,
      text: 'export const MAX_NOTE_LENGTH = 500;',
    });
    assert.equal(matches.length, 2);
  });

  test(`search_code ranks lines with more of the words first, up to ${MAX_CODE_MATCHES}`, async () => {
    const { call } = setup();
    const ranked = await call('search_code', { query: 'const MAX_NOTE_LENGTH' });
    assert.match(ranked[0].text, /const MAX_NOTE_LENGTH/);
    assert.equal((await call('search_code', { query: 'e' })).length, MAX_CODE_MATCHES);
    assert.deepEqual(await call('search_code', { query: 'zzz-nothing' }), []);
    assert.match((await call('search_code', { query: '  ' })).error, /empty/);
  });

  test('search_code cannot see the answer key', async () => {
    assert.deepEqual(await setup().call('search_code', { query: 'planted' }), []);
  });

  test('read_file returns numbered lines', async () => {
    const content: string = await setup().call('read_file', { path: 'src/notes/search.ts' });
    assert.match(content, /^1 \| import/);
    assert.match(content, /\n6 \| {3}const needle = query\.toLowerCase\(\)\.trim\(\);\n/);
    assert.doesNotMatch(content, /truncated/);
  });

  test(`read_file truncates after ${MAX_FILE_LINES} lines with a note`, async () => {
    const appDir = await mkdtemp(path.join(tmp, 'long-'));
    await writeFile(path.join(appDir, 'long.txt'), 'line\n'.repeat(MAX_FILE_LINES + 1));
    const { call, context } = setup(createLocalBackend({ appDir }));
    const lines = (await call('read_file', { path: 'long.txt' })).split('\n');
    assert.equal(lines.length, MAX_FILE_LINES + 1);
    assert.equal(lines[MAX_FILE_LINES - 1], `${MAX_FILE_LINES} | line`);
    assert.equal(lines[MAX_FILE_LINES], `[truncated: showing the first ${MAX_FILE_LINES} of ${MAX_FILE_LINES + 1} lines]`);
    assert.equal(context.toolCalls[0].summary, `${MAX_FILE_LINES} lines (truncated)`);
  });

  test('search_issues returns number, title, state and snippet', async () => {
    const issues = await setup().call('search_issues', { query: 'password reset email' });
    assert.equal(issues[0].number, 8);
    assert.deepEqual(Object.keys(issues[0]), ['number', 'title', 'state', 'snippet']);
    assert.ok(issues.length <= MAX_ISSUE_RESULTS);
  });

  test(`search_issues returns at most ${MAX_ISSUE_RESULTS}, and nothing for unrelated words`, async () => {
    const { call } = setup();
    const broad = await call('search_issues', { query: 'note password email search server' });
    assert.equal(broad.length, MAX_ISSUE_RESULTS);
    assert.deepEqual(await call('search_issues', { query: 'kubernetes' }), []);
    assert.match((await call('search_issues', { query: 'the of a' })).error, /no searchable words/);
  });

  test('get_issue returns the full issue', async () => {
    const issue = await setup().call('get_issue', { number: 4 });
    assert.equal(issue.title, 'Note count says 12 but I can only find 11');
    assert.equal(issue.state, 'open');
    assert.deepEqual(issue.labels, ['bug', 'notes']);
    assert.match(issue.body, /my oldest note/);
  });
});

describe('search ranking for the duplicate case (C03)', async () => {
  const cases = JSON.parse(await readFile(new URL('../eval/cases.json', import.meta.url), 'utf8'));
  const c03 = cases.find((item: { id: string }) => item.id === 'C03');

  // Worst rank #4 may have. A short query finds it first; the long ones only put it third,
  // a known, accepted weakness. If a change moves it lower,
  // this fails; if it moves higher, tighten the number.
  const queries: [name: string, query: string, worstRank: number][] = [
    ['title', c03.title, 1],
    ['first sentence', c03.body.split('.')[0], 1],
    ['body', c03.body, 3],
    ['title and body', `${c03.title} ${c03.body}`, 3],
  ];
  for (const [name, query, worstRank] of queries) {
    test(`ranks issue #4 at most ${worstRank} for C03's ${name}`, async () => {
      const issues: { number: number }[] = await setup().call('search_issues', { query });
      const rank = issues.findIndex((issue) => issue.number === 4) + 1;
      assert.ok(rank >= 1 && rank <= worstRank, `#4 ranked ${rank || 'nowhere'}, expected 1-${worstRank}`);
    });
  }
});

describe('fixable errors go back to the model', () => {
  test('file not found', async () => {
    const { call, context } = setup();
    const result = await call('read_file', { path: 'src/x.ts' });
    assert.deepEqual(result, { error: 'File not found: src/x.ts. Use list_files.' });
    assert.equal(context.toolCalls[0].error, result.error);
  });

  test('issue not found', async () => {
    const result = await setup().call('get_issue', { number: 999 });
    assert.deepEqual(result, { error: 'Issue #999 not found. Use search_issues.' });
  });

  test('invalid arguments', async () => {
    const { call, context } = setup();
    const result = await call('get_issue', { number: 'four' });
    assert.match(result.error, /Invalid arguments for get_issue/);
    assert.equal(context.toolCalls[0].name, 'get_issue');
    assert.ok(context.toolCalls[0].error);
  });
});

describe('path safety', () => {
  const answerKey = fileURLToPath(new URL('../fixtures/answer-key.md', import.meta.url));
  const attempts = [
    '../answer-key.md',
    '../issues.json',
    '../../eval/cases.json',
    'src/../../answer-key.md',
    'src\\..\\..\\answer-key.md',
    answerKey,
    '/etc/passwd',
  ];
  for (const attempt of attempts) {
    test(`blocks ${attempt}`, async () => {
      const result = await setup().call('read_file', { path: attempt });
      assert.match(result.error, /^Path not allowed/);
    });
  }

  test('does not follow symlinks out of the repository', async () => {
    const appDir = await mkdtemp(path.join(tmp, 'app-'));
    await writeFile(path.join(appDir, 'ok.txt'), 'fine');
    await symlink(answerKey, path.join(appDir, 'link.md'));
    await symlink(path.dirname(answerKey), path.join(appDir, 'linked-dir'));
    const { call } = setup(createLocalBackend({ appDir }));
    assert.deepEqual(await call('list_files', {}), ['ok.txt']);
    assert.match((await call('read_file', { path: 'link.md' })).error, /File not found/);
    assert.match((await call('read_file', { path: 'linked-dir/answer-key.md' })).error, /File not found/);
  });

  test('skips dot files such as .DS_Store', async () => {
    const appDir = await mkdtemp(path.join(tmp, 'app-'));
    await writeFile(path.join(appDir, 'ok.txt'), 'fine');
    await writeFile(path.join(appDir, '.DS_Store'), 'junk');
    const { call } = setup(createLocalBackend({ appDir }));
    assert.deepEqual(await call('list_files', {}), ['ok.txt']);
  });
});

test('read_file of an empty file has no numbered lines', async () => {
  const appDir = await mkdtemp(path.join(tmp, 'app-'));
  await writeFile(path.join(appDir, 'empty.ts'), '');
  const { call } = setup(createLocalBackend({ appDir }));
  assert.equal(await call('read_file', { path: 'empty.ts' }), '');
});

describe('infrastructure errors stop the run', () => {
  test('unreadable issues.json throws and is logged', async () => {
    const { call, context } = setup(createLocalBackend({ issuesFile: path.join(tmp, 'missing.json') }));
    await assert.rejects(call('search_issues', { query: 'password' }), /ENOENT/);
    await assert.rejects(call('get_issue', { number: 1 }), /ENOENT/);
    assert.equal(context.toolCalls.length, 2);
    assert.match(context.toolCalls[0].error ?? '', /ENOENT/);
  });

  test('malformed issues.json throws', async () => {
    const issuesFile = path.join(tmp, 'bad.json');
    await writeFile(issuesFile, '[{"number": "one"}]');
    await assert.rejects(setup(createLocalBackend({ issuesFile })).call('get_issue', { number: 1 }));
  });

  test('missing repository folder throws', async () => {
    const { call } = setup(createLocalBackend({ appDir: path.join(tmp, 'no-such-dir') }));
    await assert.rejects(call('list_files', {}), /ENOENT/);
  });
});

describe('GitHub backend (fake GitHub, no network)', () => {
  const githubConfig = loadConfig({
    LLM_BASE_URL: 'http://host.docker.internal:11434/v1',
    LLM_MODEL: 'test-model',
    LLM_API_KEY: 'secret-api-key-123',
    TRIAGE_BACKEND: 'github',
    GITHUB_TOKEN: 'secret-github-token-456',
    GITHUB_REPO: 'someone/demo-notes',
  });
  const DEMO_APP = fileURLToPath(new URL('../fixtures/demo-app/', import.meta.url));
  const ISSUES = fileURLToPath(new URL('../fixtures/issues.json', import.meta.url));
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  /** A fake api.github.com serving fixtures/demo-app/ as the repository root, plus the fixture issues. */
  async function fakeGithub(override?: (url: URL, init: RequestInit) => Response | undefined) {
    const paths = await createLocalBackend().listFiles();
    const blobs = new Map<string, string>();
    for (const file of paths) blobs.set(`sha-${blobs.size}`, await readFile(path.join(DEMO_APP, file), 'utf8'));
    const shas = [...blobs.keys()];
    const tree = [
      ...paths.map((file, index) => ({ path: file, mode: '100644', type: 'blob', sha: shas[index], size: 10 })),
      { path: 'src', mode: '040000', type: 'tree', sha: 'tree-src' },
      { path: '.github/workflows/ci.yml', mode: '100644', type: 'blob', sha: 'hidden', size: 10 },
      { path: 'link.ts', mode: '120000', type: 'blob', sha: 'hidden', size: 10 },
    ];
    const fixtureIssues = JSON.parse(await readFile(ISSUES, 'utf8')) as { labels: string[] }[];
    const apiIssues = [
      ...fixtureIssues.map((issue) => ({ ...issue, labels: issue.labels.map((name) => ({ name })) })),
      { number: 9, title: 'A pull request', body: null, state: 'open', labels: [], pull_request: {} },
    ];
    const requests: { method: string; url: URL; body?: unknown; auth?: string }[] = [];

    const fetchImpl: typeof fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      const headers = new Headers(init.headers);
      requests.push({
        method: init.method ?? 'GET',
        url,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
        auth: headers.get('authorization') ?? undefined,
      });
      const overridden = override?.(url, init);
      if (overridden) return overridden;
      const route = url.pathname.replace('/repos/someone/demo-notes', '');
      if (route === '') return json({ default_branch: 'main' });
      if (route === '/git/trees/main') return json({ truncated: false, tree });
      if (route.startsWith('/git/blobs/')) {
        const content = blobs.get(route.slice('/git/blobs/'.length));
        if (content === undefined) return json({ message: 'Not Found' }, 404);
        return json({ content: Buffer.from(content).toString('base64'), encoding: 'base64' });
      }
      if (route === '/issues' && init.method === 'POST') return json({ number: 10, html_url: 'https://github.com/someone/demo-notes/issues/10' }, 201);
      if (route === '/issues') return json(url.searchParams.get('page') === '1' ? apiIssues : []);
      return json({ message: 'Not Found' }, 404);
    };
    return { fetchImpl, requests };
  }

  test('gives the same tool results as the local backend', async () => {
    const { fetchImpl, requests } = await fakeGithub();
    const github = createGithubBackend(githubConfig, fetchImpl);
    const local = createLocalBackend();
    assert.deepEqual(await github.listFiles(), await local.listFiles());
    for (const query of ['session', 'password reset', 'search notes']) {
      assert.deepEqual(await github.searchCode(query), await local.searchCode(query));
      assert.deepEqual(await github.searchIssues(query), await local.searchIssues(query));
    }
    for (const file of await local.listFiles()) assert.deepEqual(await github.readFile(file), await local.readFile(file));
    assert.deepEqual(await github.readFile('../answer-key.md'), await local.readFile('../answer-key.md'));
    for (const number of [1, 8, 9, 99]) {
      const [fromGithub, fromLocal] = [await github.getIssue(number), await local.getIssue(number)];
      // #9 is a pull request on GitHub, so it is not an issue there either.
      assert.deepEqual(fromGithub, fromLocal);
    }
    // Downloaded once: one tree, one blob per file, one issue list.
    assert.equal(requests.filter((request) => request.url.pathname.endsWith('/git/trees/main')).length, 1);
    assert.equal(requests.filter((request) => request.url.pathname.endsWith('/issues')).length, 1);
    assert.ok(requests.every((request) => request.auth === 'Bearer secret-github-token-456'));
    assert.ok(requests.every((request) => request.method === 'GET'));
  });

  test('skips dot files and symlinks', async () => {
    const files = await createGithubBackend(githubConfig, (await fakeGithub()).fetchImpl).listFiles();
    assert.ok(!files.some((file) => file.startsWith('.') || file === 'link.ts'));
  });

  for (const [status, message] of [
    [401, /rejected the token.*GITHUB_TOKEN/],
    [403, /refused access.*Issues read\/write/],
    [404, /404.*GITHUB_REPO/],
  ] as const) {
    test(`HTTP ${status} stops the run with a clear message`, async () => {
      const { fetchImpl } = await fakeGithub(() => json({ message: 'nope' }, status));
      const { call, context } = setup(createGithubBackend(githubConfig, fetchImpl));
      const error = await call('list_files', {}).then(() => undefined, (thrown: unknown) => thrown as Error);
      assert.match(error?.message ?? '', message);
      assert.ok(!error?.message.includes('secret-github-token-456'));
      assert.match(context.toolCalls[0].error ?? '', message);
    });
  }

  test('a rate limit is retried after Retry-After', async () => {
    let limited = 0;
    const { fetchImpl } = await fakeGithub((url) =>
      url.pathname.endsWith('/issues') && limited++ === 0
        ? json({ message: 'secondary rate limit' }, 403, { 'retry-after': '0' })
        : undefined,
    );
    const warn = console.warn;
    console.warn = () => {};
    try {
      const issue = await createGithubBackend(githubConfig, fetchImpl).getIssue(1);
      assert.equal((issue as { number: number }).number, 1);
    } finally {
      console.warn = warn;
    }
    assert.equal(limited, 2);
  });

  test('a rate limit with a long wait fails instead of hanging', async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 3600);
    const { fetchImpl } = await fakeGithub(() =>
      json({ message: 'API rate limit exceeded' }, 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset }),
    );
    await assert.rejects(createGithubBackend(githubConfig, fetchImpl).listFiles(), /rate limit/);
  });

  test('createGithubIssue posts the draft with the labels', async () => {
    const { fetchImpl, requests } = await fakeGithub();
    const draft = { title: 'Blank dashboard after password reset', body: 'Steps…', labels: ['bug', 'auth'] };
    const created = await createGithubIssue(githubConfig, draft, fetchImpl);
    assert.deepEqual(created, { number: 10, url: 'https://github.com/someone/demo-notes/issues/10' });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url.href, 'https://api.github.com/repos/someone/demo-notes/issues');
    assert.deepEqual(requests[0].body, draft);
  });

  test('GITHUB_REPO must be owner/name', () => {
    assert.throws(() => createGithubBackend({ ...githubConfig, githubRepo: '../../user' }), /owner\/name/);
  });
});

describe('inside the SDK agent loop (scripted model, no LLM)', () => {
  /** Runs an agent whose "model" makes the given tool calls one per turn, then answers. */
  async function runScripted(calls: [name: string, args: string][], backend = createLocalBackend()) {
    const { context } = setup(backend);
    const seenByModel: string[] = [];
    let turn = 0;
    const model: Model = {
      async getResponse(request) {
        const last = typeof request.input === 'string' ? undefined : request.input.at(-1);
        if (last?.type === 'function_call_result') seenByModel.push(JSON.stringify(last.output));
        const next = calls[turn++];
        return {
          usage: new Usage(),
          output: next
            ? [{ type: 'function_call', callId: `call-${turn}`, name: next[0], arguments: next[1] }]
            : [
                {
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'done' }],
                },
              ],
        };
      },
      getStreamedResponse() {
        throw new Error('not used');
      },
    };
    const agent = new Agent<TriageContext>({ name: 'Scripted', model, tools: createTools(backend) });
    const finished = run(agent, 'go', { context });
    return { context, seenByModel, finished };
  }

  test('records calls in the run context and lets the model recover from mistakes', async () => {
    const { context, seenByModel, finished } = await runScripted([
      ['search_issues', '{"query":"last note missing"}'],
      ['read_file', '{"path":"../answer-key.md"}'],
      ['get_issue', '{"number":"four"}'],
      ['get_issue', '{"number":4}'],
    ]);
    assert.equal((await finished).finalOutput, 'done');
    assert.deepEqual(
      context.toolCalls.map((call) => [call.name, Boolean(call.error)]),
      [
        ['search_issues', false],
        ['read_file', true],
        ['get_issue', true],
        ['get_issue', false],
      ],
    );
    assert.match(seenByModel[1], /Path not allowed/);
    assert.match(seenByModel[2], /Invalid arguments for get_issue/);
    assert.match(seenByModel[3], /Note count says 12/);
  });

  // A known gap: the SDK handles this before our code, so it isn't in toolCalls.
  test('arguments that are not JSON are answered by the SDK itself', async () => {
    const { context, seenByModel, finished } = await runScripted([['get_issue', 'not json']]);
    await finished;
    assert.match(seenByModel[0], /error occurred while parsing tool arguments/);
    assert.deepEqual(context.toolCalls, []);
  });

  test('an infrastructure error stops the run', async () => {
    const broken = createLocalBackend({ issuesFile: path.join(tmp, 'missing.json') });
    const { context, seenByModel, finished } = await runScripted([['get_issue', '{"number":4}']], broken);
    await assert.rejects(finished, /ENOENT/);
    assert.deepEqual(seenByModel, []);
    assert.equal(context.toolCalls.length, 1);
  });
});

describe('trace logging', () => {
  test('writes every event to JSONL and a numbered Markdown trace', async () => {
    const { call, context } = setup();
    await call('search_issues', { query: 'password reset email' });
    await call('read_file', { path: 'src/x.ts' });
    context.logger.log({ type: 'model_output', raw: '{"result": 1}' });
    context.logger.log({ type: 'validation', ok: false, errors: ['Quote not found'] });
    context.logger.log({ type: 'repair_attempt', errors: ['Quote not found'] });
    context.logger.log({ type: 'validation', ok: true, errors: [] });
    context.logger.log({ type: 'final', decision: 'new_bug', status: 'approved' });
    context.logger.end({ input: 10, output: 5, total: 15 });

    const events = (await readLines(context.logger.jsonlPath)).map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map((event) => event.type),
      [
        'run_start',
        'tool_call',
        'tool_call',
        'model_output',
        'validation',
        'repair_attempt',
        'validation',
        'final',
        'run_end',
      ],
    );
    assert.equal(events[0].model, 'test-model');
    assert.equal(events[0].baseUrlHost, 'host.docker.internal:11434');
    assert.equal(events[0].report.title, 'Test report');
    assert.equal(events[1].name, 'search_issues');
    assert.deepEqual(events[1].args, { query: 'password reset email' });
    assert.match(events[1].summary, /issues: #8/);
    assert.equal(typeof events[1].ms, 'number');
    assert.equal(events[1].error, undefined);
    assert.match(events[2].error, /File not found/);
    assert.deepEqual(events.at(-1).tokens, { input: 10, output: 5, total: 15 });

    const markdown = await readFile(context.logger.mdPath, 'utf8');
    assert.match(markdown, /^1\. `search_issues\(\{"query":"password reset email"\}\)` -> \d issues: #8/m);
    assert.match(markdown, /^2\. `read_file\(\{"path":"src\/x\.ts"\}\)` -> ERROR: File not found/m);
    assert.match(markdown, /^7\. \*\*Final:\*\* new_bug \(approved\)$/m);
  });

  test('never writes API keys or tokens', async () => {
    const { context } = setup();
    context.logger.end();
    const written =
      (await readFile(context.logger.jsonlPath, 'utf8')) + (await readFile(context.logger.mdPath, 'utf8'));
    assert.doesNotMatch(written, /secret-api-key-123|secret-github-token-456/);
  });

  test('untrusted text cannot render as a link, image or HTML', async () => {
    const title = 'see [here](http://x) ![p](http://x/p.png) <img src=x> &amp;';
    const logger = new RunLogger({ id: 'md', title, body: 'b' }, config, { dir: tmp });
    logger.log({ type: 'validation', ok: false, errors: ['bad [link](http://x)'] });
    logger.log({ type: 'tool_call', name: 'read_file', args: {}, summary: 'ok', error: '<b>x</b>', ms: 1 });
    const markdown = await readFile(logger.mdPath, 'utf8');
    assert.ok(markdown.includes(`## Report md: ${plainText(title)}`));
    assert.doesNotMatch(markdown, /(?<!\\)\[[^\]]*\]\(|(?<!\\)<(img|b)\b|(?<!\\)&amp;/);
    assert.equal(plainText('[a](b) <i> !x & _y_'), '\\[a\\]\\(b\\) \\<i\\> \\!x \\& \\_y\\_');
  });

  test('keys that show up in reports, tool args or model output are redacted', async () => {
    const groqKey = `gsk_${'a'.repeat(40)}`;
    const logger = new RunLogger({ id: 'keys', title: 'leak', body: `my key is ${groqKey}` }, config, { dir: tmp });
    logger.log({ type: 'tool_call', name: 'search_code', args: { query: 'secret-api-key-123' }, summary: 'x', ms: 1 });
    logger.log({ type: 'model_output', raw: { echoed: 'secret-github-token-456 ghp_' + 'b'.repeat(36) } });
    logger.end();
    const written = (await readFile(logger.jsonlPath, 'utf8')) + (await readFile(logger.mdPath, 'utf8'));
    assert.doesNotMatch(written, /secret-api-key-123|secret-github-token-456|gsk_a{20}|ghp_b{20}/);
    assert.match(written, /\[REDACTED\]/);
    for (const line of (await readFile(logger.jsonlPath, 'utf8')).trim().split('\n')) JSON.parse(line);
  });

  test('secretsOf: the GitHub token too, and both inside a JSON string (as the eval runner writes them)', () => {
    const env = { LLM_BASE_URL: 'http://x/v1', LLM_MODEL: 'm', LLM_API_KEY: 'api"key\\with-quote', GITHUB_TOKEN: 'plain-github-token-1234' };
    const record = JSON.stringify({ error: `echo ${env.LLM_API_KEY} and ${env.GITHUB_TOKEN}` });
    const redacted = redact(record, secretsOf(loadConfig(env)));
    assert.doesNotMatch(redacted, /with-quote|plain-github-token/);
    assert.deepEqual(JSON.parse(redacted), { error: 'echo [REDACTED] and [REDACTED]' });
  });

  test('a short placeholder key (Ollama\'s "ollama") is not redacted', async () => {
    const ollama = loadConfig({ LLM_BASE_URL: 'http://localhost:11434/v1', LLM_MODEL: 'ollama-model', LLM_API_KEY: 'ollama' });
    const logger = new RunLogger({ id: 'short', title: 'ollama', body: 'b' }, ollama, { dir: tmp });
    assert.match(await readFile(logger.mdPath, 'utf8'), /## Report short: ollama$/m);
    assert.equal(redact('text', ['']), 'text');
  });

  test('report text cannot break out of its code block', async () => {
    const body = '```\n# not a heading\n````';
    const logger = new RunLogger({ id: 'fence', title: 'a\nb', body }, config, { dir: tmp });
    const markdown = await readFile(logger.mdPath, 'utf8');
    assert.ok(markdown.includes(`\`\`\`\`\`text\n${body}\n\`\`\`\`\``));
    assert.ok(markdown.includes('## Report fence: a b'));
  });

  test('run id is timestamp + report id, safe as a file name', () => {
    const now = new Date('2026-12-07T10:20:30.456Z');
    assert.equal(createRunId('C01', now), '2026-12-07T10-20-30-456Z_C01');
    assert.equal(createRunId('../../etc', now), '2026-12-07T10-20-30-456Z_______etc');
  });
});
