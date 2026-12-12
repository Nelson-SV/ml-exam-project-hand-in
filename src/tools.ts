// The agent's five read-only tools. Every call is recorded twice: in the run
// context (the validator checks it) and in the trace log.
import { ModelBehaviorError, type RunContext, tool } from '@openai/agents';
import { z } from 'zod';
import {
  isToolError,
  isTruncationNote,
  MAX_CODE_MATCHES,
  MAX_FILE_LINES,
  MAX_ISSUE_RESULTS,
  type ToolError,
  type TriageBackend,
} from './backend/types.ts';
import type { RunLogger, ToolCallRecord } from './logger.ts';

export type { ToolCallRecord };

/** Pass one of these as `context` to run(). */
export interface TriageContext {
  logger: RunLogger;
  toolCalls: ToolCallRecord[]; // includes failed calls; those have `error` set
}

function record(runContext: RunContext<TriageContext> | undefined, call: ToolCallRecord): void {
  const context = runContext?.context;
  if (!context?.logger) throw new Error('The triage tools need a TriageContext passed to run().');
  context.toolCalls.push(call);
  context.logger.log({ type: 'tool_call', ...call });
}

interface TracedToolSpec<P extends z.ZodObject, R> {
  name: string;
  description: string;
  parameters: P;
  run: (args: z.infer<P>) => Promise<R | ToolError>;
  /** One line for the trace, e.g. "3 matches: …". */
  summarise: (result: R) => string;
}

/** A tool() whose every call, failed or not, is recorded in the run context and the trace. */
function tracedTool<P extends z.ZodObject, R>({ name, description, parameters, run, summarise }: TracedToolSpec<P, R>) {
  // tool<P> would leave the SDK's conditional types unresolved; `run` keeps the precise args type.
  const created = tool<z.ZodObject, TriageContext>({
    name,
    description,
    parameters,
    async execute(args, runContext) {
      const started = performance.now();
      const ms = () => Math.round(performance.now() - started);
      let result: R | ToolError;
      try {
        result = await run(args as z.infer<P>);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        record(runContext, { name, args, summary: 'tool crashed', ms: ms(), error: message });
        throw error;
      }
      if (isToolError(result)) {
        record(runContext, { name, args, summary: result.error, ms: ms(), error: result.error });
      } else {
        record(runContext, { name, args, summary: summarise(result), ms: ms() });
      }
      return result;
    },
    // By default the SDK turns every thrown error into a message to the model. We only want
    // that for bad arguments; anything else is an infrastructure error and must stop the run.
    // Bad arguments arrive as a ModelBehaviorError. The SDK redacts what the model sent, so
    // the record has no args, and ms is 0 because the tool never ran. Arguments that aren't
    // JSON at all never reach us: the SDK answers the model itself.
    errorFunction(runContext, error) {
      if (!(error instanceof ModelBehaviorError)) throw error;
      const message = `Invalid arguments for ${name}. Check the parameter names and types.`;
      record(runContext, { name, args: '<invalid>', summary: message, ms: 0, error: message });
      return JSON.stringify({ error: message });
    },
  });
  // Groq rejects a strict tool schema with no properties but a "required" list ("'required'
  // present but 'properties' is missing"), which is what the SDK makes of z.object({}).
  const schema = created.parameters as { properties?: object; required?: string[] };
  if (Object.keys(schema.properties ?? {}).length === 0) delete schema.required;
  return created;
}

const list = (items: string[], total = items.length) =>
  items.join(', ') + (total > items.length ? ', …' : '');

export function createTools(backend: TriageBackend) {
  return [
    tracedTool({
      name: 'list_files',
      description: 'List all file paths in the repository.',
      parameters: z.object({}),
      run: () => backend.listFiles(),
      summarise: (files) => `${files.length} files`,
    }),

    tracedTool({
      name: 'search_code',
      description: `Case-insensitive keyword search in the code. Returns up to ${MAX_CODE_MATCHES} matching lines as { path, line, text }; lines containing more of the words come first.`,
      parameters: z.object({ query: z.string() }),
      run: ({ query }) => backend.searchCode(query),
      summarise: (matches) => {
        if (matches.length === 0) return 'no matches';
        const places = matches.slice(0, 5).map((match) => `${match.path}:${match.line}`);
        return `${matches.length} matches: ${list(places, matches.length)}`;
      },
    }),

    tracedTool({
      name: 'read_file',
      description: `Read one file (path as returned by list_files), at most ${MAX_FILE_LINES} lines. Each line starts with "<number> | ", which is not part of the file: leave it out of quotes.`,
      parameters: z.object({ path: z.string() }),
      run: ({ path }) => backend.readFile(path),
      summarise: (content) => {
        const lines = content.split('\n');
        return isTruncationNote(lines.at(-1)) ? `${lines.length - 1} lines (truncated)` : `${lines.length} lines`;
      },
    }),

    tracedTool({
      name: 'search_issues',
      description: `Search existing issues (open and closed) by keywords. Returns up to ${MAX_ISSUE_RESULTS} as { number, title, state, snippet }, best match first. Use get_issue for the full text.`,
      parameters: z.object({ query: z.string() }),
      run: ({ query }) => backend.searchIssues(query),
      summarise: (issues) =>
        issues.length === 0
          ? 'no matching issues'
          : `${issues.length} issues: ${list(issues.map((issue) => `#${issue.number}`))}`,
    }),

    tracedTool({
      name: 'get_issue',
      description: 'Get one issue in full: { number, title, body, state, labels }.',
      parameters: z.object({ number: z.number().int() }),
      run: ({ number }) => backend.getIssue(number),
      summarise: (issue) => `#${issue.number} (${issue.state}) "${issue.title}"`,
    }),
  ];
}
