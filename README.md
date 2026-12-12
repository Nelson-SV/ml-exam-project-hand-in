# GitHub Bug Triage Agent

ML mini project (LLMs & AI Agents track), written in TypeScript with the OpenAI Agents SDK, Zod and Groq.

**Hand-in documents**

| Document | Link |
|---|---|
| Agent Design (tools and the instructions given to the LLM) | [docs/hand-in.md](docs/hand-in.md) |
| Use cases: each input and the agent's final output | [docs/use-cases.md](docs/use-cases.md) |
| Final evaluation run: metrics, per-case results, failures, judge reasoning | [eval/final-2026-12-10/report.md](eval/final-2026-12-10/report.md) |

## Architecture

```
bug report (text) ─► Triage agent (LLM, tool loop, read-only tools)
                         │  TriageResult (JSON)
                         ▼
                  Validator (deterministic code)
                   │ fail                  │ pass
                   ▼                       ▼
        1 repair attempt (errors     Human approval (CLI: approve / reject)
        sent back to the agent)        │ approve
                   │ still fails        ├─ new_bug → create issue (GitHub mode)
                   ▼                    │            or output/created-issues.json (local)
        rejected → reports/rejected/    └─ others  → archive
                                       │ reject → archive

Every step is logged: logs/<run-id>.jsonl + logs/<run-id>.md
```

- **The model proposes, code decides.** The agent can only read (`list_files`, `search_code`, `read_file`, `search_issues`, `get_issue`). Its final answer is the arguments of a `submit_result` tool call, checked against a strict Zod schema. Creating an issue or archiving is done by the controller, after validation and human approval.
- **Check the state, not the story.** The validator checks every quoted line, file path and issue number against the real data, and checks the tool-call log for the investigation each decision requires.
- **The report is untrusted input.** It is fenced off as data; instructions inside it are ignored, and labels and severities come from a fixed set.

The repository the agent investigates is a small demo notes app in [fixtures/demo-app/](fixtures/demo-app/) with four planted bugs and eight seeded issues ([fixtures/issues.json](fixtures/issues.json)). The answer key ([fixtures/answer-key.md](fixtures/answer-key.md)) is out of the tools' reach.

| Folder | What's in it |
|---|---|
| `src/` | Agent, tools, instructions, schemas, validator, triage loop, CLI, local and GitHub backends |
| `eval/` | The 10 test cases, graders, LLM judge, evaluation runner, report builder, human labels |
| `tests/` | Unit tests (no LLM calls) |
| `scripts/` | Smoke test, GitHub seeding script |
| `fixtures/` | The demo app, its issues, allowed labels/components/severities, answer key |

## Dependencies

- **Docker** with Docker Compose. All Node code runs in a container (`node:22-slim`, non-root, only the project folder mounted, all capabilities dropped); nothing needs to be installed on the host.
- **A model**, either of:
  - **Groq** (used for every reported number): a free API key from [console.groq.com](https://console.groq.com). Agent `openai/gpt-oss-120b`, judge `qwen/qwen3.8-27b`.
  - **Ollama** on the host, for development: a tool-calling model such as `qwen3:8b`, with the context length raised to 16k or more.
- npm packages (installed in the container from `package-lock.json`): `@openai/agents` 0.21, `openai`, `zod`, `tsx`, `typescript`. Install scripts are disabled (`.npmrc`: `ignore-scripts=true`).

## Setup

Clone this repository, then from its folder:

```sh
docker compose build                      # build the image (once)
docker compose run --rm app npm ci        # install dependencies into ./node_modules
cp .env.example .env                      # then edit .env (below)
```

Don't run `npm install` on the host: `node_modules/` holds Linux binaries for the container.

`.env` is git-ignored. The keys are read from it at run time and are never copied into the image or written to the logs. `.env.example` comes set up for Groq (put your key in `LLM_API_KEY`), with the Ollama lines commented out as the fallback when Groq's limits block you:

| Variable | Groq (the submission setup) | Ollama on the host (development) |
|---|---|---|
| `LLM_BASE_URL` | `https://api.groq.com/openai/v1` | `http://host.docker.internal:11434/v1` (not `localhost`: the code runs in the container) |
| `LLM_MODEL` | `openai/gpt-oss-120b` | e.g. `qwen3:8b` |
| `LLM_API_KEY` | your Groq key | any string, e.g. `ollama` |
| `JUDGE_MODEL` | `qwen/qwen3.8-27b` (evaluation judge; defaults to `LLM_MODEL`) | optional |
| `TRIAGE_BACKEND` | `local` (the fixtures, default) or `github`, with `GITHUB_TOKEN` and `GITHUB_REPO` (see [Creating issues in GitHub](#creating-issues-in-github)) | same |

## How to run

| What | Command |
|---|---|
| Unit tests (no LLM calls) | `docker compose run --rm -T app npm test` |
| Smoke test: the configured model can call a tool and return typed output | `docker compose run --rm -T app npm run smoke` |
| All 10 evaluation cases, one run each | `docker compose run --rm -T app npm run eval -- --k 1 --pause-ms 20000` |
| One evaluation case, one run (here C02) | `docker compose run --rm -T app npm run eval -- --cases C02 --k 1` |
| Triage one report, with human approval | `docker compose run --rm app npm run triage -- output/report.json` (see below) |

The `eval` commands run the agent on the cases in [eval/cases.json](eval/cases.json) (C01–C10), grade every run with the four code graders, and, when the result is a validated `new_bug`, have the LLM judge grade its issue draft.

### Triage one report

A report is a JSON file `{"id": "...", "title": "...", "body": "..."}`. With `TRIAGE_BACKEND=local` the agent investigates the demo app in `fixtures/`:

```sh
mkdir -p output
cat > output/report.json <<'EOF'
{"id": "R1", "title": "Search blows up with an empty box",
 "body": "If I hit Search without typing anything I just get \"Search failed\"."}
EOF
docker compose run --rm app npm run triage -- output/report.json
```

The CLI prints the result and asks `[a]pprove / [r]eject`. In local mode an approved `new_bug` is recorded in `output/created-issues.json` (in GitHub mode it becomes a real issue, see below). Other decisions, and rejected results, are archived to `output/archive/`.

On Groq's free tier you will probably see lines like `LLM request got HTTP 429; retry 1/3 in 9000 ms` before the result. That's expected: one triage uses about 14k tokens, more than the free tier's 8k tokens per minute, so the app waits and retries each request automatically (up to 3 times). A triage can take a minute or two.

### Where results go

| Path | What |
|---|---|
| `eval/results/<timestamp>/report.md` | Metrics, per-case table, every failure with the grader that failed, judge reasoning |
| `eval/results/<timestamp>/use-cases.md` | Each case's input and the agent's final output |
| `logs/<run-id>.md` | Readable trace of one run: every tool call, the model's answer, validation, repair |

These folders are git-ignored. The results of the final run used in the hand-in are committed in [eval/final-2026-12-10/](eval/final-2026-12-10/).

> **Note on Groq's free tier:** it allows about 200k tokens per day per model, and one run takes about 14k, so all 10 cases use most of a day's quota and take 10 minutes or more. Short per-minute limits are waited out automatically; a daily-quota error stops the run. If that happens, try again later, or switch `.env` to the Ollama lines.

## Creating issues in GitHub

The evaluation always uses the local fixtures. In GitHub mode the same agent investigates a real GitHub repository instead, and a `new_bug` a human approves becomes a real GitHub issue. An example: [Nelson-SV/ml-exam-project-demo#9](https://github.com/Nelson-SV/ml-exam-project-demo/issues/9), created by an approved triage of case C01. The record and full trace of that run: [examples/github-issue-9/](examples/github-issue-9/).

1. Create an empty public GitHub repository and push the demo app (only `fixtures/demo-app/`) as its root. Open no issues in it yet: the issue numbers have to match `fixtures/issues.json`.
   ```sh
   cp -R fixtures/demo-app /tmp/demo-notes && cd /tmp/demo-notes
   git init -b main && git add . && git commit -m "Demo notes app"
   git remote add origin https://github.com/<you>/<repo>.git && git push -u origin main
   ```
2. Create a fine-grained token for that repository only, with the permission **Issues: Read and write**, and add it to `.env`:
   ```sh
   TRIAGE_BACKEND=github
   GITHUB_TOKEN=github_pat_...
   GITHUB_REPO=<you>/<repo>
   ```
3. Seed the labels and issues #1–#8 (it asks you to type the repository name to confirm):
   ```sh
   docker compose run --rm app npx tsx scripts/seed-github.ts
   ```
4. Triage a report exactly as in [Triage one report](#triage-one-report). Approving a `new_bug` now creates the issue in your repository and prints its URL.

Set `TRIAGE_BACKEND=local` again before running the evaluation.
