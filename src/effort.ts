import type { AgentEffort } from "./agents.ts";

export interface EffortDisplayInput {
	modelEffort?: string;
	effectiveEffort?: AgentEffort;
	configuredEffort?: AgentEffort;
}

/** Prefer model-specific effort, then the child's effective Pi level, then configured effort. */
export function selectDisplayEffort(input: EffortDisplayInput): string {
	return input.modelEffort ?? input.effectiveEffort ?? input.configuredEffort ?? "default";
}
