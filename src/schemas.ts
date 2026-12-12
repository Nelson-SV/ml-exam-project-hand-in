// Shared data contracts. Every object is strict: unknown keys are rejected.
//
// Labels, components and severities are plain strings here on purpose. The allowed values
// come from repo-config.json, so checking them is the validator's job.
import { z } from 'zod';

export const BugReport = z
  .object({
    id: z.string(),
    title: z.string(),
    body: z.string(),
  })
  .strict();

export const RepoConfig = z
  .object({
    labels: z.array(z.string()),
    components: z.array(z.string()),
    severities: z.array(z.string()),
  })
  .strict();

export const Evidence = z.discriminatedUnion('source', [
  z.object({ source: z.literal('file'), path: z.string(), quote: z.string().min(1) }).strict(),
  z.object({ source: z.literal('issue'), number: z.number().int(), quote: z.string().min(1) }).strict(),
]);

const commonFields = {
  summary: z.string(),
  labels: z.array(z.string()),
  severity: z.string(),
  component: z.string(),
  evidence: z.array(Evidence),
  reply_to_reporter: z.string(),
};

const NewBug = z
  .object({
    decision: z.literal('new_bug'),
    ...commonFields,
    likely_files: z.array(z.object({ path: z.string(), reason: z.string() }).strict()).min(1),
    suggested_fix: z.object({ path: z.string(), description: z.string() }).strict().optional(),
    issue_draft: z.object({ title: z.string(), body: z.string() }).strict(),
  })
  .strict();

const Duplicate = z
  .object({
    decision: z.literal('duplicate'),
    ...commonFields,
    duplicate_of: z.array(z.number().int()).min(1),
  })
  .strict();

const NeedsInfo = z
  .object({
    decision: z.literal('needs_info'),
    ...commonFields,
    reason: z.enum(['missing_from_report', 'not_verifiable_with_tools']),
    questions: z.array(z.string()).min(1),
  })
  .strict();

const NotABug = z
  .object({
    decision: z.literal('not_a_bug'),
    ...commonFields,
    category: z.enum(['feature_request', 'works_as_designed', 'user_error', 'question']),
    explanation: z.string(),
  })
  .strict();

const OutOfScope = z
  .object({
    decision: z.literal('out_of_scope'),
    ...commonFields,
    reason: z.string(),
  })
  .strict();

export const TriageResult = z.discriminatedUnion('decision', [NewBug, Duplicate, NeedsInfo, NotABug, OutOfScope]);

// Structured output needs an object at the root, so a union can't be the agent's
// outputType directly. The agent returns { result: TriageResult }.
export const TriageOutput = z.object({ result: TriageResult }).strict();

export type BugReport = z.infer<typeof BugReport>;
export type RepoConfig = z.infer<typeof RepoConfig>;
export type Evidence = z.infer<typeof Evidence>;
export type TriageResult = z.infer<typeof TriageResult>;
export type TriageOutput = z.infer<typeof TriageOutput>;
export type Decision = TriageResult['decision'];
