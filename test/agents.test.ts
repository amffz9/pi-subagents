import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { discoverAgents } from "../src/agents.ts";

function withAgentDirs(run: (root: string, userAgentsDir: string, projectAgentsDir: string) => void): void {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-agents-"));
	const userAgentsDir = path.join(root, "user", "agents");
	const projectAgentsDir = path.join(root, ".pi", "agents");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	fs.mkdirSync(userAgentsDir, { recursive: true });
	fs.mkdirSync(projectAgentsDir, { recursive: true });
	process.env.PI_CODING_AGENT_DIR = path.dirname(userAgentsDir);
	try {
		run(root, userAgentsDir, projectAgentsDir);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function writeAgent(dir: string, fileName: string, frontmatter: string): void {
	fs.writeFileSync(path.join(dir, fileName), `---\n${frontmatter}\n---\nPrompt body`);
}

test("malformed YAML does not hide valid neighboring agents", () => {
	withAgentDirs((root, userAgentsDir) => {
		fs.writeFileSync(path.join(userAgentsDir, "broken.md"), "---\nname: [unterminated\n---\nBroken");
		writeAgent(userAgentsDir, "valid.md", "name: valid\ndescription: Valid agent");

		const result = discoverAgents(root, "user");

		assert.deepEqual(result.agents.map((agent) => agent.name), ["valid"]);
		assert.deepEqual(result.diagnostics.map((diagnostic) => diagnostic.code), ["invalid-yaml"]);
		assert.match(result.diagnostics[0].filePath, /broken\.md$/);
	});
});

test("wrong frontmatter field types are diagnosed without throwing", () => {
	withAgentDirs((root, userAgentsDir) => {
		writeAgent(userAgentsDir, "bad-name.md", "name: 1\ndescription: Bad name");
		writeAgent(userAgentsDir, "bad-description.md", "name: bad-description\ndescription: [bad]");
		writeAgent(userAgentsDir, "bad-model.md", "name: bad-model\ndescription: Bad model\nmodel: 42");
		writeAgent(userAgentsDir, "bad-effort.md", "name: bad-effort\ndescription: Bad effort\neffort: 2");
		writeAgent(userAgentsDir, "bad-tools.md", "name: bad-tools\ndescription: Bad tools\ntools: [read, 2]");
		writeAgent(userAgentsDir, "valid.md", "name: valid\ndescription: Valid agent");

		const result = discoverAgents(root, "user");

		assert.deepEqual(result.agents.map((agent) => agent.name), ["valid"]);
		assert.deepEqual(
			new Set(result.diagnostics.map((diagnostic) => diagnostic.field)),
			new Set(["name", "description", "model", "effort", "tools"]),
		);
	});
});

test("tools accepts comma-separated strings and YAML string arrays", () => {
	withAgentDirs((root, userAgentsDir) => {
		writeAgent(userAgentsDir, "array.md", "name: array\ndescription: Array tools\ntools: [read, edit]");
		writeAgent(userAgentsDir, "string.md", "name: string\ndescription: String tools\ntools: read, grep , find");

		const agents = discoverAgents(root, "user").agents;

		assert.deepEqual(agents.find((agent) => agent.name === "array")?.tools, ["read", "edit"]);
		assert.deepEqual(agents.find((agent) => agent.name === "string")?.tools, ["read", "grep", "find"]);
	});
});

test("tools distinguishes absent, explicitly empty, and invalid", () => {
	withAgentDirs((root, userAgentsDir) => {
		writeAgent(userAgentsDir, "absent.md", "name: absent\ndescription: No tools field");
		writeAgent(userAgentsDir, "empty-array.md", "name: empty-array\ndescription: Empty array tools\ntools: []");
		writeAgent(userAgentsDir, "empty-string.md", 'name: empty-string\ndescription: Empty string tools\ntools: ""');
		writeAgent(userAgentsDir, "invalid.md", "name: invalid\ndescription: Invalid tools\ntools: 42");

		const result = discoverAgents(root, "user");

		assert.equal(result.agents.find((agent) => agent.name === "absent")?.tools, undefined);
		assert.deepEqual(result.agents.find((agent) => agent.name === "empty-array")?.tools, []);
		assert.deepEqual(result.agents.find((agent) => agent.name === "empty-string")?.tools, []);
		assert.equal(result.agents.some((agent) => agent.name === "invalid"), false);
		assert.deepEqual(
			result.diagnostics.map((diagnostic) => ({ field: diagnostic.field, agentName: diagnostic.agentName })),
			[{ field: "tools", agentName: undefined }],
		);
	});
});

test("invalid effort is diagnosed and prevents silently downgraded execution", () => {
	withAgentDirs((root, userAgentsDir) => {
		writeAgent(userAgentsDir, "effort.md", "name: effort\ndescription: Invalid effort\neffort: extreme");
		const result = discoverAgents(root, "user");
		assert.equal(result.agents.length, 0);
		assert.deepEqual(
			result.diagnostics.map((diagnostic) => ({ field: diagnostic.field, agentName: diagnostic.agentName })),
			[{ field: "effort", agentName: "effort" }],
		);
	});
});

test("project agents override user agents when both scopes are requested", () => {
	withAgentDirs((root, userAgentsDir, projectAgentsDir) => {
		writeAgent(userAgentsDir, "shared.md", "name: shared\ndescription: User agent");
		writeAgent(projectAgentsDir, "shared.md", "name: shared\ndescription: Project agent");

		const result = discoverAgents(root, "both");

		assert.equal(result.agents[0].description, "Project agent");
		assert.equal(result.agents[0].source, "project");
	});
});
