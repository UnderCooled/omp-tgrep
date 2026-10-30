/**
 * Repository resolution and the shared tgrep service.
 *
 * One indexed service is kept warm per (repository root, index flags), in the
 * same on-disk layout tgrep's own agent integration uses:
 *
 *   <cache>/tgrep-agent/<key>/index/       index, serve.json, serve.lock
 *   <cache>/tgrep-agent/<key>/serve.log    server diagnostics
 *
 * <cache> is $XDG_CACHE_HOME, %LOCALAPPDATA% on Windows, else ~/.cache. The
 * key is this plugin's own hash of (root, flags): an omp install and a pi or
 * Codex install of the same repository keep separate services.
 *
 * The server intentionally outlives the session (as in tgrep's integration), so
 * later sessions reuse the index instead of rebuilding it.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type SearchArgs, type ToolArgs, type ToolName, TgrepError, resolveInside } from "./args";

/** Resolved per-repository state used by every query. */
export interface Prepared {
	root: string;
	indexDir: string;
	flags: string[];
	binary: string;
}

export interface Outcome {
	records: OutputRecord[];
	truncated: boolean;
	search_mode: "indexed_or_scan" | "current_scan";
	/** The warm index is fully built; tgrep answers from it instead of scanning. */
	index_ready: boolean;
	warnings: string;
}

/** One output record: a match/context row, a file path, or a per-file count. */
export interface OutputRecord {
	path: string;
	line?: number;
	text?: string;
	kind?: "match" | "context";
	count?: number;
}

const START_WAIT_MS = 1_500;
const START_POLL_MS = 50;

/** `tgrep` from PATH unless TGREP_BINARY points at a specific executable. */
export function tgrepBinary(): string {
	return process.env.TGREP_BINARY?.trim() || "tgrep";
}

/** Extra `tgrep serve` / query flags, e.g. TGREP_INDEX_FLAGS="--max-filesize 8M". */
export function indexFlags(): string[] {
	return (process.env.TGREP_INDEX_FLAGS ?? "").split(/\s+/).filter(flag => flag.length > 0);
}

function cacheRoot(): string {
	const xdg = process.env.XDG_CACHE_HOME?.trim();
	if (xdg) return xdg;
	if (process.platform === "win32") {
		const local = process.env.LOCALAPPDATA?.trim();
		if (local) return local;
	}
	return join(homedir(), ".cache");
}

/** `git -C <path> rev-parse --show-toplevel`, or null outside a work tree. */
function gitRoot(path: string): string | null {
	try {
		const result = spawnSync("git", ["-C", path, "rev-parse", "--show-toplevel"], {
			encoding: "utf8",
			timeout: 3_000,
			windowsHide: true,
		});
		if (result.status !== 0) return null;
		const top = (result.stdout ?? "").trim();
		if (!top) return null;
		return resolve(top);
	} catch {
		return null;
	}
}

/** Worktree root for `cwd`, or `cwd` itself outside Git. */
export function prepare(cwd: string): Prepared {
	let start: string;
	try {
		// Resolve symlinks so path containment compares like with like.
		start = realpathSync(resolve(cwd));
	} catch {
		throw new TgrepError(`Invalid working directory: ${cwd}`);
	}
	const worktree = gitRoot(start);
	const root = worktree ?? start;
	const flags = indexFlags();
	// Plain directories need this so the managed .gitignore exclusion still applies.
	if (!flags.includes("--no-require-git") && worktree === null) flags.push("--no-require-git");
	const key = createHash("sha256").update(JSON.stringify([root, flags])).digest("hex").slice(0, 24);
	return {
		root,
		indexDir: join(cacheRoot(), "tgrep-agent", key, "index"),
		flags,
		binary: tgrepBinary(),
	};
}

/** The running server's /status reply, or null when none is answering. */
export function serverStatus(indexDir: string, timeoutMs = 300): Promise<Record<string, unknown> | null> {
	let port: number | undefined;
	try {
		const info = JSON.parse(readFileSync(join(indexDir, "serve.json"), "utf8")) as { port?: unknown };
		if (typeof info.port === "number") port = info.port;
	} catch {
		return Promise.resolve(null);
	}
	if (port === undefined) return Promise.resolve(null);
	return new Promise(resolveStatus => {
		const socket = connect({ host: "127.0.0.1", port, timeout: timeoutMs });
		let buffer = "";
		let settled = false;
		const finish = (value: Record<string, unknown> | null) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolveStatus(value);
		};
		socket.setTimeout(timeoutMs, () => finish(null));
		socket.on("error", () => finish(null));
		socket.on("close", () => finish(null));
		socket.on("connect", () => socket.write('{"jsonrpc":"2.0","id":1,"method":"status"}\n'));
		socket.on("data", chunk => {
			buffer += chunk.toString("utf8");
			const newline = buffer.indexOf("\n");
			if (newline === -1) {
				if (buffer.length > 65_536) finish(null);
				return;
			}
			try {
				const reply = JSON.parse(buffer.slice(0, newline)) as { jsonrpc?: unknown; id?: unknown; result?: unknown };
				const result = reply.result as { num_files?: unknown } | undefined;
				if (reply.jsonrpc === "2.0" && reply.id === 1 && typeof result?.num_files === "number") {
					finish(reply.result as Record<string, unknown>);
					return;
				}
			} catch {
				// Fall through: an unparsable reply means this port is not our server.
			}
			finish(null);
		});
	});
}

const starting = new Map<string, Promise<void>>();

/**
 * Ensures an indexed service answers for this index directory, waiting up to
 * `waitMs` for a cold start. Returns its /status reply, or null when nothing
 * answers — not fatal, the query scans instead.
 */
export async function ensureServer(
	prepared: Prepared,
	waitMs = START_WAIT_MS,
): Promise<Record<string, unknown> | null> {
	const answered = await serverStatus(prepared.indexDir);
	if (answered) return answered;
	let inflight = starting.get(prepared.indexDir);
	if (!inflight) {
		inflight = spawnServer(prepared);
		starting.set(prepared.indexDir, inflight);
		void inflight.finally(() => starting.delete(prepared.indexDir));
	}
	const deadline = Date.now() + waitMs;
	for (;;) {
		const status = await serverStatus(prepared.indexDir);
		if (status) return status;
		if (Date.now() >= deadline) return null;
		await new Promise(done => setTimeout(done, START_POLL_MS));
	}
}

/**
 * Starts `tgrep serve` detached with its output appended to serve.log.
 * Competing starts are settled by tgrep's own serve.lock; the loser exits.
 */
function spawnServer(prepared: Prepared): Promise<void> {
	return new Promise(resolveStart => {
		let log: number | undefined;
		try {
			mkdirSync(prepared.indexDir, { recursive: true });
			log = openSync(join(dirname(prepared.indexDir), "serve.log"), "a");
			const child = spawn(
				prepared.binary,
				["serve", prepared.root, "--index-path", prepared.indexDir, ...prepared.flags],
				{
					cwd: prepared.root,
					detached: true,
					windowsHide: true,
					stdio: ["ignore", log, log],
				},
			);
			child.on("error", () => undefined);
			child.unref();
		} catch {
			// Missing binary or unwritable state directory; queries still scan.
		} finally {
			if (log !== undefined) closeSync(log);
			resolveStart();
		}
	});
}

/** Renders an absolute path as a repository-relative, slash-separated one. */
export function toRelative(root: string, path: string): string | null {
	if (!path) return null;
	const absolute = isAbsolute(path) ? path : resolve(root, path);
	const rel = relative(root, absolute);
	if (rel === "") return ".";
	if (rel.startsWith("..") || isAbsolute(rel)) return null;
	return rel.split(sep).join("/");
}

/** Builds the `tgrep` argv for one query, mirroring tgrep's MCP adapter. */
export function buildCommand(prepared: Prepared, name: ToolName, args: ToolArgs, useIndex: boolean): string[] {
	const target = resolveInside(prepared.root, args.path);
	const command = [prepared.binary, "--index-path", prepared.indexDir, ...prepared.flags, "--color", "never"];
	if (!useIndex) command.push("--no-index");
	if (args.hidden) command.push("--hidden");
	if (name === "find_files") {
		command.push("--files", "--null", target);
		return command;
	}
	const search = args as SearchArgs;
	if (search.literal) command.push("-F");
	if (search.ignore_case) command.push("-i");
	for (const fileType of search.file_types) command.push(`--type=${fileType}`);
	for (const glob of search.glob) command.push(`--glob=${glob}`);
	if (search.output_mode === "content") command.push("--json", "-C", String(search.context_lines));
	else if (search.output_mode === "files") command.push("-l", "--null");
	else command.push("--json", "-C", "0");
	command.push("--", search.pattern, target);
	return command;
}
