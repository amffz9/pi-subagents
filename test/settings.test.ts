import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DEFAULT_SETTINGS, loadSettings, settingsPath } from "../src/settings.ts";

function withAgentDir(run: (root: string) => void): void {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-settings-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		run(root);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	}
}

function writeSettings(root: string, contents: string): void {
	fs.writeFileSync(settingsPath(), contents);
}

test("settingsPath tracks PI_CODING_AGENT_DIR", () => {
	withAgentDir((root) => {
		assert.equal(settingsPath(), path.join(root, "pi-subagents.json"));
	});
	withAgentDir((otherRoot) => {
		assert.equal(settingsPath(), path.join(otherRoot, "pi-subagents.json"));
	});
});

test("loadSettings returns defaults when the file is absent", () => {
	withAgentDir(() => {
		assert.deepEqual(loadSettings(), DEFAULT_SETTINGS);
	});
});

test("loadSettings accepts a fully valid file", () => {
	withAgentDir(() => {
		writeSettings(
			process.env.PI_CODING_AGENT_DIR!,
			JSON.stringify({
				confirmProjectAgents: "never",
				workerDeadlineMs: 60_000,
				maxStderrBytes: 4096,
				maxMessageBytes: 1024 * 1024,
				maxChainPreviousBytes: 8192,
				piCommand: "/usr/local/bin/pi",
				roles: { reviewer: { model: "opus", effort: "high" } },
			}),
		);
		assert.deepEqual(loadSettings(), {
			confirmProjectAgents: "never",
			workerDeadlineMs: 60_000,
			maxStderrBytes: 4096,
			maxMessageBytes: 1024 * 1024,
			maxChainPreviousBytes: 8192,
			defaultBudget: {},
			piCommand: "/usr/local/bin/pi",
			roles: { reviewer: { model: "opus", effort: "high" } },
		});
	});
});

test("invalid confirmProjectAgents falls back to default while siblings are honored", () => {
	withAgentDir(() => {
		writeSettings(
			process.env.PI_CODING_AGENT_DIR!,
			JSON.stringify({ confirmProjectAgents: "sometimes", workerDeadlineMs: 5000 }),
		);
		const settings = loadSettings();
		assert.equal(settings.confirmProjectAgents, "always");
		assert.equal(settings.workerDeadlineMs, 5000);
	});
});

test("non-numeric or non-positive numeric fields fall back to their defaults independently", () => {
	withAgentDir(() => {
		writeSettings(
			process.env.PI_CODING_AGENT_DIR!,
			JSON.stringify({
				workerDeadlineMs: "not a number",
				maxStderrBytes: 0,
				maxMessageBytes: -5,
				maxChainPreviousBytes: Number.POSITIVE_INFINITY,
			}),
		);
		const settings = loadSettings();
		assert.equal(settings.workerDeadlineMs, DEFAULT_SETTINGS.workerDeadlineMs);
		assert.equal(settings.maxStderrBytes, DEFAULT_SETTINGS.maxStderrBytes);
		assert.equal(settings.maxMessageBytes, DEFAULT_SETTINGS.maxMessageBytes);
		assert.equal(settings.maxChainPreviousBytes, DEFAULT_SETTINGS.maxChainPreviousBytes);
	});
});

test("numeric fields are clamped to their maxima", () => {
	withAgentDir(() => {
		writeSettings(
			process.env.PI_CODING_AGENT_DIR!,
			JSON.stringify({
				workerDeadlineMs: 999 * 60 * 60 * 1000,
				maxStderrBytes: 999 * 1024 * 1024,
				maxMessageBytes: 999 * 1024 * 1024,
				maxChainPreviousBytes: 999 * 1024 * 1024,
			}),
		);
		const settings = loadSettings();
		assert.equal(settings.workerDeadlineMs, 24 * 60 * 60 * 1000);
		assert.equal(settings.maxStderrBytes, 1024 * 1024);
		assert.equal(settings.maxMessageBytes, 64 * 1024 * 1024);
		assert.equal(settings.maxChainPreviousBytes, 8 * 1024 * 1024);
	});
});

test("numeric fields are rounded to integers", () => {
	withAgentDir(() => {
		writeSettings(process.env.PI_CODING_AGENT_DIR!, JSON.stringify({ workerDeadlineMs: 1500.6 }));
		assert.equal(loadSettings().workerDeadlineMs, 1501);
	});
});

test("malformed JSON returns defaults", () => {
	withAgentDir(() => {
		writeSettings(process.env.PI_CODING_AGENT_DIR!, "{ not valid json");
		assert.deepEqual(loadSettings(), DEFAULT_SETTINGS);
	});
});

test("a JSON array returns defaults", () => {
	withAgentDir(() => {
		writeSettings(process.env.PI_CODING_AGENT_DIR!, JSON.stringify(["always", 1000]));
		assert.deepEqual(loadSettings(), DEFAULT_SETTINGS);
	});
});

test("a non-object top-level value (string, number, null) returns defaults", () => {
	withAgentDir(() => {
		writeSettings(process.env.PI_CODING_AGENT_DIR!, JSON.stringify("always"));
		assert.deepEqual(loadSettings(), DEFAULT_SETTINGS);
	});
	withAgentDir(() => {
		writeSettings(process.env.PI_CODING_AGENT_DIR!, JSON.stringify(42));
		assert.deepEqual(loadSettings(), DEFAULT_SETTINGS);
	});
	withAgentDir(() => {
		writeSettings(process.env.PI_CODING_AGENT_DIR!, JSON.stringify(null));
		assert.deepEqual(loadSettings(), DEFAULT_SETTINGS);
	});
});

test("unknown keys are ignored", () => {
	withAgentDir(() => {
		writeSettings(
			process.env.PI_CODING_AGENT_DIR!,
			JSON.stringify({ confirmProjectAgents: "never", somethingElse: "value", nested: { a: 1 } }),
		);
		const settings = loadSettings();
		assert.equal(settings.confirmProjectAgents, "never");
		assert.equal((settings as unknown as Record<string, unknown>).somethingElse, undefined);
		assert.equal((settings as unknown as Record<string, unknown>).nested, undefined);
	});
});

test("piCommand is trimmed when valid", () => {
	withAgentDir(() => {
		writeSettings(process.env.PI_CODING_AGENT_DIR!, JSON.stringify({ piCommand: "  /opt/bin/pi  " }));
		assert.equal(loadSettings().piCommand, "/opt/bin/pi");
	});
});

test("piCommand is omitted entirely when blank, whitespace-only, or the wrong type", () => {
	withAgentDir(() => {
		writeSettings(process.env.PI_CODING_AGENT_DIR!, JSON.stringify({ piCommand: "" }));
		assert.equal("piCommand" in loadSettings(), false);
	});
	withAgentDir(() => {
		writeSettings(process.env.PI_CODING_AGENT_DIR!, JSON.stringify({ piCommand: "   " }));
		assert.equal("piCommand" in loadSettings(), false);
	});
	withAgentDir(() => {
		writeSettings(process.env.PI_CODING_AGENT_DIR!, JSON.stringify({ piCommand: 42 }));
		assert.equal("piCommand" in loadSettings(), false);
	});
	withAgentDir(() => {
		assert.equal("piCommand" in loadSettings(), false);
	});
});

test("loadSettings never throws when the file is unreadable (a directory in its place)", () => {
	withAgentDir(() => {
		fs.mkdirSync(settingsPath());
		assert.doesNotThrow(() => loadSettings());
		assert.deepEqual(loadSettings(), DEFAULT_SETTINGS);
	});
});

test("the default budget is empty so no workflow is capped unless the user asks", () => {
	withAgentDir(() => {
		assert.deepEqual(loadSettings().defaultBudget, {});
	});
});

test("a configured default budget is validated and clamped like any other budget", () => {
	withAgentDir((root) => {
		writeSettings(root, JSON.stringify({ defaultBudget: { maxCostUsd: 2.5, maxTurns: 40.6, maxTokens: -1, maxWallMs: "nope" } }));
		assert.deepEqual(loadSettings().defaultBudget, { maxCostUsd: 2.5, maxTurns: 41 });
	});
});

test("a malformed default budget falls back to no budget rather than breaking the session", () => {
	withAgentDir((root) => {
		writeSettings(root, JSON.stringify({ defaultBudget: "unlimited" }));
		assert.deepEqual(loadSettings().defaultBudget, {});
	});
});

test("mutating a loaded default budget cannot corrupt the defaults for the next load", () => {
	withAgentDir(() => {
		const first = loadSettings();
		first.defaultBudget.maxCostUsd = 0.01;
		assert.deepEqual(loadSettings().defaultBudget, {});
	});
});

test("the default roles map is empty so no role is routed unless the user configures it", () => {
	withAgentDir(() => {
		assert.deepEqual(loadSettings().roles, {});
	});
});

test("a malformed roles value falls back to {} while sibling fields still load", () => {
	withAgentDir((root) => {
		writeSettings(root, JSON.stringify({ roles: "everything-to-opus", confirmProjectAgents: "never", workerDeadlineMs: 5000 }));
		const settings = loadSettings();
		assert.deepEqual(settings.roles, {});
		assert.equal(settings.confirmProjectAgents, "never");
		assert.equal(settings.workerDeadlineMs, 5000);
	});
});

test("mutating a loaded roles map cannot corrupt the defaults for the next load", () => {
	withAgentDir(() => {
		const first = loadSettings();
		first.roles.reviewer = { model: "opus" };
		assert.deepEqual(loadSettings().roles, {});
	});
});
