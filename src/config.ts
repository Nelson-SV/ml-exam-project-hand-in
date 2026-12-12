// Reads the environment and wires up the Agents SDK. Switching between Ollama and Groq
// is only a change of env vars.
import { setDefaultOpenAIClient, setOpenAIAPI, setTracingDisabled } from '@openai/agents';
import OpenAI from 'openai';
import { z } from 'zod';
import { createRetryingFetch, LLM_TOTAL_TIMEOUT_MS } from './llm.ts';

// An empty line in .env ("JUDGE_MODEL=") counts as not set.
const blankToUndefined = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? undefined : value);
const required = z.preprocess(blankToUndefined, z.string({ error: 'is required' }));
const optional = z.preprocess(blankToUndefined, z.string().optional());

const Env = z
  .object({
    LLM_BASE_URL: required,
    LLM_MODEL: required,
    LLM_API_KEY: required,
    JUDGE_MODEL: optional,
    TRIAGE_BACKEND: z.preprocess(
      blankToUndefined,
      z.enum(['local', 'github'], { error: 'must be "local" or "github"' }).default('local'),
    ),
    GITHUB_TOKEN: optional,
    GITHUB_REPO: optional,
  })
  .superRefine((env, ctx) => {
    if (env.TRIAGE_BACKEND !== 'github') return;
    for (const name of ['GITHUB_TOKEN', 'GITHUB_REPO'] as const) {
      if (!env[name]) ctx.addIssue({ code: 'custom', path: [name], message: 'is required when TRIAGE_BACKEND=github' });
    }
  });

export interface Config {
  baseUrl: string;
  model: string;
  apiKey: string;
  judgeModel: string;
  backend: 'local' | 'github';
  githubToken?: string;
  githubRepo?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    // Only variable names and messages, never values: some of them are secrets.
    const problems = parsed.error.issues.map((issue) => `  - ${issue.path.join('.')} ${issue.message}`);
    throw new Error(`Invalid configuration:\n${problems.join('\n')}\nSet these in .env (see .env.example).`);
  }
  const e = parsed.data;
  return {
    baseUrl: e.LLM_BASE_URL,
    model: e.LLM_MODEL,
    apiKey: e.LLM_API_KEY,
    judgeModel: e.JUDGE_MODEL ?? e.LLM_MODEL,
    backend: e.TRIAGE_BACKEND,
    githubToken: e.GITHUB_TOKEN,
    githubRepo: e.GITHUB_REPO,
  };
}

/** The parts of the config that are safe to print or log (no keys or tokens). */
export function describeConfig(config: Config) {
  return {
    baseUrlHost: new URL(config.baseUrl).host,
    model: config.model,
    judgeModel: config.judgeModel,
    backend: config.backend,
  };
}

/** Call once before running any agent. Returns the client for direct (non-agent) calls. */
export function setupLLM(config: Config): OpenAI {
  const client = new OpenAI({
    baseURL: config.baseUrl,
    apiKey: config.apiKey,
    fetch: createRetryingFetch(),
    maxRetries: 0, // retries happen in createRetryingFetch; don't stack two layers
    timeout: LLM_TOTAL_TIMEOUT_MS,
  });
  setDefaultOpenAIClient(client);
  setOpenAIAPI('chat_completions'); // Ollama and Groq don't offer the full Responses API
  setTracingDisabled(true); // the default exporter would send traces to OpenAI
  return client;
}
