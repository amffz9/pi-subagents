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

## Requirements

- Pi with extension package support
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

Pi discovers `index.ts` through the `pi.extensions` manifest in `package.json`; no build step is required.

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
| `/subagents` | Show active and recently completed jobs |
| `/subagent-cancel <job-id>` | Cancel an active job and its child process tree |

Click or use Pi's tool-expansion keybinding on a completed result to inspect a height-limited preview that fairly preserves the end of each final response, together with its failure reason, actual model, effective/configured thinking effort, and token/cost usage. Internal tool traces are retained as structured details but are not sent back to the main model.

## Security and concurrency

Extensions and delegated agents run with your user permissions. Review agent prompts before use, especially repository-controlled `.pi/agents/*.md` files.

Background agents that can edit files may race with the main agent or with each other. Prefer read-only tools for unattended scouts and reviewers. Use `background: false` or a sequential chain when a worker must modify the same files as another process.

## Development

```bash
npm install
npm run check
```

`npm run check` runs strict TypeScript checking and the Node test suite. Test the extension from the checkout with:

```bash
pi -e ./index.ts
```

The package intentionally ships TypeScript source because Pi loads extensions with Jiti.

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
