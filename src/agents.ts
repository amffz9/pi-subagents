/**
 * Agent discovery and configuration
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type AgentScope = "user" | "project" | "both";
export type AgentEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const AGENT_EFFORTS = new Set<AgentEffort>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function parseAgentEffort(
	value: string | undefined,
	filePath: string,
	agentName: string,
	diagnostics: AgentDiagnostic[],
): AgentEffort | null | undefined {
	if (value === undefined) return undefined;
	if (AGENT_EFFORTS.has(value as AgentEffort)) return value as AgentEffort;
	diagnostics.push({
		code: "invalid-field",
		filePath,
		agentName,
		field: "effort",
		message: `Invalid effort "${value}". Expected one of: ${[...AGENT_EFFORTS].join(", ")}.`,
	});
	return null;
}

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	effort?: AgentEffort;
	systemPrompt: string;
	source: "user" | "project";
	filePath: string;
}

export type AgentDiagnosticCode = "directory-read-error" | "file-read-error" | "invalid-yaml" | "invalid-frontmatter" | "invalid-field";

export interface AgentDiagnostic {
	code: AgentDiagnosticCode;
	filePath: string;
	agentName?: string;
	message: string;
	field?: "name" | "description" | "tools" | "model" | "effort";
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	diagnostics: AgentDiagnostic[];
	projectAgentsDir: string | null;
}

interface AgentLoadResult {
	agents: AgentConfig[];
	diagnostics: AgentDiagnostic[];
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function parseTools(value: unknown, filePath: string, diagnostics: AgentDiagnostic[]): string[] | null | undefined {
	if (value === undefined) return undefined;
	const tools = typeof value === "string" ? value.split(",") : Array.isArray(value) && value.every((tool) => typeof tool === "string") ? value : undefined;
	if (!tools) {
		diagnostics.push({ code: "invalid-field", filePath, field: "tools", message: "Tools must be a comma-separated string or an array of strings." });
		return null;
	}
	// An explicitly empty list (`tools: []` / `tools: ""`) is preserved as [], not
	// upgraded to undefined: that distinction is what tells the worker to launch
	// with no tools at all instead of falling back to Pi's full default toolset.
	return tools.map((tool) => tool.trim()).filter(Boolean);
}

function loadAgentsFromDir(dir: string, source: "user" | "project"): AgentLoadResult {
	const agents: AgentConfig[] = [];
	const diagnostics: AgentDiagnostic[] = [];

	if (!fs.existsSync(dir)) return { agents, diagnostics };

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		diagnostics.push({ code: "directory-read-error", filePath: dir, message: "Could not read agent directory." });
		return { agents, diagnostics };
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			diagnostics.push({ code: "file-read-error", filePath, message: "Could not read agent file." });
			continue;
		}

		let frontmatter: unknown;
		let body: string;
		try {
			({ frontmatter, body } = parseFrontmatter(content));
		} catch {
			diagnostics.push({ code: "invalid-yaml", filePath, message: "Could not parse YAML frontmatter." });
			continue;
		}
		if (typeof frontmatter !== "object" || frontmatter === null || Array.isArray(frontmatter)) {
			diagnostics.push({ code: "invalid-frontmatter", filePath, message: "Frontmatter must be a YAML mapping." });
			continue;
		}

		const fields = frontmatter as Record<string, unknown>;
		if (!isNonEmptyString(fields.name)) {
			diagnostics.push({ code: "invalid-field", filePath, field: "name", message: "Name must be a non-empty string." });
			continue;
		}
		if (!isNonEmptyString(fields.description)) {
			diagnostics.push({ code: "invalid-field", filePath, field: "description", message: "Description must be a non-empty string." });
			continue;
		}
		if (fields.model !== undefined && typeof fields.model !== "string") {
			diagnostics.push({ code: "invalid-field", filePath, field: "model", message: "Model must be a string." });
			continue;
		}
		if (fields.effort !== undefined && typeof fields.effort !== "string") {
			diagnostics.push({ code: "invalid-field", filePath, field: "effort", message: "Effort must be a string." });
			continue;
		}
		const tools = parseTools(fields.tools, filePath, diagnostics);
		if (tools === null) continue;
		const effort = parseAgentEffort(fields.effort, filePath, fields.name, diagnostics);
		if (effort === null) continue;

		agents.push({
			name: fields.name,
			description: fields.description,
			tools,
			model: fields.model,
			effort,
			systemPrompt: body,
			source,
			filePath,
		});
	}

	return { agents, diagnostics };
}

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = cwd;
	while (true) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	const userResult = scope === "project" ? { agents: [], diagnostics: [] } : loadAgentsFromDir(userDir, "user");
	const projectResult = scope === "user" || !projectAgentsDir ? { agents: [], diagnostics: [] } : loadAgentsFromDir(projectAgentsDir, "project");

	const agentMap = new Map<string, AgentConfig>();

	if (scope === "both") {
		for (const agent of userResult.agents) agentMap.set(agent.name, agent);
		for (const agent of projectResult.agents) agentMap.set(agent.name, agent);
	} else if (scope === "user") {
		for (const agent of userResult.agents) agentMap.set(agent.name, agent);
	} else {
		for (const agent of projectResult.agents) agentMap.set(agent.name, agent);
	}

	return { agents: Array.from(agentMap.values()), diagnostics: [...userResult.diagnostics, ...projectResult.diagnostics], projectAgentsDir };
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((a) => `${a.name} (${a.source}): ${a.description}`).join("; "),
		remaining,
	};
}
