import type { AgentScope } from "./agents.ts";

export function projectScopeRequiresTrust(scope: AgentScope): boolean {
	return scope === "project" || scope === "both";
}

export function canUseAgentScope(scope: AgentScope, projectTrusted: boolean): boolean {
	return !projectScopeRequiresTrust(scope) || projectTrusted;
}
