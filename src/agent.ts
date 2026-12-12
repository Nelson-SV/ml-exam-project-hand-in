// The triage agent: five read-only tools plus submit_result, which carries the final
// answer. No outputType: Groq can't combine structured outputs with tools.
import { Agent, type Model, tool } from '@openai/agents';
import type { TriageBackend } from './backend/types.ts';
import { buildInstructions } from './instructions.ts';
import { type RepoConfig, TriageOutput } from './schemas.ts';
import { createTools, type TriageContext } from './tools.ts';

export const MAX_TURNS = 12;
export const SUBMIT_TOOL = 'submit_result';

// The schema the model sees is a compact outline, not the full Zod union: the full one is
// about 1,450 tokens, sent again with every request, and Groq's free tier caps one request
// at 8,000 tokens. The instructions list each decision's
// fields, and parseSubmission still checks the arguments against the strict Zod schema.
// Raw JSON Schema + strict: false means the SDK passes the arguments through untouched,
// so the validator can check them and say what is wrong.
const DECISIONS = TriageOutput.shape.result.options.map((option) => option.shape.decision.value);
const SUBMIT_PARAMETERS = {
  type: 'object' as const,
  properties: {
    result: {
      type: 'object',
      description: 'The triage result: the common fields below plus the fields of the chosen decision, as listed in your instructions.',
      properties: {
        decision: { type: 'string', enum: DECISIONS },
        summary: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        severity: { type: 'string' },
        component: { type: 'string' },
        evidence: { type: 'array', items: { type: 'object' } },
        reply_to_reporter: { type: 'string' },
      },
      required: ['decision', 'summary', 'labels', 'severity', 'component', 'evidence', 'reply_to_reporter'],
    },
  },
  required: ['result'],
  additionalProperties: true as const, // the SDK's type for strict: false; Zod (strict) rejects extra keys
};

const submitResult = tool({
  name: SUBMIT_TOOL,
  description: 'Submit the final triage result. Call this exactly once, as your last step.',
  parameters: SUBMIT_PARAMETERS,
  strict: false,
  execute: async () => 'received',
});

export function createTriageAgent(model: Model, backend: TriageBackend, repoConfig: RepoConfig) {
  return new Agent<TriageContext>({
    name: 'Bug triage',
    instructions: buildInstructions(repoConfig),
    model,
    tools: [...createTools(backend), submitResult],
    toolUseBehavior: { stopAtToolNames: [SUBMIT_TOOL] },
  });
}
