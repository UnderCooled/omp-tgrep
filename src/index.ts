/**
 * omp extension: tgrep's indexed trigram search as two tools.
 *
 * Registers `tgrep_search_code` and `tgrep_find_files`, keeps the per-repository
 * index service warm from session start, and appends short search guidance to
 * the system prompt. No Python and no MCP bridge: the tools run the `tgrep`
 * binary that is already on PATH (override with TGREP_BINARY).
 *
 * Tool names, parameters, limits and failure behaviour match tgrep's own MCP
 * adapter, so guidance written for its pi/Codex integrations applies here.
 */
import { FIND_SCHEMA, SEARCH_SCHEMA, type SearchArgs, type ToolArgs, type ToolName } from "./args";
import {
	LEASE_HEARTBEAT_MS,
	type Outcome,
	claimLease,
	ensureServer,
	prepare,
	refreshLease,
	releaseLeases,
} from "./service";
import { runQuery } from "./query";

/** Minimal slice of omp's ExtensionContext that this extension uses. */
interface ContextSlice {
	cwd: string;
	getSystemPrompt(): string[];
	/** Identifies the session for lease files, so two sessions of one process stay distinct. */
	sessionManager: { getSessionId(): string };
	/** Tells a subagent session from the top-level one, so only the former releases on agent_end. */
	agent: { kind: "main" | "sub" };
	/** Managed timer: unref'd and auto-cleared on session_shutdown. */
	setInterval(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): Timer;
}
/** Minimal slice of omp's AgentToolResult. */
interface ToolResult {
	content: { type: "text"; text: string }[];
	details?: unknown;
	isError?: boolean;
	useless?: boolean;
	noop?: boolean;
}
interface ToolDefinitionSlice {
	name: string;
	label: string;
	description: string;
	parameters: Record<string, unknown>;
	/** Keep the tools top-level instead of parking them in the discoverable pool. */
	loadMode?: "essential" | "discoverable";
	/** Read-only searches: no approval prompt. */
	approval?: "read" | "write" | "exec";
	execute(
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: ContextSlice,
	): Promise<ToolResult>;
}
interface BeforeAgentStartEventSlice {
	systemPrompt: string[];
}
/** The terminal-settle flags of an agent_end event. */
interface AgentEndEventSlice {
	willContinue?: boolean;
	awaitingAsyncWork?: boolean;
}
interface PiSlice {
	registerTool(tool: ToolDefinitionSlice): void;
	on(event: string, handler: (event: unknown, ctx: ContextSlice) => unknown): void;
	logger?: { warn?(message: string): void };
}

const GUIDANCE = [
	"Prefer tgrep_search_code for repository content searches and tgrep_find_files for file lookup.",
	"Empty results are not errors.",
	'Use freshness: "current" to verify recent edits; indexed queries may lag filesystem changes.',
	"Use shell search only if these tools are unavailable or cannot express the query.",
	"Narrow a truncated query by path, file_types or glob.",
].join(" ");

const SEARCH_DESCRIPTION =
	"Search repository contents for symbols, references, implementations or configuration using tgrep's trigram index. " +
	"Returns repository-relative paths, line numbers and context; literal text by default, regex with literal=false.";

const FIND_DESCRIPTION =
	"Find repository files by basename or repository-relative path glob, keeping ignore rules intact. " +
	"Use **/*.rs or *.rs for Rust files.";

export default function tgrepExtension(pi: PiSlice): void {
	/** Index directories this session holds a lease on, released at shutdown. */
	const leased = new Set<string>();
	/** Heartbeat timer per leased index, cleared when the lease is released. */
	const heartbeats = new Map<string, Timer>();
	/** The omp session id, or the process id when the host reports none. */
	const sessionId = (ctx: ContextSlice): string => ctx.sessionManager.getSessionId() || String(process.pid);
	/**
	 * Claims the service for this session and keeps the lease fresh. Without the
	 * heartbeat, an exiting peer would read a live session as a crash after the TTL.
	 */
	const lease = (indexDir: string, ctx: ContextSlice): void => {
		const owner = sessionId(ctx);
		if (leased.has(indexDir)) {
			refreshLease(indexDir, owner);
			return;
		}
		claimLease(indexDir, owner);
		leased.add(indexDir);
		heartbeats.set(indexDir, ctx.setInterval(() => refreshLease(indexDir, owner), LEASE_HEARTBEAT_MS));
	};

	/**
	 * Drops this session's leases. A later query re-claims on demand, so this is
	 * safe both at shutdown and when a parked subagent's run ends.
	 */
	const release = async (ctx: ContextSlice): Promise<void> => {
		const indexDirs = [...leased];
		if (indexDirs.length === 0) return;
		for (const indexDir of indexDirs) {
			// A parked subagent outlives its run, so the heartbeat must stop now:
			// left running it would re-create the lease it just released.
			clearInterval(heartbeats.get(indexDir));
			heartbeats.delete(indexDir);
			leased.delete(indexDir);
		}
		await releaseLeases(indexDirs, sessionId(ctx));
	};

	pi.registerTool({
		name: "tgrep_search_code",
		label: "tgrep search",
		description: SEARCH_DESCRIPTION,
		parameters: SEARCH_SCHEMA,
		loadMode: "essential",
		approval: "read",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			return runTool("search_code", params, ctx, signal, lease);
		},
	});

	pi.registerTool({
		name: "tgrep_find_files",
		label: "tgrep find files",
		description: FIND_DESCRIPTION,
		parameters: FIND_SCHEMA,
		loadMode: "essential",
		approval: "read",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			return runTool("find_files", params, ctx, signal, lease);
		},
	});

	// Warm the index service so the first search is indexed rather than a scan.
	pi.on("session_start", (_event, ctx) => {
		void warm(pi, ctx, lease);
	});

	// Peers share the server, so only the last session to leave stops it.
	pi.on("session_shutdown", (_event, ctx) => release(ctx));

	// A finished subagent releases now: a kept-alive subagent is parked, not
	// shut down, so session_shutdown would not fire until the parent exits.
	pi.on("agent_end", async (event, ctx) => {
		const { willContinue, awaitingAsyncWork } = event as AgentEndEventSlice;
		if (ctx.agent.kind !== "sub" || willContinue || awaitingAsyncWork) return;
		await release(ctx);
	});

	// Handlers chain from the current base prompt; `systemPrompt` replaces it.
	pi.on("before_agent_start", (event, ctx) => {
		const { systemPrompt } = event as BeforeAgentStartEventSlice;
		const current = systemPrompt ?? ctx.getSystemPrompt();
		if (current.some(part => part.includes("tgrep_search_code"))) return undefined;
		return { systemPrompt: [...current, GUIDANCE] };
	});
}

async function warm(pi: PiSlice, ctx: ContextSlice, lease: (indexDir: string, ctx: ContextSlice) => void): Promise<void> {
	try {
		const prepared = prepare(ctx.cwd || process.cwd());
		lease(prepared.indexDir, ctx);
		await ensureServer(prepared);
	} catch (error) {
		// Prewarming is best effort: a failure only means the first query scans.
		pi.logger?.warn?.(`tgrep prewarm failed: ${error instanceof Error ? error.message : String(error)}`);
	}
}

async function runTool(
	name: ToolName,
	rawArgs: unknown,
	ctx: ContextSlice,
	signal: AbortSignal | undefined,
	lease: (indexDir: string, ctx: ContextSlice) => void,
): Promise<ToolResult> {
		const prepared = prepare(ctx.cwd || process.cwd());
	lease(prepared.indexDir, ctx);
	const { args, outcome } = await runQuery(prepared, name, rawArgs, signal);
	return {
		content: [{ type: "text", text: formatOutcome(name, args, outcome) }],
		details: outcome,
		// Zero records carry nothing the next turn can use.
		useless: outcome.records.length === 0,
	};
}

function formatOutcome(name: ToolName, args: ToolArgs, outcome: Outcome): string {
	const plural = outcome.records.length === 1 ? "" : "s";
	// A warm server whose index is still building makes tgrep scan internally,
	// so claim "indexed" only once the index is complete.
	let mode: string;
	if (outcome.search_mode === "current_scan") mode = "scan";
	else mode = outcome.index_ready ? "indexed" : "indexed or scan";
	const noun = name === "find_files" ? `file${plural}` : `record${plural}`;
	const lines = [
		outcome.records.length === 0
			? `${name === "find_files" ? "no files match" : "no matches for"} ${JSON.stringify(args.pattern)} beneath ${args.path} (${mode})`
			: `${outcome.records.length} ${noun} · ${mode}${outcome.truncated ? " · truncated" : ""}`,
	];
	const outputMode = name === "find_files" ? "files" : (args as SearchArgs).output_mode;
	if (outputMode === "files") {
		for (const record of outcome.records) lines.push(record.path);
	} else if (outputMode === "count") {
		for (const record of outcome.records) lines.push(`${record.path}: ${record.count}`);
	} else {
		for (const record of outcome.records) {
			const separator = record.kind === "context" ? "-" : ":";
			lines.push(`${record.path}${separator}${record.line}${separator}${record.text ?? ""}`);
		}
	}
	if (outcome.truncated) {
		// find_files has no file_types, glob or context rows, and files/count
		// modes never emit context rows: only content mode mentions them.
		if (name === "find_files") {
			lines.push("Output limited; narrow path or pattern.");
		} else if (outputMode === "content") {
			lines.push("Output limited; narrow path, file_types or glob. Context rows count toward max_results.");
		} else {
			lines.push("Output limited; narrow path, file_types or glob.");
		}
	}
	const warnings = outcome.warnings.trim();
	if (warnings) lines.push(`tgrep stderr: ${warnings.slice(0, 500)}`);
	return lines.join("\n");
}
