/**
 * Argument validation, path containment and glob matching for the tgrep tools.
 *
 * The accepted surface mirrors tgrep's own MCP adapter
 * (scripts/agent/runtime.py in the tgrep checkout) so an agent that knows one
 * integration knows the other: identical defaults, caps and error wording.
 */
import { isAbsolute, relative, resolve } from "node:path";
import { realpathSync } from "node:fs";

/** User-facing failure: surfaced as a tool error, never a crash. */
export class TgrepError extends Error {
	override name = "TgrepError";
}

export type Freshness = "indexed" | "current";
export type OutputMode = "content" | "files" | "count";

export interface CommonArgs {
	path: string;
	hidden: boolean;
	max_results: number;
	freshness: Freshness;
}

export interface SearchArgs extends CommonArgs {
	pattern: string;
	literal: boolean;
	ignore_case: boolean;
	file_types: string[];
	glob: string[];
	context_lines: number;
	output_mode: OutputMode;
}

export interface FindArgs extends CommonArgs {
	pattern: string;
}

export type ToolArgs = SearchArgs | FindArgs;
export type ToolName = "search_code" | "find_files";

interface PropSpec {
	type: "string" | "boolean" | "integer" | "array";
	default?: unknown;
	enum?: readonly string[];
	min?: number;
	max?: number;
}

const MAX_STRING = 16_384;
const MAX_LIST_ENTRIES = 100;
const MAX_LIST_BYTES = 65_536;

const COMMON_PROPS: Record<string, PropSpec> = {
	path: { type: "string", default: "." },
	hidden: { type: "boolean", default: false },
	max_results: { type: "integer", default: 100, min: 1, max: 1_000 },
	freshness: { type: "string", default: "indexed", enum: ["indexed", "current"] },
};

const SEARCH_PROPS: Record<string, PropSpec> = {
	...COMMON_PROPS,
	pattern: { type: "string" },
	literal: { type: "boolean", default: true },
	ignore_case: { type: "boolean", default: false },
	file_types: { type: "array", default: [] },
	glob: { type: "array", default: [] },
	context_lines: { type: "integer", default: 2, min: 0, max: 10 },
	output_mode: { type: "string", default: "content", enum: ["content", "files", "count"] },
};

const FIND_PROPS: Record<string, PropSpec> = {
	...COMMON_PROPS,
	pattern: { type: "string", default: "*" },
};

/** Parameter schema advertised to the model for `search_code` (plain JSON Schema). */
export const SEARCH_SCHEMA: Record<string, unknown> = {
	type: "object",
	additionalProperties: false,
	required: ["pattern"],
	properties: {
		pattern: { type: "string", description: "Text to find; a regex when literal is false." },
		path: { type: "string", default: ".", description: "File or directory beneath the repository root." },
		literal: { type: "boolean", default: true, description: "Treat pattern as literal text (default) or as a regex." },
		ignore_case: { type: "boolean", default: false },
		file_types: { type: "array", items: { type: "string" }, description: "tgrep file types, e.g. rust, py, ts." },
		glob: { type: "array", items: { type: "string" }, description: "Glob filters, e.g. src/**/*.ts." },
		context_lines: { type: "integer", minimum: 0, maximum: 10, default: 2 },
		output_mode: { type: "string", enum: ["content", "files", "count"], default: "content" },
		hidden: { type: "boolean", default: false, description: "Include hidden files that ignore rules do not exclude." },
		max_results: { type: "integer", minimum: 1, maximum: 1_000, default: 100, description: "Output records; context rows count too." },
		freshness: { type: "string", enum: ["indexed", "current"], default: "indexed", description: "indexed uses the warm service (may lag edits); current rescans the filesystem." },
	},
};

/** Parameter schema advertised to the model for `find_files` (plain JSON Schema). */
export const FIND_SCHEMA: Record<string, unknown> = {
	type: "object",
	additionalProperties: false,
	properties: {
		pattern: { type: "string", default: "*", description: "Case-sensitive basename or repository-relative path glob, e.g. *.rs or src/**/*.ts." },
		path: { type: "string", default: ".", description: "File or directory beneath the repository root." },
		hidden: { type: "boolean", default: false, description: "Include hidden files that ignore rules do not exclude." },
		max_results: { type: "integer", minimum: 1, maximum: 1_000, default: 100 },
		freshness: { type: "string", enum: ["indexed", "current"], default: "indexed", description: "indexed uses the warm service (may lag edits); current rescans the filesystem." },
	},
};

/** Validates and normalizes tool arguments; unknown keys and wrong types are errors. */
export function validateArgs(name: ToolName, raw: unknown): ToolArgs {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new TgrepError("Arguments must be an object");
	}
	const supplied = raw as Record<string, unknown>;
	const spec = name === "search_code" ? SEARCH_PROPS : FIND_PROPS;
	for (const key of Object.keys(supplied)) {
		if (!(key in spec)) throw new TgrepError(`Unknown argument: ${key}`);
	}
	const checked: Record<string, unknown> = {};
	for (const [key, prop] of Object.entries(spec)) {
		const provided = supplied[key];
		if (provided === undefined && prop.default === undefined) {
			if (key === "pattern") throw new TgrepError("Missing required pattern");
			continue;
		}
		const value = provided === undefined ? prop.default : provided;
		checked[key] = checkProp(key, value, prop);
	}
	return checked as unknown as ToolArgs;
}

function checkProp(key: string, value: unknown, prop: PropSpec): unknown {
	if (prop.type === "array") {
		if (!Array.isArray(value) || value.some(entry => typeof entry !== "string")) {
			throw new TgrepError(`Invalid list for ${key}`);
		}
		const entries = value as string[];
		if (
			entries.length > MAX_LIST_ENTRIES ||
			entries.some(entry => entry.includes("\0") || entry.length > MAX_STRING) ||
			entries.reduce((total, entry) => total + entry.length, 0) > MAX_LIST_BYTES
		) {
			throw new TgrepError(`Invalid list for ${key}`);
		}
		return entries;
	}
	const expected = prop.type === "integer" ? "number" : prop.type;
	if (typeof value !== expected) throw new TgrepError(`Invalid type for ${key}`);
	if (prop.type === "integer" && !Number.isInteger(value)) throw new TgrepError(`Invalid type for ${key}`);
	if (prop.type === "string") {
		const text = value as string;
		if (text.includes("\0") || text.length > MAX_STRING) throw new TgrepError(`Invalid string for ${key}`);
	}
	if (prop.enum && !prop.enum.includes(value as string)) throw new TgrepError(`Invalid value for ${key}`);
	if (prop.min !== undefined || prop.max !== undefined) {
		const numeric = value as number;
		if ((prop.min !== undefined && numeric < prop.min) || (prop.max !== undefined && numeric > prop.max)) {
			throw new TgrepError(`Out of range: ${key}`);
		}
	}
	return value;
}

/**
 * Resolves a search path and rejects anything outside the repository root.
 * Symlinks are resolved first, so a link pointing out of the root is refused.
 */
export function resolveInside(root: string, candidate: string): string {
	const target = isAbsolute(candidate) ? candidate : resolve(root, candidate);
	let real: string;
	try {
		real = realpathSync(target);
	} catch {
		throw new TgrepError(`Search path does not exist: ${candidate}`);
	}
	const rel = relative(root, real);
	if (rel !== "" && (rel.startsWith("..") || isAbsolute(rel))) {
		throw new TgrepError(`Search path escapes the repository root: ${candidate}`);
	}
	return real;
}

/**
 * Python-style `fnmatch.fnmatchcase`: `*` matches any run including `/`,
 * matching tgrep's documented find_files filter (case-sensitive everywhere).
 */
export function fnmatch(name: string, pattern: string): boolean {
	let source = "^";
	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index];
		if (char === "*") {
			source += ".*";
		} else if (char === "?") {
			source += ".";
		} else if (char === "[") {
			const end = pattern.indexOf("]", index + 1);
			if (end === -1) {
				source += "\\[";
			} else {
				let group = pattern.slice(index + 1, end);
				if (group.startsWith("!")) group = `^${group.slice(1)}`;
				source += `[${group.replace(/\\/g, "\\\\")}]`;
				index = end;
			}
		} else if ("\\^$.*+?()[]{}|".includes(char)) {
			source += `\\${char}`;
		} else {
			source += char;
		}
	}
	return new RegExp(`${source}$`).test(name);
}
