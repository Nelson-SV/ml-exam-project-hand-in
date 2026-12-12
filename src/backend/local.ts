// The local backend: reads fixtures/demo-app/ and fixtures/issues.json, and nothing else.
// Search is plain keyword matching, so the same query always gives the same result.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  type CodeMatch,
  Issue,
  MAX_CODE_MATCHES,
  MAX_FILE_LINES,
  MAX_ISSUE_RESULTS,
  type TriageBackend,
  truncationNote,
} from './types.ts';

const FIXTURES = fileURLToPath(new URL('../../fixtures/', import.meta.url));

const SNIPPET_LENGTH = 200;

// Words too common to say anything about which issue is meant.
const STOP_WORDS = new Set(
  ('a an and are as at be been but by can do does for from has have if in into is it its me my no not of on or ' +
    'so that the their them then there these they this to up was we were when which with you your').split(' '),
);

/** Lowercased words without stop words; a trailing "s" is dropped so "notes" matches "note". */
function keywords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(
    words
      .filter((word) => word.length > 1 && !STOP_WORDS.has(word))
      .map((word) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word)),
  );
}

/** An empty file has no lines (not one empty line). */
const splitLines = (content: string) => (content === '' ? [] : content.replace(/\r?\n$/, '').split(/\r?\n/));

/** Where a backend gets its data. The search and formatting on top are the same for every backend. */
export interface BackendSource {
  /** All readable file paths, relative to the repository root, sorted. */
  listFiles(): Promise<string[]>;
  /** The content of a path that listFiles() returned. */
  readText(file: string): Promise<string>;
  loadIssues(): Promise<Issue[]>;
}

export function createLocalBackend({
  appDir = path.join(FIXTURES, 'demo-app'),
  issuesFile = path.join(FIXTURES, 'issues.json'),
} = {}): TriageBackend {
  // Only regular files: symlinks are skipped, so nothing can point outside appDir.
  // This assumes the fixtures don't change during a run (they are checked-in, read-only
  // data); a file swapped for a symlink between this check and the read is out of scope.
  // Dot files are skipped on purpose: they are tooling noise (.DS_Store, .git), not app code.
  async function listFiles(subDir = ''): Promise<string[]> {
    const files: string[] = [];
    for (const entry of await readdir(path.join(appDir, subDir), { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const relative = path.posix.join(subDir, entry.name);
      if (entry.isDirectory()) files.push(...(await listFiles(relative)));
      else if (entry.isFile()) files.push(relative);
    }
    return files.sort();
  }

  const readText = (file: string) => readFile(path.join(appDir, file), 'utf8');
  const loadIssues = async () => z.array(Issue).parse(JSON.parse(await readFile(issuesFile, 'utf8')));

  return createBackend({ listFiles: () => listFiles(), readText, loadIssues });
}

/**
 * The five tools' behaviour over any source: plain keyword search, so the same data and
 * query always give the same result. The GitHub backend uses this too.
 */
export function createBackend({ listFiles, readText, loadIssues }: BackendSource): TriageBackend {
  return {
    listFiles: () => listFiles(),

    async searchCode(query) {
      const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
      if (terms.length === 0) return { error: 'The query is empty. Search for a word or identifier.' };

      const matches: (CodeMatch & { hits: number })[] = [];
      for (const file of await listFiles()) {
        splitLines(await readText(file)).forEach((text, index) => {
          const lower = text.toLowerCase();
          const hits = terms.filter((term) => lower.includes(term)).length;
          if (hits > 0) matches.push({ path: file, line: index + 1, text: text.trim(), hits });
        });
      }
      // Lines with more of the words first; the sort is stable, so ties stay in file order.
      matches.sort((a, b) => b.hits - a.hits);
      return matches.slice(0, MAX_CODE_MATCHES).map(({ hits, ...match }) => match);
    },

    async readFile(requested) {
      if (path.isAbsolute(requested) || requested.split(/[/\\]/).includes('..')) {
        return { error: `Path not allowed: ${requested}. Use a relative path from list_files.` };
      }
      // Only a path that list_files would show can be read.
      const file = path.posix.normalize(requested);
      if (!(await listFiles()).includes(file)) return { error: `File not found: ${requested}. Use list_files.` };

      const lines = splitLines(await readText(file));
      const shown = lines.slice(0, MAX_FILE_LINES).map((text, index) => `${index + 1} | ${text}`);
      if (lines.length > MAX_FILE_LINES) shown.push(truncationNote(lines.length));
      return shown.join('\n');
    },

    async searchIssues(query) {
      const wanted = [...keywords(query)];
      if (wanted.length === 0) return { error: 'The query has no searchable words. Describe the problem.' };

      return (await loadIssues())
        .map((issue) => {
          const found = keywords(`${issue.title} ${issue.body}`);
          return { issue, score: wanted.filter((word) => found.has(word)).length };
        })
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || a.issue.number - b.issue.number)
        .slice(0, MAX_ISSUE_RESULTS)
        .map(({ issue: { number, title, state, body } }) => ({
          number,
          title,
          state,
          snippet: body.length > SNIPPET_LENGTH ? `${body.slice(0, SNIPPET_LENGTH)}…` : body,
        }));
    },

    async getIssue(number) {
      const issue = (await loadIssues()).find((candidate) => candidate.number === number);
      return issue ?? { error: `Issue #${number} not found. Use search_issues.` };
    },
  };
}
