// Smoke test: proves the configured model can call a tool AND return typed output
// through our setup. Run with: npm run smoke
//
// The typed output arrives as the arguments of a final submit_result tool call, not via
// the SDK's outputType: Groq can't combine structured outputs with tools, and Ollama then
// skips the tools.
import { Agent, run, tool } from '@openai/agents';
import { z } from 'zod';
import { describeConfig, loadConfig, setupLLM } from '../src/config.ts';

const config = loadConfig();
setupLLM(config);
console.log('Config:', describeConfig(config));

const add = tool({
  name: 'add',
  description: 'Add two numbers and return the sum.',
  parameters: z.object({ a: z.number(), b: z.number() }),
  async execute({ a, b }) {
    return a + b;
  },
});

const Answer = z.object({ sum: z.number(), explanation: z.string() }).strict();

// Raw JSON Schema + strict: false means the SDK passes the arguments through untouched,
// so we validate them with Zod ourselves. The round trip drops Zod's hidden metadata,
// which would otherwise make the SDK treat this as a Zod schema.
const submitResult = tool({
  name: 'submit_result',
  description: 'Submit the final answer. Call this exactly once, as your last step.',
  parameters: JSON.parse(JSON.stringify(z.toJSONSchema(Answer))),
  strict: false,
  execute: async () => 'received',
});

const agent = new Agent({
  name: 'Smoke test',
  instructions:
    'Use the add tool for every addition; never add numbers yourself. Then call submit_result with the sum and a one-sentence explanation.',
  model: config.model,
  tools: [add, submitResult],
  toolUseBehavior: { stopAtToolNames: ['submit_result'] },
});

const A = 48213;
const B = 90977;
const started = Date.now();
const result = await run(agent, `What is ${A} plus ${B}?`, { maxTurns: 4 });

// newItems is in chronological order: a model response's tool calls come first, then the
// outputs of the tools it ran. So if add's output comes before the submit_result call, that
// output was in the input of the later model request that produced submit_result. If both
// calls came in the same response, submit_result comes first and the check fails.
const calls = new Map<string, { name: string; arguments: string; index: number }>();
const outputs = new Map<string, { output: unknown; index: number }>();
result.newItems.forEach((item, index) => {
  if (item.type === 'tool_call_item' && item.rawItem.type === 'function_call') {
    const { callId, name, arguments: args } = item.rawItem;
    console.log(`Tool call:   ${name}(${args}) [${callId}]`);
    calls.set(callId, { name, arguments: args, index });
  }
  if (item.type === 'tool_call_output_item' && item.rawItem.type === 'function_call_result') {
    console.log(`Tool output: ${JSON.stringify(item.output)} [${item.rawItem.callId}]`);
    outputs.set(item.rawItem.callId, { output: item.output, index });
  }
});
console.log(`Took ${((Date.now() - started) / 1000).toFixed(1)} s`);

const submits = [...calls.values()].filter((call) => call.name === 'submit_result');
if (submits.length === 0) fail(`the model never called submit_result. It said: ${result.finalOutput}`);
if (submits.length > 1) fail(`the model called submit_result ${submits.length} times.`);
const submit = submits[0];

// An add(A, B) call whose own output (matched by call ID) is the right sum and reached
// the model before it called submit_result.
const addUsed = [...calls.entries()].some(([callId, call]) => {
  if (call.name !== 'add') return false;
  const args = parseJson(call.arguments) as { a?: unknown; b?: unknown } | undefined;
  if (args?.a !== A || args?.b !== B) return false;
  const out = outputs.get(callId);
  return out !== undefined && Number(out.output) === A + B && out.index < submit.index;
});
if (!addUsed) {
  fail(`no add(${A}, ${B}) call returned ${A + B} to the model before submit_result.`);
}

const answer = Answer.parse(parseJson(submit.arguments));
console.log('Typed output:', answer);
if (answer.sum !== A + B) fail('wrong sum.');
console.log('SMOKE OK');

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function fail(reason: string): never {
  console.error(`SMOKE FAILED: ${reason}`);
  process.exit(1);
}
