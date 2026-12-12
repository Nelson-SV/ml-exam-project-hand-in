// npm run triage -- <report.json | -> [--yes]
// Triage one report, ask a human, then create the issue or archive the result.
// This is the only code that acts on a result.
import { openSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { ReadStream } from 'node:tty';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { createGithubIssue } from './backend/github.ts';
import { type Config, loadConfig } from './config.ts';
import { BugReport, type TriageResult } from './schemas.ts';
import { runTriage } from './triage.ts';

const OUTPUT_DIR = fileURLToPath(new URL('../output/', import.meta.url));
const CREATED_FILE = path.join(OUTPUT_DIR, 'created-issues.json');
const USAGE = 'Usage: npm run triage -- <report.json | -> [--yes]\nThe report is {"id": "...", "title": "...", "body": "..."}.';

// The result quotes untrusted text. Control characters could rewrite what the approver
// sees on screen (ANSI escapes, text direction overrides), so they are removed.
const printable = (value: string) => value.replace(/[^\P{Cc}\n\t]|\p{Bidi_Control}/gu, '');

const block = (value: string) => value.split('\n').map((line) => `  ${line}`).join('\n');

function format(result: TriageResult): string {
  const lines = [
    `Decision:  ${result.decision}`,
    `Severity:  ${result.severity}   Component: ${result.component}   Labels: ${result.labels.join(', ') || '(none)'}`,
    '',
    'Summary:',
    block(result.summary),
  ];
  switch (result.decision) {
    case 'new_bug':
      lines.push('', 'Likely files:', ...result.likely_files.map((file) => `  - ${file.path}: ${file.reason}`));
      if (result.suggested_fix) {
        lines.push('', 'Suggested fix:', block(`${result.suggested_fix.path}: ${result.suggested_fix.description}`));
      }
      lines.push('', 'Issue to create:', block(`${result.issue_draft.title}\n\n${result.issue_draft.body}`));
      break;
    case 'duplicate':
      lines.push('', `Duplicate of: ${result.duplicate_of.map((number) => `#${number}`).join(', ')}`);
      break;
    case 'needs_info':
      lines.push('', `Reason: ${result.reason}`, 'Questions:', ...result.questions.map((question) => `  - ${question}`));
      break;
    case 'not_a_bug':
      lines.push('', `Category: ${result.category}`, block(result.explanation));
      break;
    case 'out_of_scope':
      lines.push('', 'Reason:', block(result.reason));
      break;
  }
  lines.push('', 'Evidence:');
  if (result.evidence.length === 0) lines.push('  (none)');
  for (const item of result.evidence) {
    const where = item.source === 'file' ? item.path : `issue #${item.number}`;
    lines.push(`  - ${where}: "${item.quote.replace(/\s+/g, ' ').trim()}"`);
  }
  lines.push('', 'Reply to reporter:', block(result.reply_to_reporter));
  return printable(lines.join('\n'));
}

/** Where the approve/reject answer is typed. Opened before the run, so it fails early. */
function openAnswerInput(reportFromStdin: boolean): Readable {
  if (!reportFromStdin) return process.stdin;
  // stdin was used up by the report, so ask on the terminal itself.
  // A tty stream, not a file stream: a file read waiting on a terminal can't be cancelled,
  // so the process would not exit after the answer.
  try {
    return new ReadStream(openSync('/dev/tty', 'r'));
  } catch {
    throw new Error('No terminal for the approve/reject prompt. Pass the report as a file, or add --yes.');
  }
}

async function ask(input: Readable): Promise<boolean> {
  const lines = createInterface({ input, output: process.stdout });
  try {
    lines.setPrompt('\n[a]pprove / [r]eject: ');
    lines.prompt();
    for await (const line of lines) {
      const answer = line.trim().toLowerCase();
      if (answer === 'a' || answer === 'approve') return true;
      if (answer === 'r' || answer === 'reject') return false;
      lines.prompt();
    }
    // No answer is not a decision: nothing is created or archived.
    throw new Error('The input closed before an answer. Nothing was created or archived.');
  } finally {
    lines.close();
  }
}

/**
 * Local backend: the issue is only recorded in output/created-issues.json.
 * GitHub backend: a real issue is created, and recorded there too with its URL.
 */
async function createIssue(result: TriageResult & { decision: 'new_bug' }, runId: string, config: Config): Promise<void> {
  const draft = { title: result.issue_draft.title, body: result.issue_draft.body, labels: result.labels };
  const github = config.backend === 'github' ? await createGithubIssue(config, draft) : undefined;

  let existing: unknown[] = [];
  try {
    existing = z.array(z.unknown()).parse(JSON.parse(await readFile(CREATED_FILE, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const issue = {
    ...draft,
    ...(github && { repo: config.githubRepo, number: github.number, url: github.url }),
    run_id: runId,
    created_at: new Date().toISOString(),
  };
  await mkdir(OUTPUT_DIR, { recursive: true });
  await writeFile(CREATED_FILE, `${JSON.stringify([...existing, issue], null, 2)}\n`);
  if (github) console.log(`\nGitHub issue created: ${github.url}`);
  else console.log(`\nIssue created: output/created-issues.json`);
}

async function archive(result: TriageResult, runId: string, report: BugReport, approved: boolean): Promise<void> {
  const dir = path.join(OUTPUT_DIR, 'archive');
  await mkdir(dir, { recursive: true });
  const indented = (value: string) => value.split(/\r?\n/).map((line) => `    ${line}`).join('\n');
  const content = [
    `# ${approved ? 'Archived' : 'Rejected by a human'}: ${runId}`,
    '## Report',
    indented(`${report.id}: ${report.title}\n\n${report.body}`),
    '## Triage result',
    indented(format(result)),
    '',
  ].join('\n\n');
  await writeFile(path.join(dir, `${runId}.md`), content);
  console.log(`\n${approved ? 'Archived' : 'Rejected'}: output/archive/${runId}.md`);
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({ options: { yes: { type: 'boolean' } }, allowPositionals: true });
  if (positionals.length !== 1) {
    console.error(USAGE);
    return 1;
  }
  const [source] = positionals;
  const raw = source === '-' ? await text(process.stdin) : await readFile(source, 'utf8');
  const report = BugReport.parse(JSON.parse(raw));
  const config = loadConfig();
  // A real issue is only ever created after a human said yes, so no --yes here.
  if (config.backend === 'github' && values.yes) {
    throw new Error('--yes is not allowed with TRIAGE_BACKEND=github: a real issue needs a human to approve it.');
  }
  const input = values.yes ? undefined : openAnswerInput(source === '-');

  console.log(`Triaging ${printable(report.id)} with ${config.model}…`);
  try {
    const outcome = await runTriage(report, {
      config,
      approve: async (result) => {
        console.log(`\n${format(result)}`);
        return input ? ask(input) : true;
      },
    });
    const { result, status, runId, validation } = outcome;

    if (status === 'failed_validation' || !result) {
      console.error(`\nFailed validation twice:\n${printable(validation.errors.map((error) => `  - ${error}`).join('\n'))}`);
      console.error(`Report: reports/rejected/${runId}.md\nTrace:  logs/${runId}.md`);
      return 2;
    }
    if (status === 'approved' && result.decision === 'new_bug') await createIssue(result, runId, config);
    else await archive(result, runId, report, status === 'approved');
    console.log(`Trace: logs/${runId}.md`);
    return 0;
  } finally {
    if (input && input !== process.stdin) input.destroy();
  }
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
