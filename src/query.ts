/**
 * One tgrep query: build argv, stream the CLI's output, and enforce the same
 * limits tgrep's MCP adapter enforces (max_results, ~48 KB of records, 30 s).
 */
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { type FindArgs, type SearchArgs, type ToolArgs, type ToolName, TgrepError, fnmatch, validateArgs } from "./args";
import { type Outcome, type OutputRecord, type Prepared, buildCommand, ensureServer, toRelative } from "./service";

const BYTE_BUDGET = 48_000;
const QUERY_TIMEOUT_MS = 30_000;
const STDERR_BUDGET = 4_000;
const PENDING_BUDGET = 1_024 * 1_024;
const NUL = "\0";

export interface QueryResult {
	args: ToolArgs;
	outcome: Outcome;
}

/** Validates arguments, keeps the index warm when asked, then runs the CLI. */
export async function runQuery(
	prepared: Prepared,
	name: ToolName,
	rawArgs: unknown,
	signal?: AbortSignal,
): Promise<QueryResult> {
	const args = validateArgs(name, rawArgs);
	if (signal?.aborted) throw new TgrepError("Search cancelled");
	// A cold or unreachable service is not an error: the query scans instead.
	const status = args.freshness === "indexed" ? await ensureServer(prepared) : null;
	const useIndex = status !== null;
	// tgrep falls back to a scan while the index is still building or its
	// hidden-file coverage is incomplete, so only trust a finished build.
	const indexReady = status !== null && status.indexing === false && status.hidden_complete === true;
	const searchMode = useIndex ? "indexed_or_scan" : "current_scan";
	const command = buildCommand(prepared, name, args, useIndex);
	const outcome = await collect(prepared, name, args, command, searchMode, indexReady, signal);
	return { args, outcome };
}

async function collect(
	prepared: Prepared,
	name: ToolName,
	args: ToolArgs,
	command: string[],
	searchMode: "indexed_or_scan" | "current_scan",
	indexReady: boolean,
	signal?: AbortSignal,
): Promise<Outcome> {
	const filesMode = name === "find_files" || (args as SearchArgs).output_mode === "files";
	const countMode = name !== "find_files" && (args as SearchArgs).output_mode === "count";
	const delimiter = filesMode ? NUL : "\n";
	const records: OutputRecord[] = [];
	let bytes = 0;
	let truncated = false;
	let pending = "";
	let warnings = "";
	let failure: Error | null = null;
	let settled = false;

	const [file, ...rest] = command;
	const child = spawn(file, rest, {
		cwd: prepared.root,
		windowsHide: true,
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "pipe"],
	});

	const push = (raw: string): void => {
		if (raw.length === 0) return;
		let record: OutputRecord | null = null;
		if (filesMode) {
			const path = toRelative(prepared.root, raw);
			if (path === null) return;
			if (name === "find_files") {
				const pattern = (args as FindArgs).pattern;
				if (!fnmatch(path, pattern) && !fnmatch(basename(path), pattern)) return;
			}
			record = { path };
		} else {
			let event: { type?: unknown; data?: Record<string, any> };
			try {
				event = JSON.parse(raw) as typeof event;
			} catch {
				return;
			}
			const data = event.data ?? {};
			const path = toRelative(prepared.root, String(data.path?.text ?? ""));
			if (path === null) return;
			if (countMode) {
				if (event.type !== "end") return;
				const count = data.stats?.matched_lines;
				if (typeof count !== "number" || count === 0) return;
				record = { path, count };
			} else {
				if (event.type !== "match" && event.type !== "context") return;
				const line = data.line_number;
				if (typeof line !== "number") return;
				record = { path, line, text: String(data.lines?.text ?? "").replace(/\r?\n$/, ""), kind: event.type };
			}
		}
		const size = Buffer.byteLength(JSON.stringify(record), "utf8");
		if (records.length >= args.max_results || bytes + size > BYTE_BUDGET) {
			truncated = true;
			return;
		}
		bytes += size;
		records.push(record);
	};

	return await new Promise<Outcome>(resolveOutcome => {
		const deadline = Date.now() + QUERY_TIMEOUT_MS;
		const kill = (): void => {
			try {
				if (process.platform === "win32" || child.pid === undefined) child.kill();
				else process.kill(-child.pid, "SIGKILL");
			} catch {
				// Already exited.
			}
		};
		let timer: ReturnType<typeof setInterval> | undefined;
		const finish = (): void => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearInterval(timer);
			signal?.removeEventListener("abort", onAbort);
			resolveOutcome({
				records,
				truncated,
				search_mode: searchMode,
				index_ready: indexReady,
				warnings,
			});
		};
		const stop = (error?: Error): void => {
			if (error !== undefined && failure === null) failure = error;
			kill();
			finish();
		};
		function onAbort(): void {
			stop(new TgrepError("Search cancelled"));
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		timer = setInterval(() => {
			if (Date.now() > deadline) stop(new TgrepError("Search timed out after 30 seconds; narrow the path"));
		}, 100);

		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			if (settled) return;
			pending += chunk;
			while (!truncated) {
				const separator = pending.indexOf(delimiter);
				if (separator === -1) break;
				const raw = pending.slice(0, separator);
				pending = pending.slice(separator + delimiter.length);
				push(raw);
			}
			if (truncated) {
				// A full result set is not a failure: stop reading and report truncated.
				stop();
				return;
			}
			if (pending.length > PENDING_BUDGET) {
				truncated = true;
				stop();
			}
		});
		child.stderr?.on("data", (chunk: string) => {
			if (warnings.length < STDERR_BUDGET) warnings += chunk.slice(0, STDERR_BUDGET - warnings.length);
		});
		child.on("error", error => stop(new TgrepError(`cannot run ${file}: ${error.message}`)));
		child.on("close", code => {
			if (settled) return;
			if (!failure && !truncated) {
				if (pending.length > 0) {
					push(pending);
					pending = "";
				}
				if (code !== 0 && code !== 1) {
					failure = new TgrepError(warnings.trim() || `tgrep exited with code ${code}`);
				}
			}
			finish();
		});
	}).then(outcome => {
		if (failure !== null) throw failure;
		return outcome;
	});
}
