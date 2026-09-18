/**
 * User-controlled policy for the subagent extension.
 *
 * Pi has no extension-settings API, so this is an extension-owned JSON file
 * under the Pi agent directory. Every value is read defensively: a missing,
 * unreadable, or malformed file (or field) falls back to a documented default
 * rather than breaking a session.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseRoleRoutes, type RoleRoutes } from "./roles.ts";

const SETTINGS_FILE_NAME = "pi-subagents.json";

const KIB = 1024;
const MIB = 1024 * 1024;

/** Bounds for `maxStderrBytes`: default 8 KiB, clamped to at most 1 MiB. */
const DEFAULT_MAX_STDERR_BYTES = 8 * KIB;
const MAX_MAX_STDERR_BYTES = 1 * MIB;

/** Bounds for `maxMessageBytes`: default 2 MiB, clamped to at most 64 MiB. */
const DEFAULT_MAX_MESSAGE_BYTES = 2 * MIB;
const MAX_MAX_MESSAGE_BYTES = 64 * MIB;

/** Bounds for `maxChainPreviousBytes`: default 256 KiB, clamped to at most 8 MiB. */
const DEFAULT_MAX_CHAIN_PREVIOUS_BYTES = 256 * KIB;
const MAX_MAX_CHAIN_PREVIOUS_BYTES = 8 * MIB;

export interface SubagentSettings {
	/** "always" (default) prompts before running project-local agents; "never" skips the prompt. */
	confirmProjectAgents: "always" | "never";
	/** Rolling stderr tail retained per worker. Default 8 KiB. */
	maxStderrBytes: number;
	/** Cap on retained in-memory child messages per worker. Default 2 MiB. */
	maxMessageBytes: number;
	/** Cap on chain {previous} interpolation. Default 256 KiB. */
	maxChainPreviousBytes: number;
	/** Optional explicit path/command for the child `pi` executable. */
	piCommand?: string;
	/** Per-role model/effort overrides: only the user's own file may steer a role onto a model. Empty by default. */
	roles: RoleRoutes;
}

export const DEFAULT_SETTINGS: SubagentSettings = {
	confirmProjectAgents: "always",
	maxStderrBytes: DEFAULT_MAX_STDERR_BYTES,
	maxMessageBytes: DEFAULT_MAX_MESSAGE_BYTES,
	maxChainPreviousBytes: DEFAULT_MAX_CHAIN_PREVIOUS_BYTES,
	roles: {},
};

/** Absolute path of the settings file: path.join(getAgentDir(), "pi-subagents.json"). */
export function settingsPath(): string {
	return path.join(getAgentDir(), SETTINGS_FILE_NAME);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readConfirmProjectAgents(value: unknown): SubagentSettings["confirmProjectAgents"] {
	if (value === "always" || value === "never") return value;
	return DEFAULT_SETTINGS.confirmProjectAgents;
}

/** Accepts only a finite positive number, clamped to `max` and rounded to an integer. */
function readBoundedPositiveInt(value: unknown, fallback: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
	return Math.round(Math.min(value, max));
}

/** Accepts only a non-empty trimmed string; otherwise the field is omitted. */
function readOptionalCommand(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

/** Parses raw JSON content into settings, falling back per-field on invalid data. Never throws. */
function parseSettings(raw: unknown): SubagentSettings {
	if (!isPlainObject(raw)) return defaultSettings();

	const settings: SubagentSettings = {
		confirmProjectAgents: readConfirmProjectAgents(raw.confirmProjectAgents),
		maxStderrBytes: readBoundedPositiveInt(raw.maxStderrBytes, DEFAULT_SETTINGS.maxStderrBytes, MAX_MAX_STDERR_BYTES),
		maxMessageBytes: readBoundedPositiveInt(
			raw.maxMessageBytes,
			DEFAULT_SETTINGS.maxMessageBytes,
			MAX_MAX_MESSAGE_BYTES,
		),
		maxChainPreviousBytes: readBoundedPositiveInt(
			raw.maxChainPreviousBytes,
			DEFAULT_SETTINGS.maxChainPreviousBytes,
			MAX_MAX_CHAIN_PREVIOUS_BYTES,
		),
		roles: parseRoleRoutes(raw.roles),
	};

	const piCommand = readOptionalCommand(raw.piCommand);
	if (piCommand !== undefined) settings.piCommand = piCommand;

	return settings;
}

/** A fresh copy: role routes must never be shared with (and mutated through) a caller. */
function defaultSettings(): SubagentSettings {
	return { ...DEFAULT_SETTINGS, roles: { ...DEFAULT_SETTINGS.roles } };
}

/** Read user settings, falling back to defaults for anything missing or malformed. Never throws. */
export function loadSettings(): SubagentSettings {
	try {
		const contents = fs.readFileSync(settingsPath(), "utf8");
		try {
			return parseSettings(JSON.parse(contents));
		} catch {
			return defaultSettings();
		}
	} catch {
		return defaultSettings();
	}
}
