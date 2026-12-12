// One report end to end: agent → validator → one repair attempt → approval.
// Never prompts or creates anything itself, so the evaluation runner can call it too.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MaxTurnsExceededError,
  type Model,
  ModelBehaviorError,
  ModelRefusalError,
  OpenAIChatCompletionsModel,
  run,
} from '@openai/agents';
import { createTriageAgent, MAX_TURNS, SUBMIT_TOOL } from './agent.ts';
import { createGithubBackend } from './backend/github.ts';
import { createLocalBackend } from './backend/local.ts';
import { type Issue, isToolError, isTruncationNote, type TriageBackend } from './backend/types.ts';
import { type Config, setupLLM } from './config.ts';
import { repairMessage, reportMessage } from './instructions.ts';
import { RunLogger, type TokenUsage, type ToolCallRecord } from './logger.ts';
import { BugReport, RepoConfig, type TriageResult } from './schemas.ts';
import type { TriageContext } from './tools.ts';
import { type Fixtures, parseSubmission, validate, type Validation } from './validator.ts';

const REPO_CONFIG_FILE = new URL('../fixtures/repo-config.json', import.meta.url);
const REJECTED_DIR = fileURLToPath(new URL('../reports/rejected/', import.meta.url));

export type TriageStatus = 'approved' | 'rejected' | 'failed_validation';

export interface TriageOptions {
  config: Config;
  /** Asked only for a valid result. Without it every valid result counts as approved. */
  approve?: (result: TriageResult, runId: string) => Promise<boolean>;
  // For tests: a scripted model and temporary folders.
  model?: Model;
  backend?: TriageBackend;
  logDir?: string;
  rejectedDir?: string;
}

export interface TriageOutcome {
  /** Missing if the model never produced a schema-valid result. */
  result?: TriageResult;
  validation: Validation;
  status: TriageStatus;
  runId: string;
  /** What the model submitted in the last attempt, as it wrote it (valid or not). */
  submitted: string;
}

interface Attempt {
  result?: TriageResult;
  validation: Validation;
  submitted: string; // what the model sent, valid or not, for the repair and the report
}

export async function runTriage(input: BugReport, options: TriageOptions): Promise<TriageOutcome> {
  const { config, approve = async () => true, rejectedDir = REJECTED_DIR } = options;
  const report = BugReport.parse(input);
  const repoConfig = RepoConfig.parse(JSON.parse(readFileSync(REPO_CONFIG_FILE, 'utf8')));
  const backend = options.backend ?? (config.backend === 'github' ? createGithubBackend(config) : createLocalBackend());
  const model = options.model ?? new OpenAIChatCompletionsModel(setupLLM(config), config.model);

  const logger = new RunLogger(report, config, { dir: options.logDir });
  const context: TriageContext = { logger, toolCalls: [] };
  // Only calls whose result went back to the model count as investigation: one made in the
  // same reply as submit_result runs, but the model never sees what it returned. Reset for
  // the repair, which starts a fresh session without the earlier results.
  let seen: ToolCallRecord[] = [];
  let sent = 0; // how many of context.toolCalls are already dealt with
  let tokens: TokenUsage | undefined;
  let submitCalls: string[] = []; // of the current attempt

  // Every raw model response goes to the trace as it arrives, so it's there even when
  // run() throws later. It is the only complete record of malformed tool calls.
  const recording: Model = {
    async getResponse(request) {
      // This request carries the results of the calls made since the previous one.
      seen.push(...context.toolCalls.slice(sent));
      sent = context.toolCalls.length;
      let response;
      try {
        response = await model.getResponse(request);
      } catch (error) {
        let message = error instanceof Error ? error.message : String(error);
        if (config.apiKey.length >= 8) message = message.replaceAll(config.apiKey, '<redacted>');
        logger.log({ type: 'model_output', raw: { error: message, failed_generation: failedGeneration(error) } });
        throw error;
      }
      const raw = (response.providerData as { choices?: unknown } | undefined)?.choices ?? response.output;
      logger.log({ type: 'model_output', raw });
      for (const item of response.output) {
        if (item.type === 'function_call' && item.name === SUBMIT_TOOL) submitCalls.push(item.arguments);
      }
      const { inputTokens, outputTokens, totalTokens } = response.usage;
      if (totalTokens > 0) {
        tokens ??= { input: 0, output: 0, total: 0 };
        tokens.input += inputTokens;
        tokens.output += outputTokens;
        tokens.total += totalTokens;
      }
      return response;
    },
    getStreamedResponse: (request) => model.getStreamedResponse(request),
  };
  const agent = createTriageAgent(recording, backend, repoConfig);

  async function attempt(message: string): Promise<Attempt> {
    submitCalls = [];
    seen = [];
    sent = context.toolCalls.length; // calls left over from the last attempt were never seen
    let reply: unknown;
    try {
      reply = (await run(agent, message, { context, maxTurns: MAX_TURNS })).finalOutput;
    } catch (error) {
      // The model misbehaving is a failed attempt. Anything else (network, a broken
      // tool, a bug) stops the run.
      const problem = modelFailure(error);
      if (!problem) throw error;
      return { validation: { ok: false, errors: [problem] }, submitted: submitCalls.join('\n') || '(nothing)' };
    }

    const submitted =
      submitCalls.join('\n') || `(no submit_result call. You replied in text: ${String(reply ?? '')})`;
    const { result, errors } = parseSubmission(submitCalls);
    if (!result) return { validation: { ok: false, errors }, submitted };
    const fixtures = await loadFixtures(result, backend, repoConfig);
    return { result, validation: validate(result, seen, fixtures), submitted };
  }

  try {
    let last = await attempt(reportMessage(report));
    logger.log({ type: 'validation', ...last.validation });

    if (!last.validation.ok) {
      logger.log({ type: 'repair_attempt', errors: last.validation.errors });
      last = await attempt(repairMessage(report, last.submitted, last.validation.errors));
      logger.log({ type: 'validation', ...last.validation });
    }

    const { result, validation, submitted } = last;
    let status: TriageStatus = 'failed_validation';
    if (result && validation.ok) status = (await approve(result, logger.runId)) ? 'approved' : 'rejected';
    else writeRejected(rejectedDir, logger.runId, report, last);

    logger.log({ type: 'final', decision: result?.decision, status });
    return { result, validation, status, runId: logger.runId, submitted };
  } finally {
    logger.end(tokens);
  }
}

/** The message for the repair attempt if the error is the model's fault, else undefined. */
function modelFailure(error: unknown): string | undefined {
  if (error instanceof MaxTurnsExceededError) {
    return `You did not call submit_result within ${MAX_TURNS} turns. Investigate less and submit your result.`;
  }
  if (error instanceof ModelBehaviorError || error instanceof ModelRefusalError) {
    return `Your reply could not be processed: ${error.message} Use only the listed tools with valid JSON arguments.`;
  }
  if (failedGeneration(error) !== undefined) {
    return 'Your tool call was rejected as malformed. Use only the listed tools with valid JSON arguments.';
  }
  return undefined;
}

// Groq answers HTTP 400 when the model writes a broken tool call, with what it wrote in
// `failed_generation`. That is a bad reply, not a network problem.
function failedGeneration(error: unknown): unknown {
  const e = error as { status?: unknown; code?: unknown; error?: { failed_generation?: unknown } } | undefined;
  if (e?.status !== 400) return undefined;
  return e.error?.failed_generation ?? (e.code === 'tool_use_failed' ? '(not provided)' : undefined);
}

/** Looks up only what the result cites, through the same backend the agent used. */
export async function loadFixtures(
  result: TriageResult,
  backend: TriageBackend,
  repoConfig: RepoConfig,
): Promise<Fixtures> {
  const paths = new Set(result.evidence.flatMap((item) => (item.source === 'file' ? [item.path] : [])));
  const numbers = new Set(result.evidence.flatMap((item) => (item.source === 'issue' ? [item.number] : [])));
  if (result.decision === 'new_bug') {
    for (const file of result.likely_files) paths.add(file.path);
    if (result.suggested_fix) paths.add(result.suggested_fix.path);
  }
  if (result.decision === 'duplicate') for (const number of result.duplicate_of) numbers.add(number);

  const files = new Map<string, string>();
  for (const file of paths) {
    const content = await backend.readFile(file);
    if (isToolError(content)) continue;
    // Quotes are checked against what read_file showed the model: drop the truncation
    // note (not part of the file) and the "<number> | " in front of each line.
    const lines = content.split('\n');
    if (isTruncationNote(lines.at(-1))) lines.pop();
    files.set(file, lines.map((line) => line.replace(/^\d+ \| /, '')).join('\n'));
  }
  const issues = new Map<number, Issue>();
  for (const number of numbers) {
    const issue = await backend.getIssue(number);
    if (!isToolError(issue)) issues.set(number, issue);
  }
  return { files, issues, repoConfig };
}

/** Report text and model output are untrusted: indented, so they stay a code block. */
const indented = (text: string) => text.split(/\r?\n/).map((line) => `    ${line}`).join('\n');

function writeRejected(dir: string, runId: string, report: BugReport, last: Attempt): void {
  mkdirSync(dir, { recursive: true });
  const text = [
    `# Rejected: ${runId}`,
    `The result failed validation twice (first attempt and repair). Full trace: logs/${runId}.md`,
    '## Report',
    indented(`${report.id}: ${report.title}\n\n${report.body}`),
    '## Last result from the model',
    indented(last.submitted),
    '## Validation errors',
    indented(last.validation.errors.map((error) => `- ${error}`).join('\n')),
    '',
  ].join('\n\n');
  writeFileSync(path.join(dir, `${runId}.md`), text);
}
