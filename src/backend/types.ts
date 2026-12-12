// What the agent's tools can see. Both backends (local fixtures, GitHub)
// implement this. Everything is read-only.
import { z } from 'zod';

export const Issue = z
  .object({
    number: z.number().int(),
    title: z.string(),
    body: z.string(),
    state: z.enum(['open', 'closed']),
    labels: z.array(z.string()),
  })
  .strict();

export type Issue = z.infer<typeof Issue>;

export interface CodeMatch {
  path: string;
  line: number; // 1-based
  text: string;
}

export interface IssueSummary {
  number: number;
  title: string;
  state: Issue['state'];
  snippet: string;
}

/** Result limits. Every backend must keep to them; the tool descriptions quote them. */
export const MAX_CODE_MATCHES = 20;
export const MAX_ISSUE_RESULTS = 5;
export const MAX_FILE_LINES = 300;

/** The last line of a readFile() result that was cut at MAX_FILE_LINES. */
export const truncationNote = (totalLines: number) =>
  `[truncated: showing the first ${MAX_FILE_LINES} of ${totalLines} lines]`;
export const isTruncationNote = (line: string | undefined) => line?.startsWith('[truncated: ') ?? false;

/**
 * A mistake the model can fix itself (wrong path, unknown issue number): it is returned
 * as the tool result. Infrastructure problems are thrown instead and stop the run.
 */
export interface ToolError {
  error: string;
}

export const isToolError = (value: unknown): value is ToolError =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as { error?: unknown }).error === 'string';

export interface TriageBackend {
  /** All file paths in the repository, relative to its root. */
  listFiles(): Promise<string[]>;
  searchCode(query: string): Promise<CodeMatch[] | ToolError>;
  /** The file's content with line numbers. */
  readFile(path: string): Promise<string | ToolError>;
  searchIssues(query: string): Promise<IssueSummary[] | ToolError>;
  getIssue(number: number): Promise<Issue | ToolError>;
}
