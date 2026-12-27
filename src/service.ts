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
 * Sessions share one server, so it outlives any single session. Each process
 * holds a lease file in <key>/leases/ and the last one to leave stops the
 * server: on Windows the served root stays locked while a server is alive.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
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

/** How often a live session refreshes its lease. */
export const LEASE_HEARTBEAT_MS = 30_000;
/** A lease this old belongs to a session that died without cleaning up. */
const LEASE_TTL_MS = 10 * 60_000;

function leaseDir(indexDir: string): string {
	return join(dirname(indexDir), "leases");
}

function leaseFile(indexDir: string, owner: string): string {
	return join(leaseDir(indexDir), `${owner}.json`);
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Records that this session uses the service, so a peer exiting does not stop
 * it. The file name is the session id (two sessions of one process stay
 * distinct); its body records the pid, so a process that died is cleaned up
 * at once instead of after the TTL.
 */
export function claimLease(indexDir: string, owner: string): void {
	try {
		mkdirSync(leaseDir(indexDir), { recursive: true });
		writeFileSync(leaseFile(indexDir, owner), JSON.stringify({ pid: process.pid }));
	} catch {
		// Unwritable state directory: the server then simply outlives us.
	}
}

/** Refreshes the lease so an exiting peer does not read it as a crash. */
export function refreshLease(indexDir: string, owner: string): void {
	const now = new Date();
	try {
		utimesSync(leaseFile(indexDir, owner), now, now);
	} catch {
		claimLease(indexDir, owner);
	}
}

/** True when another live session holds a lease on this index. */
function leasedByPeer(indexDir: string, owner: string): boolean {
	const dir = leaseDir(indexDir);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return false;
	}
	const now = Date.now();
	let live = false;
	for (const name of names) {
		if (!name.endsWith(".json") || name === `${owner}.json`) continue;
		const file = join(dir, name);
		let mtimeMs: number;
		try {
			mtimeMs = statSync(file).mtimeMs;
		} catch {
			continue;
		}
		if (now - mtimeMs >= LEASE_TTL_MS) {
			rmSync(file, { force: true });
			continue;
		}
		// The pid separates a session whose process died from one that merely
		// stopped heartbeating; two sessions of one process share the pid.
		let pid: unknown;
		try {
			const lease: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (lease !== null && typeof lease === "object" && "pid" in lease) pid = lease.pid;
		} catch {
			// An unreadable or legacy lease is judged by its heartbeat alone.
		}
		if (typeof pid === "number" && !pidAlive(pid)) {
			rmSync(file, { force: true });
			continue;
		}
		live = true;
	}
	return live;
}

/**
 * Drops this session's leases and stops the service for every index no peer
 * still holds. tgrep pins the served root with a handle that denies deletion
 * on Windows, so leaving the server behind keeps the project folder locked.
 */
export async function releaseLeases(indexDirs: Iterable<string>, owner: string): Promise<void> {
	for (const indexDir of indexDirs) {
		try {
			unlinkSync(leaseFile(indexDir, owner));
		} catch {
			// No lease of ours: nothing to release.
		}
		if (leasedByPeer(indexDir, owner)) continue;
		// Kill only a server that answers on the recorded port with the recorded
		// instance: serve.json outlives a kill, and its pid may since belong to an
		// unrelated process.
		if (await serverStatus(indexDir)) stopServer(indexDir);
	}
}

/** The running server's serve.json, or empty fields when it is absent or corrupt. */
function serveInfo(indexDir: string): { pid?: number; port?: number; instance?: string; authorization?: string } {
	try {
		const info = JSON.parse(readFileSync(join(indexDir, "serve.json"), "utf8")) as {
			pid?: unknown;
			port?: unknown;
			instance?: unknown;
			authorization?: unknown;
		};
		return {
			pid: typeof info.pid === "number" ? info.pid : undefined,
			port: typeof info.port === "number" ? info.port : undefined,
			instance: typeof info.instance === "string" ? info.instance : undefined,
			// tgrep 1.3.4+ rejects every request without the token it wrote here.
			authorization: typeof info.authorization === "string" ? info.authorization : undefined,
		};
	} catch {
		return {};
	}
}

/**
 * Terminates the service recorded in serve.json. Windows turns SIGTERM into
 * TerminateProcess, so serve.json is left behind; it is ignored by
 * serverStatus (nothing answers) and overwritten by the next start.
 *
 * `taskkill /T /F` is used on Windows because a `tgrep` on PATH is often a
 * launcher shim that spawns the real server, and a graceful SIGTERM can leave
 * the tree alive while its listening socket is already closed — the exact
 * state that keeps the served root locked after a subagent exits.
 */
export function stopServer(indexDir: string): void {
	const { pid } = serveInfo(indexDir);
	if (pid === undefined) return;
	if (process.platform === "win32") {
		const killed = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
			stdio: "ignore",
			windowsHide: true,
		});
		if (!killed.error && killed.status === 0) return;
		// taskkill missing or refused: fall back to the signal below.
	}
	try {
		process.kill(pid);
	} catch {
		// Already gone.
	}
}

/** The running server's /status reply, or null when none is answering. */
export function serverStatus(indexDir: string, timeoutMs = 300): Promise<Record<string, unknown> | null> {
	const { pid, port, instance, authorization } = serveInfo(indexDir);
	if (port === undefined) return Promise.resolve(null);
	// A stale record can outlive its server; never query or kill a reused port.
	if (pid !== undefined && !pidAlive(pid)) return Promise.resolve(null);
	const { promise, resolve: resolveStatus } = Promise.withResolvers<Record<string, unknown> | null>();
	const socket = connect({ host: "127.0.0.1", port, timeout: timeoutMs });
	let buffer = "";
	let settled = false;
	const finish = (value: Record<string, unknown> | null): void => {
		if (settled) return;
		settled = true;
		socket.destroy();
		resolveStatus(value);
	};
	socket.setTimeout(timeoutMs, () => finish(null));
	socket.on("error", () => finish(null));
	socket.on("close", () => finish(null));
	socket.on("connect", () => {
		const request: Record<string, unknown> = { jsonrpc: "2.0", id: 1, method: "status" };
		if (authorization !== undefined) request.authorization = authorization;
		socket.write(`${JSON.stringify(request)}\n`);
	});
	socket.on("data", chunk => {
		buffer += chunk.toString("utf8");
		const newline = buffer.indexOf("\n");
		if (newline === -1) {
			if (buffer.length > 65_536) finish(null);
			return;
		}
		try {
			const reply = JSON.parse(buffer.slice(0, newline)) as {
				jsonrpc?: unknown;
				id?: unknown;
				instance?: unknown;
				result?: Record<string, unknown>;
			};
			if (reply.jsonrpc === "2.0" && reply.id === 1 && typeof reply.result?.num_files === "number") {
				// tgrep stamps every reply with the instance that wrote
				// serve.json; a mismatch means the port was reused.
				if (instance !== undefined && reply.instance !== instance) {
					finish(null);
					return;
				}
				finish(reply.result as Record<string, unknown>);
				return;
			}
		} catch {
			// Fall through: an unparsable reply means this port is not our server.
		}
		finish(null);
	});
	return promise;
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
					// Never the served root: a process's cwd locks that folder on
					// Windows for as long as the server lives. The root is an argument.
					cwd: dirname(prepared.indexDir),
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
