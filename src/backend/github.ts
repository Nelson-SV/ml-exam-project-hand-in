// The GitHub backend: the same five read-only tools, over a real repository.
//
// The repository's files and issues are downloaded once per run and searched in memory
// with the same code as the local backend. GitHub's code search has strict rate limits
// and indexing delays, and one snapshot means the agent and the validator see the same
// version. The repository root is the demo app (what fixtures/demo-app/ holds locally).
//
// Errors: 401/403/404 and anything else unexpected throw (an infrastructure problem stops
// the run). Rate limits and 5xx are retried with backoff.
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Config } from '../config.ts';
import { retryDelayMs } from '../llm.ts';
import { createBackend } from './local.ts';
import { Issue, type TriageBackend } from './types.ts';

const API = 'https://api.github.com';
const TIMEOUT_MS = 30_000;
const MAX_RETRIES = 3;
const MAX_DELAY_MS = 60_000; // a longer wait (e.g. the hourly limit) fails instead of hanging
const RATE_LIMIT_DELAY_MS = 60_000; // GitHub's advice when a limit comes without a reset time
const MAX_FILES = 200;
const MAX_FILE_BYTES = 512 * 1024;
const PAGE_SIZE = 100;

export interface GithubOptions {
  token: string;
  /** "owner/name" */
  repo: string;
  fetchImpl?: typeof fetch;
  /** First backoff step for 5xx; tests set it low. */
  baseDelayMs?: number;
}

/** Thrown when a request still fails after any retries. */
export class GithubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'GithubError';
  }
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** A rate limit is a 429, or a 403 that says so (GitHub uses both). */
function isRateLimited(response: Response): boolean {
  if (response.status === 429) return true;
  return (
    response.status === 403 &&
    (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'))
  );
}

function rateLimitDelayMs(response: Response, now = Date.now()): number {
  if (response.headers.has('retry-after')) return retryDelayMs(response, 1, RATE_LIMIT_DELAY_MS, now);
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  if (response.headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset) && reset > 0) {
    return Math.max(0, reset * 1000 - now) + 1000;
  }
  return RATE_LIMIT_DELAY_MS;
}

/** GitHub's own error message, without control characters (it is printed to the terminal). */
async function githubMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body.message === 'string') return body.message.replace(/\p{Cc}/gu, ' ').slice(0, 300);
  } catch {
    // not JSON
  }
  return response.statusText || 'no message';
}

/** A small REST client for one repository. Only this module talks to GitHub. */
export function createGithubClient({ token, repo, fetchImpl = fetch, baseDelayMs = 1_000 }: GithubOptions) {
  if (!REPO_PATTERN.test(repo)) throw new Error(`GITHUB_REPO must look like "owner/name".`);

  async function request(method: 'GET' | 'POST' | 'PATCH', pathname: string, body?: unknown): Promise<unknown> {
    const url = `${API}/repos/${repo}${pathname}`;
    for (let attempt = 1; ; attempt++) {
      const response = await fetchImpl(url, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': '2022-11-28',
          'user-agent': 'bug-triage-agent',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) return response.json();

      const limited = isRateLimited(response);
      if ((limited || response.status >= 500) && attempt <= MAX_RETRIES) {
        const delayMs = limited ? rateLimitDelayMs(response) : retryDelayMs(response, attempt, baseDelayMs);
        if (delayMs <= MAX_DELAY_MS) {
          await response.body?.cancel();
          console.warn(`GitHub answered HTTP ${response.status}; retry ${attempt}/${MAX_RETRIES} in ${Math.round(delayMs / 1000)} s`);
          await sleep(delayMs);
          continue;
        }
      }
      throw new GithubError(describeFailure(response.status, limited, method, pathname, await githubMessage(response)), response.status);
    }
  }

  function describeFailure(status: number, limited: boolean, method: string, pathname: string, message: string): string {
    const where = `${method} /repos/${repo}${pathname}`;
    if (limited) return `GitHub rate limit reached (${where}): ${message}. Wait a while and run again.`;
    switch (status) {
      case 401:
        return `GitHub rejected the token (401, ${where}). Check GITHUB_TOKEN in .env.`;
      case 403:
        return `GitHub refused access (403, ${where}): ${message}. The token needs Issues read/write on ${repo}.`;
      case 404:
        return `GitHub returned 404 for ${where}. Check GITHUB_REPO (owner/name) and that the token can see the repository.`;
      default:
        return `GitHub API error ${status} (${where}): ${message}`;
    }
  }

  return { repo, request };
}

export type GithubClient = ReturnType<typeof createGithubClient>;

// Only the fields we use. GitHub sends many more, so these are not strict.
const TreeResponse = z.object({
  truncated: z.boolean(),
  tree: z.array(z.object({ path: z.string(), mode: z.string(), type: z.string(), sha: z.string(), size: z.number().optional() })),
});
const BlobResponse = z.object({ content: z.string(), encoding: z.string() });
const RepoResponse = z.object({ default_branch: z.string() });
const IssueResponse = z.object({
  number: z.number().int(),
  title: z.string(),
  body: z.string().nullable().optional(),
  state: z.enum(['open', 'closed']),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
  pull_request: z.unknown().optional(),
});
const CreatedIssue = z.object({ number: z.number().int(), html_url: z.string() });

/** All issues (open and closed) in the shape the tools use. Pull requests are left out. */
export async function fetchIssues(client: GithubClient): Promise<Issue[]> {
  const issues: Issue[] = [];
  for (let page = 1; ; page++) {
    const items = z
      .array(IssueResponse)
      .parse(await client.request('GET', `/issues?state=all&per_page=${PAGE_SIZE}&page=${page}&direction=asc`));
    for (const item of items) {
      if (item.pull_request !== undefined) continue;
      issues.push(
        Issue.parse({
          number: item.number,
          title: item.title,
          body: item.body ?? '',
          state: item.state,
          labels: item.labels.map((label) => (typeof label === 'string' ? label : label.name)),
        }),
      );
    }
    if (items.length < PAGE_SIZE) return issues.sort((a, b) => a.number - b.number);
  }
}

/** Every regular file of the default branch, as one snapshot. */
async function fetchFiles(client: GithubClient): Promise<Map<string, string>> {
  const { default_branch } = RepoResponse.parse(await client.request('GET', ''));
  const { truncated, tree } = TreeResponse.parse(
    await client.request('GET', `/git/trees/${encodeURIComponent(default_branch)}?recursive=1`),
  );
  if (truncated) throw new Error(`The repository ${client.repo} is too big to load (GitHub truncated the tree).`);

  // Like the local backend: regular files only (no symlinks, no submodules), no dot files.
  const blobs = tree.filter(
    (entry) =>
      entry.type === 'blob' &&
      (entry.mode === '100644' || entry.mode === '100755') &&
      !entry.path.split('/').some((part) => part.startsWith('.')) &&
      (entry.size ?? 0) <= MAX_FILE_BYTES,
  );
  if (blobs.length > MAX_FILES) {
    throw new Error(`The repository ${client.repo} has ${blobs.length} files; the GitHub backend loads at most ${MAX_FILES}.`);
  }

  const files = new Map<string, string>();
  // One at a time: a burst of parallel requests can trip GitHub's secondary rate limit.
  for (const entry of blobs.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const blob = BlobResponse.parse(await client.request('GET', `/git/blobs/${entry.sha}`));
    if (blob.encoding !== 'base64') throw new Error(`Unexpected blob encoding "${blob.encoding}" for ${entry.path}.`);
    files.set(entry.path, Buffer.from(blob.content, 'base64').toString('utf8'));
  }
  return files;
}

export function createGithubBackend(config: Config, fetchImpl?: typeof fetch): TriageBackend {
  const client = createGithubClient({ token: requireToken(config), repo: requireRepo(config), fetchImpl });
  // Loaded on first use and kept for the run. A failed load is not cached, so it throws again.
  let files: Promise<Map<string, string>> | undefined;
  let issues: Promise<Issue[]> | undefined;
  const loadFiles = () => (files ??= fetchFiles(client).catch((error) => ((files = undefined), Promise.reject(error))));
  const loadIssues = () => (issues ??= fetchIssues(client).catch((error) => ((issues = undefined), Promise.reject(error))));

  return createBackend({
    listFiles: async () => [...(await loadFiles()).keys()],
    readText: async (file) => (await loadFiles()).get(file) ?? '',
    loadIssues,
  });
}

/**
 * Creates a real issue. Only the CLI calls this, after a human approved a new_bug.
 * The labels are the result's, which the validator already checked against repo-config.json.
 */
export async function createGithubIssue(
  config: Config,
  issue: { title: string; body: string; labels: string[] },
  fetchImpl?: typeof fetch,
): Promise<{ number: number; url: string }> {
  const client = createGithubClient({ token: requireToken(config), repo: requireRepo(config), fetchImpl });
  const created = CreatedIssue.parse(await client.request('POST', '/issues', issue));
  return { number: created.number, url: created.html_url };
}

function requireToken(config: Config): string {
  if (!config.githubToken) throw new Error('GITHUB_TOKEN is required when TRIAGE_BACKEND=github.');
  return config.githubToken;
}

function requireRepo(config: Config): string {
  if (!config.githubRepo) throw new Error('GITHUB_REPO is required when TRIAGE_BACKEND=github.');
  return config.githubRepo;
}
