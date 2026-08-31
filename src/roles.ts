/**
 * Per-role model routing.
 *
 * A delegating model may label a subtask with a ROLE (a plain string like
 * "reviewer" or "scout") instead of naming a model or effort directly. Only
 * the USER's own settings file (see settings.ts `roles`) decides what model
 * and effort a role actually maps to. This split is the security property
 * that motivates the whole module: the model in the loop can pick a role
 * NAME, but it can never pick — or influence — the model that name resolves
 * to, so a delegating model can never escalate itself onto a more expensive
 * or more capable model by simply asking for one.
 *
 * Everything here is parsed defensively, mirroring settings.ts: a missing or
 * malformed `roles` entry (or the whole field) is dropped rather than thrown,
 * so a typo in the user's settings file degrades to "no routing" instead of
 * breaking a session.
 */

import type { AgentConfig, AgentEffort } from "./agents.ts";

const VALID_EFFORTS = new Set<AgentEffort>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const MAX_ROLE_NAME_LENGTH = 64;

/** A user-configured override for one role. */
export interface RoleRoute {
	model?: string;
	effort?: AgentEffort;
}

export type RoleRoutes = Record<string, RoleRoute>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accepts only a non-empty trimmed string of at most `MAX_ROLE_NAME_LENGTH` characters. */
function readRoleName(key: string): string | undefined {
	const trimmed = key.trim();
	if (trimmed.length === 0 || trimmed.length > MAX_ROLE_NAME_LENGTH) return undefined;
	return trimmed;
}

/** Accepts only a non-empty trimmed string; otherwise the field is omitted. */
function readRouteModel(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Accepts only one of the seven valid AgentEffort values. */
function readRouteEffort(value: unknown): AgentEffort | undefined {
	return typeof value === "string" && VALID_EFFORTS.has(value as AgentEffort) ? (value as AgentEffort) : undefined;
}

/** Parse the `roles` settings field defensively; anything malformed is dropped, never thrown. */
export function parseRoleRoutes(raw: unknown): RoleRoutes {
	if (!isPlainObject(raw)) return {};

	const routes: RoleRoutes = {};
	for (const [key, value] of Object.entries(raw)) {
		const name = readRoleName(key);
		if (name === undefined) continue;
		if (!isPlainObject(value)) continue;

		const route: RoleRoute = {};
		const model = readRouteModel(value.model);
		if (model !== undefined) route.model = model;
		const effort = readRouteEffort(value.effort);
		if (effort !== undefined) route.effort = effort;

		// A route with neither field is useless: dropping it here means
		// applyRoleRouting never has to consider an empty route.
		if (route.model === undefined && route.effort === undefined) continue;

		routes[name] = route;
	}
	return routes;
}

/**
 * Return the agent to actually run for a task that named `role`. Returns the
 * SAME object when nothing is overridden, and never mutates its input.
 *
 * Role lookup is exact and case-sensitive: routes are keyed exactly as the
 * user wrote them, and a delegating model must match that spelling exactly —
 * no case-folding that could let a near-miss role name silently fall through
 * to (or be steered around) a configured route.
 */
export function applyRoleRouting(agent: AgentConfig, role: string | undefined, routes: RoleRoutes): AgentConfig {
	if (role === undefined) return agent;
	const route = routes[role];
	if (route === undefined) return agent;

	return {
		...agent,
		...(route.model !== undefined ? { model: route.model } : {}),
		...(route.effort !== undefined ? { effort: route.effort } : {}),
	};
}
