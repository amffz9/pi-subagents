# Pi Subagents

A [Pi](https://github.com/earendil-works/pi) extension that delegates work to specialized agents running in isolated Pi processes. Jobs run in the background by default, so the main agent can continue working while scouts and reviewers run concurrently.

## Features

- Single-agent, parallel, and sequential chain workflows
- Background jobs with completion messages and an optional synchronous mode
- Up to 8 tasks per parallel workflow, with 4 child processes running concurrently
- Live TUI status, job inspection, cancellation, and height-limited expanded result previews
- Concrete failure reasons for unknown agents, process exits, cancellations, and model errors
- Per-agent model, normalized thinking effort, tool, and system-prompt configuration
- User-level agents by default, with trusted-project opt-in support for project agents
- Cross-platform process-tree cancellation and per-agent token/cost usage reporting
- Stable, isolated child session identities for provider prompt-cache reuse

## Requirements

- Pi 0.84.x with extension package support
- Node.js 22.19 or newer when developing or installing with npm
- At least one agent definition in `~/.pi/agent/agents/` or `.pi/agents/`

## Install

### From GitHub

After the repository is published:

```bash
pi install git:github.com/amffz9/pi-subagents
```

Pin a release tag for reproducible installs:

```bash
pi install git:github.com/amffz9/pi-subagents@v0.1.0
```

Try it for one Pi invocation without adding it to settings:

```bash
pi -e git:github.com/amffz9/pi-subagents
```

### From a local checkout

```bash
git clone https://github.com/amffz9/pi-subagents.git
cd pi-subagents
npm install
pi install .
```

Use `pi install -l .` instead to add the package to the current project's `.pi/settings.json`.

### From npm (once published)

```bash
pi install npm:@amffz9/pi-subagents
```

Pi discovers `src/index.ts` through the `pi.extensions` manifest in `package.json`; no build step is required.

## Define agents

Create Markdown files in `~/.pi/agent/agents/`:

```markdown
---
name: scout
description: Quickly maps a codebase and returns concise findings
tools: read, grep, find, ls
model: anthropic/claude-haiku-4-5
effort: low
---

Inspect the requested area without editing files. Return relevant paths,
important symbols, risks, and a concise recommendation.
```

Supported frontmatter:

| Field | Required | Description |
| --- | --- | --- |
| `name` | Yes | Name passed to the `subagent` tool |
| `description` | Yes | Short purpose shown during discovery |
| `tools` | No | Comma-separated Pi tool names or a YAML string array; omitted means Pi's defaults |
| `model` | No | Pi model selector passed to the child process |
| `effort` | No | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |

The Markdown body is appended to the child agent's system prompt.

Project-controlled definitions can be placed in `.pi/agents/`. They are ignored by default and can only run when Pi considers the project trusted. A tool call must set `agentScope` to `project` or `both`; interactive sessions also ask for confirmation unless `confirmProjectAgents` is explicitly disabled.

## Usage

Ask Pi naturally, or have it call the `subagent` tool directly.

### Single background job

```json
{
  "agent": "scout",
  "task": "Map the authentication flow",
  "description": "Map authentication"
}
```

The default `background: true` returns a job ID immediately. Pi receives a completion message when the job finishes. Background execution requires a persistent TUI or RPC session; print and JSON sessions reject background calls with instructions to retry using `background: false`.

Each child uses Pi 0.84.x's supported `--no-session --session-id <stable-id>` mode. The deterministic, OpenAI-safe ID is based on its resolved cwd, parent session identity, agent name and prompt, explicit model (when configured), and tools—not its task. An agent without `model` lets the child CLI resolve its own default, so its ID deliberately uses a stable child-default marker rather than claiming the parent model. A temporary directory is used only for an appended system-prompt file and is removed after completion.

### Synchronous job

```json
{
  "agent": "reviewer",
  "task": "Review the current diff for regressions",
  "background": false
}
```

### Parallel jobs

```json
{
  "tasks": [
    {
      "agent": "scout",
      "task": "Find the API entry points",
      "description": "Map API"
    },
    {
      "agent": "reviewer",
      "task": "Inspect tests for missing edge cases",
      "description": "Review tests"
    }
  ]
}
```

Parallel workers finish independently. The aggregate result includes a bounded excerpt from every worker instead of allowing an early large response to hide later responses. While siblings are still running, the main thread can call `subagent_result` with the returned `jobId` and a one-based `worker` number to retrieve any completed response. Large responses support UTF-8 byte pagination through `offset` and `limit`.

```json
{
  "jobId": "sa-example-1",
  "worker": 2,
  "offset": 0,
  "limit": 32768
}
```

Omit `worker` to list response availability. Job responses are retained only for the current Pi runtime and may expire as older completed jobs are pruned.

### Sequential chain

Use `{previous}` to insert the preceding agent's output:

```json
{
  "chain": [
    {
      "agent": "scout",
      "task": "Map the session implementation"
    },
    {
      "agent": "reviewer",
      "task": "Review these findings and prioritize risks:\n\n{previous}"
    }
  ],
  "background": false
}
```

Each task may set `cwd`. Single mode can set `cwd` at the top level.

## Commands

| Command | Purpose |
| --- | --- |
| `/subagents` | Show active/recent jobs and background usage |
| `/subagent-usage` | Show extension-tracked background token and cost totals |
| `/subagent-cancel <job-id>` | Cancel an active job and its child process tree |

Click or use Pi's tool-expansion keybinding on a completed result to inspect a height-limited preview that fairly preserves the end of each final response, together with its failure reason, actual model, effective/configured thinking effort, and token/cost usage. Internal tool traces are retained as structured details but are not sent back to the main model.

### Background usage totals

Pi 0.84.2 counts `usage` returned by a tool execution in the parent session. Synchronous subagent calls use that supported path. A background call returns before child usage exists, and its later completion is delivered through `pi.sendMessage()`, whose supported API has no `usage` field.

The extension therefore keeps a separate, session-scoped background ledger. Each background worker is accounted exactly once, including completed workers from failed or cancelled multi-worker jobs. Totals include input, output, cache reads/writes, tokens, and cost; they appear in `/subagents`, `/subagent-usage`, and the status line. Ledger snapshots are persisted as TUI-only custom session entries and restored after reload/resume. They are deliberately not added to Pi's official totals, so synchronous usage is not double-counted.

## Security and concurrency

Extensions and delegated agents run with your user permissions. Review agent prompts before use, especially repository-controlled `.pi/agents/*.md` files.

Background agents that can edit files may race with the main agent or with each other. Prefer read-only tools for unattended scouts and reviewers. Use `background: false` or a sequential chain when a worker must modify the same files as another process.

## Development

```bash
npm install
npm run check
```

Development dependencies are pinned to Pi 0.84.2. Pi's host-provided core packages remain wildcard optional peers, as required for Pi packages. Runtime extension code lives in `src/`, tests in `test/`, and design documents in `docs/`. `npm run check` runs strict TypeScript checking and the Node test suite. Test the extension from the checkout with:

```bash
pi -e ./src/index.ts
```

The package intentionally ships TypeScript source because Pi loads extensions with Jiti.

See [docs/roadmap.md](docs/roadmap.md) for proposed async-only interactive delegation, completion batching, context forks, richer workflows, and persistent agent teams. In particular, it documents the current risk of an early main-agent answer followed by duplicate answers when background completions each trigger a turn.

### Replace a stale global extension copy

This checkout does **not** modify the active legacy copy at `~/.pi/agent/extensions/subagent`. After reviewing and testing this checkout, stop Pi, back up the legacy copy, and install the checkout through Pi's package manager:

```bash
set -eu
cd "$(git rev-parse --show-toplevel)"
active="$HOME/.pi/agent/extensions/subagent"
backup="$HOME/.pi/agent/extensions/subagent.backup-$(date +%Y%m%d%H%M%S)"
mv "$active" "$backup"
if ! pi install .; then
  mv "$backup" "$active"
  exit 1
fi
```

Then restart Pi and verify the extension before deleting `$backup`. `pi install .` installs only the package's declared files and records it in global settings, avoiding an untracked source-tree copy.

## Publishing

Create and push a release tag, then install that tag through Pi:

```bash
git tag v0.1.0
git push origin main --tags
```

For npm publishing, the scoped package requires public access on its first release:

```bash
npm publish --access public
```

## License

MIT. This project is based on the subagent extension example from Pi; see [LICENSE](LICENSE) for attribution.
