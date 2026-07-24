export type SubagentHostMode = "tui" | "rpc" | "json" | "print";

export interface BackgroundPolicy {
	allowed: boolean;
	background: boolean;
	reason?: string;
}

/** Resolve background execution without silently changing the caller's requested semantics. */
export function resolveBackgroundPolicy(mode: SubagentHostMode, requested: boolean | undefined): BackgroundPolicy {
	const background = requested ?? true;
	if (background && (mode === "print" || mode === "json")) {
		return {
			allowed: false,
			background,
			reason: `Background subagents are unavailable in ${mode} mode because Pi exits after the prompt and cannot deliver the completion. Retry with background:false.`,
		};
	}
	return { allowed: true, background };
}
