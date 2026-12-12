// One-off: create the seeded issues from fixtures/issues.json in GITHUB_REPO.
// Run it interactively (no -T), it asks for confirmation first:
//   docker compose run --rm app npx tsx --env-file-if-exists=.env scripts/seed-github.ts
//
// The issue numbers must match the fixtures (#1…#8), because the eval cases and the agent's
// evidence refer to them. So the repository must have no issues or pull requests yet.
// Labels from fixtures/repo-config.json are created first (an existing label is fine).
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import { createGithubClient, fetchIssues, GithubError } from '../src/backend/github.ts';
import { Issue } from '../src/backend/types.ts';

const ISSUES_FILE = new URL('../fixtures/issues.json', import.meta.url);
const REPO_CONFIG_FILE = new URL('../fixtures/repo-config.json', import.meta.url);

async function main(): Promise<number> {
  const token = process.env.GITHUB_TOKEN?.trim();
  const repo = process.env.GITHUB_REPO?.trim();
  if (!token || !repo) {
    console.error('Set GITHUB_TOKEN and GITHUB_REPO in .env first.');
    return 1;
  }
  const client = createGithubClient({ token, repo });

  const issues = z.array(Issue).parse(JSON.parse(await readFile(ISSUES_FILE, 'utf8')));
  const { labels } = z.object({ labels: z.array(z.string()) }).parse(JSON.parse(await readFile(REPO_CONFIG_FILE, 'utf8')));
  issues.sort((a, b) => a.number - b.number);
  if (issues.some((issue, index) => issue.number !== index + 1)) {
    throw new Error('fixtures/issues.json must be numbered 1, 2, 3, … without gaps.');
  }

  // Issues and pull requests share one numbering, so any of either shifts the numbers.
  const existing = z.array(z.unknown()).parse(await client.request('GET', '/issues?state=all&per_page=1'));
  if (existing.length > 0) {
    const current = await fetchIssues(client);
    const seeded =
      current.length === issues.length &&
      issues.every((issue, index) => current[index]?.number === issue.number && current[index]?.title === issue.title);
    if (seeded) {
      console.log(`${repo} already has the ${issues.length} seeded issues. Nothing to do.`);
      return 0;
    }
    console.error(
      `${repo} already has issues or pull requests, so the new numbers would not match fixtures/issues.json.\n` +
        'Use a fresh repository.',
    );
    return 1;
  }

  console.log(`This creates ${labels.length} labels (if missing) and ${issues.length} issues in https://github.com/${repo}:`);
  for (const issue of issues) console.log(`  #${issue.number} [${issue.state}] ${issue.title}`);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(`\nType the full repository name, owner/name (${repo}), to go ahead: `).finally(() => prompt.close());
  if (answer.trim() !== repo) {
    console.log(`Not confirmed: "${answer.trim()}" is not "${repo}". Nothing was created.`);
    return 1;
  }

  for (const name of labels) {
    try {
      await client.request('POST', '/labels', { name });
    } catch (error) {
      // 422: the label already exists.
      if (!(error instanceof GithubError && error.status === 422)) throw error;
    }
  }

  for (const issue of issues) {
    const created = z
      .object({ number: z.number() })
      .parse(await client.request('POST', '/issues', { title: issue.title, body: issue.body, labels: issue.labels }));
    if (created.number !== issue.number) {
      throw new Error(`GitHub gave issue "${issue.title}" number #${created.number}, expected #${issue.number}. Stopped.`);
    }
    if (issue.state === 'closed') await client.request('PATCH', `/issues/${created.number}`, { state: 'closed' });
    console.log(`  created #${created.number}${issue.state === 'closed' ? ' (closed)' : ''}`);
  }
  console.log(`Done: https://github.com/${repo}/issues`);
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
