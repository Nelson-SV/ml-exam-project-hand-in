// One run = logs/<run-id>.jsonl (for graders) + logs/<run-id>.md (for humans).
// Both are appended to as events happen, so a crashed run still leaves its trace.
//
// The config only enters through describeConfig(), so keys and tokens are never written as
// config. Report text, tool arguments and model output are untrusted and written as they
// are, so every line also goes through redact() in case a key appears in them.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Config, describeConfig } from './config.ts';
import type { BugReport, Decision } from './schemas.ts';

const LOG_DIR = fileURLToPath(new URL('../logs/', import.meta.url));

export interface ToolCallRecord {
  name: string;
  args: unknown;
  summary: string; // short description of the result
  ms: number;
  error?: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  total: number;
}

/** run_start and run_end are written by the logger itself. */
export type LogEvent =
  | ({ type: 'tool_call' } & ToolCallRecord)
  | { type: 'model_output'; raw: unknown }
  | { type: 'validation'; ok: boolean; errors: string[] }
  | { type: 'repair_attempt'; errors: string[] }
  | { type: 'final'; decision?: Decision; status: 'approved' | 'rejected' | 'failed_validation' };

type LoggerEvent =
  | { type: 'run_start'; report: BugReport; model: string; baseUrlHost: string; config: ReturnType<typeof describeConfig> }
  | { type: 'run_end'; totalMs: number; tokens?: TokenUsage };

/** Timestamp + report id, safe to use as a file name (the report id is untrusted input). */
export function createRunId(reportId: string, now = new Date()): string {
  const timestamp = now.toISOString().replace(/[:.]/g, '-');
  return `${timestamp}_${reportId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}`;
}

const REDACTED = '[REDACTED]';
// Common API key and token shapes (OpenAI/Groq-style, GitHub), wherever they come from.
const KEY_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
// Shorter configured values (Ollama ignores the key, so it is often just "ollama") are
// not secrets, and blanking every occurrence of them would wreck the trace.
const MIN_SECRET_LENGTH = 12;

/** The configured secrets, in the forms they can take in plain text and inside JSON strings. */
export function secretsOf(config: Config): string[] {
  return [config.apiKey, config.githubToken]
    .filter((value): value is string => !!value && value.length >= MIN_SECRET_LENGTH)
    .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]);
}

/** Blanks the configured secrets and anything shaped like a key. */
export function redact(text: string, secrets: string[] = []): string {
  const withoutConfigured = secrets.reduce((out, secret) => (secret ? out.replaceAll(secret, REDACTED) : out), text);
  return withoutConfigured.replace(KEY_PATTERN, REDACTED);
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * Untrusted text on one line, with the Markdown that could render as a link, image or HTML
 * (or as emphasis) escaped. Code spans and code blocks need no escaping; they use fenceFor.
 */
export const plainText = (text: string) => oneLine(text).replace(/[\\`*_~[\]()<>!&]/g, '\\$&');

/** A backtick fence longer than any inside the text, so untrusted text can't break out. */
function fenceFor(text: string, minimum: number): string {
  const longest = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  return '`'.repeat(Math.max(minimum, longest + 1));
}

/** Untrusted text as a code span that it can't break out of. */
export function inlineCode(text: string): string {
  const fence = fenceFor(text, 1);
  const pad = fence.length > 1 ? ' ' : '';
  return `${fence}${pad}${oneLine(text)}${pad}${fence}`;
}

function codeBlock(text: string, indent = ''): string {
  const fence = fenceFor(text, 3);
  return [`${fence}text`, ...text.split(/\r?\n/), fence].map((line) => indent + line).join('\n');
}

const bulletList = (items: string[]) => items.map((item) => `\n    - ${plainText(item)}`).join('');

function describeStep(event: LogEvent): string {
  switch (event.type) {
    case 'tool_call': {
      const args = typeof event.args === 'string' ? event.args : JSON.stringify(event.args);
      const outcome = event.error ? `ERROR: ${event.error}` : event.summary;
      return `${inlineCode(`${event.name}(${args})`)} -> ${plainText(outcome)} (${event.ms} ms)`;
    }
    case 'model_output': {
      const raw = typeof event.raw === 'string' ? event.raw : String(JSON.stringify(event.raw, null, 2));
      return `Model output:\n\n${codeBlock(raw, '    ')}`;
    }
    case 'validation':
      return `Validation: ${event.ok ? 'passed' : `failed${bulletList(event.errors)}`}`;
    case 'repair_attempt':
      return `Repair attempt, errors sent back to the agent:${bulletList(event.errors)}`;
    case 'final':
      return `**Final:** ${event.decision ?? 'no decision'} (${event.status})`;
  }
}

export class RunLogger {
  readonly runId: string;
  readonly jsonlPath: string;
  readonly mdPath: string;
  private readonly started = Date.now();
  private steps = 0;
  private readonly secrets: string[];

  constructor(report: BugReport, config: Config, { dir = LOG_DIR } = {}) {
    this.runId = createRunId(report.id);
    this.jsonlPath = path.join(dir, `${this.runId}.jsonl`);
    this.mdPath = path.join(dir, `${this.runId}.md`);

    const safe = describeConfig(config);
    this.secrets = secretsOf(config);
    mkdirSync(dir, { recursive: true });
    // 'wx' fails if the file exists, so two runs can never share a trace.
    writeFileSync(this.jsonlPath, '', { flag: 'wx' });
    writeFileSync(this.mdPath, '', { flag: 'wx' });
    this.writeJson({ type: 'run_start', report, model: safe.model, baseUrlHost: safe.baseUrlHost, config: safe });
    this.writeMd(
      [
        `# Run ${this.runId}`,
        `Model ${inlineCode(safe.model)} at ${safe.baseUrlHost}, backend ${safe.backend}.`,
        `## Report ${plainText(report.id)}: ${plainText(report.title)}`,
        codeBlock(report.body),
        '## Trace',
        '',
      ].join('\n\n'),
    );
  }

  log(event: LogEvent): void {
    this.writeJson(event);
    this.writeMd(`${++this.steps}. ${describeStep(event)}\n`);
  }

  /** Call once, when the run is over. */
  end(tokens?: TokenUsage): void {
    const totalMs = Date.now() - this.started;
    this.writeJson({ type: 'run_end', totalMs, tokens });
    const usage = tokens ? `${tokens.total} tokens (${tokens.input} in, ${tokens.output} out)` : 'tokens not available';
    this.writeMd(`\nRun took ${totalMs} ms, ${usage}.\n`);
  }

  private writeJson(event: LogEvent | LoggerEvent): void {
    const line = JSON.stringify({ ts: new Date().toISOString(), ...event });
    appendFileSync(this.jsonlPath, `${redact(line, this.secrets)}\n`);
  }

  private writeMd(text: string): void {
    appendFileSync(this.mdPath, redact(text, this.secrets));
  }
}
