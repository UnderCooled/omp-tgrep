/**
 * Behavioural tests for the tgrep omp plugin.
 *
 * They run the real tgrep binary against a temporary fixture repository, so
 * they are skipped when tgrep is not on PATH. The fixture is removed file by
 * file: this machine forbids recursive force deletes, test cleanup included.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { TgrepError, fnmatch, resolveInside, validateArgs } from "../src/args";
import { claimLease, ensureServer, prepare, releaseLeases, serverStatus, toRelative } from "../src/service";
import { runQuery } from "../src/query";
import tgrepExtension from "../src/index";

const FIXTURE = join(tmpdir(), "omp-tgrep-fixture");
const FILES: Record<string, string> = {
	".gitignore": "ignored/\n",
	"docs/readme.md": "# readme\n",
	"src/app.ts": "const needle = 1;\nconst other = 2;\n",
	"src/nested/deep.ts": "export const NEEDLE = 3;\n",
	"src/util.ts": "function helper() {}\n",
};
const DIRS = ["src/nested", "src", "docs"];

/** A killed service releases its Windows directory handles a moment later. */
async function waitForStop(indexDir: string): Promise<boolean> {
	for (let attempt = 0; attempt < 40; attempt += 1) {
		if (!(await serverStatus(indexDir))) return true;
		Bun.sleepSync(50);
	}
	return false;
}

async function waitForStart(indexDir: string): Promise<boolean> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (await serverStatus(indexDir)) return true;
		Bun.sleepSync(100);
	}
	return false;
}

/** Waits for a session's lease file, which `warm` writes before starting the server. */
async function waitForLease(indexDir: string, owner: string): Promise<void> {
	const file = join(dirname(indexDir), "leases", `${owner}.json`);
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (existsSync(file)) return;
		Bun.sleepSync(50);
	}
	throw new Error(`lease for ${owner} did not appear`);
}

/** A throwaway repository: the shared fixture stays read-only for other tests. */
function makeRepo(name: string): string {
	const repo = join(tmpdir(), name);
	mkdirSync(repo, { recursive: true });
	writeFileSync(join(repo, "a.ts"), "const x = 1;\n");
	return repo;
}

function removeRepo(repo: string): void {
	rmSync(join(repo, "a.ts"), { force: true });
	removeDir(repo);
}

/** This machine forbids recursive force deletes, so directories go one level. */
function removeDir(dir: string): void {
	for (let attempt = 0; ; attempt += 1) {
		try {
			rmdirSync(dir);
			return;
		} catch {
			if (attempt >= 20) throw new Error(`cannot remove ${dir}`);
			Bun.sleepSync(100);
		}
	}
}

const hasTgrep = spawnSync("tgrep", ["--version"], { encoding: "utf8", windowsHide: true }).status === 0;
const it = hasTgrep ? test : test.skip;
const ROOT = resolve(import.meta.dir, "..");

beforeAll(() => {
	for (const [rel, body] of Object.entries(FILES)) {
		const abs = join(FIXTURE, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, body);
	}
});

afterAll(() => {
	for (const rel of Object.keys(FILES)) rmSync(join(FIXTURE, rel), { force: true });
	for (let attempt = 0; ; attempt += 1) {
		try {
			for (const rel of DIRS) rmdirSync(join(FIXTURE, rel));
			rmdirSync(FIXTURE);
			return;
		} catch {
			// A finishing tgrep child can hold the directory briefly on Windows.
			if (attempt >= 10) return;
			Bun.sleepSync(100);
		}
	}
});

describe("argument validation", () => {
	test("fills documented defaults", () => {
		const args = validateArgs("search_code", { pattern: "needle" });
		expect(args).toMatchObject({ pattern: "needle", path: ".", freshness: "indexed", max_results: 100, context_lines: 2, output_mode: "content", literal: true, ignore_case: false, hidden: false, file_types: [], glob: [] });
		expect(validateArgs("find_files", {}).pattern).toBe("*");
	});

	test("rejects unknown keys, wrong types and out-of-range values", () => {
		expect(() => validateArgs("search_code", { pattern: "x", nope: 1 })).toThrow(TgrepError);
		expect(() => validateArgs("search_code", { pattern: 5 })).toThrow(/Invalid type for pattern/);
		expect(() => validateArgs("search_code", { pattern: "x", max_results: 1001 })).toThrow(/Out of range/);
		expect(() => validateArgs("search_code", { pattern: "x", output_mode: "stats" })).toThrow(/Invalid value/);
		expect(() => validateArgs("search_code", { pattern: "x", glob: Array.from({ length: 101 }, () => "a") })).toThrow(/Invalid list/);
		expect(() => validateArgs("find_files", {})).not.toThrow();
	});

	test("resolves paths inside the root only", () => {
		expect(resolveInside(FIXTURE, "src")).toBe(join(FIXTURE, "src"));
		expect(() => resolveInside(FIXTURE, "../")).toThrow(/escapes the repository root/);
		expect(() => resolveInside(FIXTURE, join(FIXTURE, "missing"))).toThrow(/does not exist/);
	});

	test("matches Python fnmatchcase semantics", () => {
		expect(fnmatch("src/app.ts", "*.ts")).toBe(true);
		expect(fnmatch("src/nested/deep.ts", "src/**/*.ts")).toBe(true);
		// fnmatch has no globstar: "**/x" needs at least one directory level.
		expect(fnmatch("src/app.ts", "src/**/*.ts")).toBe(false);
		expect(fnmatch("src/app.ts", "*.rs")).toBe(false);
		expect(fnmatch("src/app.ts", "*.TS")).toBe(false);
		expect(fnmatch("a1.ts", "a?.ts")).toBe(true);
	});
});

describe("repository and service state", () => {
	test("keys the cache per (root, flags) and tolerates non-git roots", () => {
		const prepared = prepare(FIXTURE);
		expect(prepared.root).toBe(FIXTURE);
		expect(prepared.flags).toContain("--no-require-git");
		expect(prepared.indexDir).toContain("tgrep-agent");
		expect(prepared.indexDir.endsWith(join("index"))).toBe(true);
	});

	test("uses the git worktree root for a checkout", () => {
		const prepared = prepare(join(ROOT, "src"));
		expect(prepared.root).toBe(ROOT);
		expect(prepared.flags).not.toContain("--no-require-git");
	});

	test("renders absolute paths relative to the root", () => {
		expect(toRelative(FIXTURE, join(FIXTURE, "src", "app.ts"))).toBe("src/app.ts");
		expect(toRelative(FIXTURE, "src/app.ts")).toBe("src/app.ts");
		expect(toRelative(FIXTURE, join(tmpdir(), "elsewhere.ts"))).toBe(null);
	});

	it("stops the service once the last lease is released", async () => {
		const repo = makeRepo("omp-tgrep-lease");
		const prepared = prepare(repo);
		claimLease(prepared.indexDir, "lease-test");
		expect(await ensureServer(prepared, 15_000)).not.toBeNull();
		await releaseLeases([prepared.indexDir], "lease-test");
		expect(await waitForStop(prepared.indexDir)).toBe(true);
		// The kill leaves serve.json behind; a later session must still start.
		claimLease(prepared.indexDir, "lease-test");
		expect(await ensureServer(prepared, 15_000)).not.toBeNull();
		await releaseLeases([prepared.indexDir], "lease-test");
		expect(await waitForStop(prepared.indexDir)).toBe(true);
		// Windows keeps the served root locked for as long as the service lives.
		removeRepo(repo);
	}, 30_000);

	it("keeps the service while a peer lease is live", async () => {
		const repo = makeRepo("omp-tgrep-peer");
		const prepared = prepare(repo);
		claimLease(prepared.indexDir, "lease-test");
		expect(await ensureServer(prepared, 15_000)).not.toBeNull();
		const peer = join(dirname(prepared.indexDir), "leases", "peer-session.json");
		mkdirSync(dirname(peer), { recursive: true });
		writeFileSync(peer, JSON.stringify({ pid: process.ppid }));
		await releaseLeases([prepared.indexDir], "lease-test");
		expect(await serverStatus(prepared.indexDir)).not.toBeNull();
		rmSync(peer, { force: true });
		await releaseLeases([prepared.indexDir], "lease-test");
		expect(await waitForStop(prepared.indexDir)).toBe(true);
		removeRepo(repo);
	}, 30_000);

	/**
	 * Serves one canned status reply on a free port while `body` runs, so a test
	 * can point serve.json at a port that is not tgrep.
	 */
	async function withFakeServer(reply: string, body: (port: number) => Promise<void>): Promise<void> {
		const listener = createServer(socket => {
			socket.on("data", () => socket.write(reply));
		});
		const { promise: listening, resolve: listeningResolve } = Promise.withResolvers<void>();
		listener.listen(0, "127.0.0.1", listeningResolve);
		await listening;
		const address = listener.address();
		const port = typeof address === "object" && address !== null ? address.port : 0;
		try {
			await body(port);
		} finally {
			const { promise: closed, resolve: closedResolve } = Promise.withResolvers<void>();
			listener.close(() => closedResolve());
			await closed;
		}
	}

	it("ignores a server whose instance differs from serve.json", async () => {
		const repo = makeRepo("omp-tgrep-instance");
		const prepared = prepare(repo);
		mkdirSync(prepared.indexDir, { recursive: true });
		await withFakeServer('{"instance":"stranger","jsonrpc":"2.0","id":1,"result":{"num_files":1}}\n', async port => {
			writeFileSync(join(prepared.indexDir, "serve.json"), JSON.stringify({ pid: process.pid, port, instance: "ours" }));
			expect(await serverStatus(prepared.indexDir)).toBeNull();
			writeFileSync(join(prepared.indexDir, "serve.json"), JSON.stringify({ pid: process.pid, port, instance: "stranger" }));
			expect(await serverStatus(prepared.indexDir)).toEqual({ num_files: 1 });
		});
		removeRepo(repo);
	});

	it("ignores a serve.json whose recorded pid is gone", async () => {
		const repo = makeRepo("omp-tgrep-dead-pid");
		const prepared = prepare(repo);
		mkdirSync(prepared.indexDir, { recursive: true });
		const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
		await withFakeServer('{"jsonrpc":"2.0","id":1,"result":{"num_files":1}}\n', async port => {
			writeFileSync(join(prepared.indexDir, "serve.json"), JSON.stringify({ pid: dead.pid, port }));
			expect(await serverStatus(prepared.indexDir)).toBeNull();
		});
		removeRepo(repo);
	});

	it("starts a shared service and routes indexed queries through it", async () => {
		const prepared = prepare(ROOT);
		expect(await ensureServer(prepared, 15_000)).not.toBeNull();
		expect(await ensureServer(prepared, 1_000)).not.toBeNull();
		const { outcome } = await runQuery(prepared, "search_code", {
			pattern: "tgrepExtension",
			freshness: "indexed",
			context_lines: 0,
		});
		expect(outcome.search_mode).toBe("indexed_or_scan");
		expect(outcome.records.map(record => record.path)).toContain("src/index.ts");
	}, 30_000);
});

describe("search_code", () => {
	it("returns matches with relative paths and lines", async () => {
		const prepared = prepare(FIXTURE);
		const { args, outcome } = await runQuery(prepared, "search_code", { pattern: "needle", freshness: "current", context_lines: 0 });
		expect(args.pattern).toBe("needle");
		expect(outcome.truncated).toBe(false);
		expect(outcome.search_mode).toBe("current_scan");
		expect(outcome.records).toEqual([{ path: "src/app.ts", line: 1, text: "const needle = 1;", kind: "match" }]);
	});

	it("treats the pattern as a regex when literal is false and honours ignore_case", async () => {
		const prepared = prepare(FIXTURE);
		const regex = await runQuery(prepared, "search_code", { pattern: "needle\\s*=", literal: false, freshness: "current", context_lines: 0 });
		expect(regex.outcome.records.map(record => record.path)).toEqual(["src/app.ts"]);
		const insensitive = await runQuery(prepared, "search_code", { pattern: "needle", ignore_case: true, freshness: "current", context_lines: 0 });
		expect(insensitive.outcome.records.map(record => record.path).sort()).toEqual(["src/app.ts", "src/nested/deep.ts"]);
	});

	it("supports files and count output modes", async () => {
		const prepared = prepare(FIXTURE);
		const files = await runQuery(prepared, "search_code", { pattern: "needle", output_mode: "files", freshness: "current" });
		expect(files.outcome.records).toEqual([{ path: "src/app.ts" }]);
		const counts = await runQuery(prepared, "search_code", { pattern: "const", output_mode: "count", freshness: "current" });
		expect(counts.outcome.records.map(record => `${record.path}:${record.count}`).sort()).toEqual([
			"src/app.ts:2",
			"src/nested/deep.ts:1",
		]);
	});

	it("reports truncation instead of failing when max_results is reached", async () => {
		const prepared = prepare(FIXTURE);
		const { outcome } = await runQuery(prepared, "search_code", { pattern: "const", max_results: 1, freshness: "current", context_lines: 0 });
		expect(outcome.records).toHaveLength(1);
		expect(outcome.truncated).toBe(true);
	});

	it("fails on a path outside the root", async () => {
		const prepared = prepare(FIXTURE);
		await expect(runQuery(prepared, "search_code", { pattern: "needle", path: "../.." })).rejects.toThrow(/escapes the repository root/);
	});

	it("reports no matches as an empty result, not an error", async () => {
		const prepared = prepare(FIXTURE);
		const { outcome } = await runQuery(prepared, "search_code", { pattern: "absent-token", freshness: "current" });
		expect(outcome.records).toEqual([]);
		expect(outcome.truncated).toBe(false);
	});
});

describe("find_files", () => {
	it("filters by basename or path glob", async () => {
		const prepared = prepare(FIXTURE);
		const base = await runQuery(prepared, "find_files", { pattern: "*.ts", freshness: "current" });
		expect(base.outcome.records.map(record => record.path).sort()).toEqual(["src/app.ts", "src/nested/deep.ts", "src/util.ts"]);
		const nested = await runQuery(prepared, "find_files", { pattern: "src/nested/*.ts", freshness: "current" });
		expect(nested.outcome.records).toEqual([{ path: "src/nested/deep.ts" }]);
		const everything = await runQuery(prepared, "find_files", { freshness: "current" });
		expect(everything.outcome.records.map(record => record.path)).toContain("docs/readme.md");
	});
});

describe("extension wiring", () => {
	interface Registered {
		name: string;
		parameters: Record<string, unknown>;
		loadMode?: string;
		approval?: string;
		execute(
			toolCallId: string,
			params: unknown,
			signal: AbortSignal | undefined,
			onUpdate: unknown,
			ctx: { cwd: string },
		): Promise<any>;
	}
	function load() {
		const tools = new Map<string, Registered>();
		const handlers = new Map<string, (event: unknown, ctx: any) => unknown>();
		const pi = {
			registerTool(tool: any) {
				tools.set(tool.name, tool);
			},
			on(event: string, handler: (event: unknown, ctx: any) => unknown) {
				handlers.set(event, handler);
			},
			logger: { warn() {} },
		};
		tgrepExtension(pi as any);
		return { tools, handlers };
	}

	const sessionCtx = (
		cwd: string,
		sessionId = "session-test",
		kind: "main" | "sub" = "main",
	): {
		cwd: string;
		setInterval: () => void;
		sessionManager: { getSessionId(): string };
		agent: { kind: "main" | "sub" };
	} => ({
		cwd,
		setInterval() {},
		sessionManager: { getSessionId: () => sessionId },
		agent: { kind },
	});

	test("registers both top-level read-only tools", () => {
		const { tools } = load();
		expect([...tools.keys()].sort()).toEqual(["tgrep_find_files", "tgrep_search_code"]);
		for (const tool of tools.values()) {
			expect(tool.loadMode).toBe("essential");
			expect(tool.approval).toBe("read");
			expect(tool.parameters.type).toBe("object");
		}
	});

	it("executes a search through the registered tool", async () => {
		const { tools } = load();
		const result = await tools
			.get("tgrep_search_code")!
			.execute("call-1", { pattern: "needle", freshness: "current", context_lines: 0 }, undefined, undefined, sessionCtx(FIXTURE));
		expect(result.content[0].text).toContain("src/app.ts:1:const needle = 1;");
		expect(result.useless).toBe(false);
	});

	it("marks an empty result as useless and keeps it out of errors", async () => {
		const { tools } = load();
		const result = await tools
			.get("tgrep_find_files")!
			.execute("call-2", { pattern: "*.rs", freshness: "current" }, undefined, undefined, sessionCtx(FIXTURE));
		expect(result.content[0].text).toContain("no files match");
		expect(result.useless).toBe(true);
	});

	it("tailors the truncation hint to the tool and output mode", async () => {
		const { tools } = load();
		const run = async (name: string, params: Record<string, unknown>) =>
			(await tools
				.get(name)!
				.execute("call-trunc", { ...params, max_results: 1, freshness: "current" }, undefined, undefined, sessionCtx(FIXTURE)))
				.content[0].text;

		// find_files has no file_types, glob or context rows to narrow by.
		const found = await run("tgrep_find_files", { pattern: "*.ts" });
		expect(found).toContain("Output limited; narrow path or pattern.");
		expect(found).not.toContain("file_types");
		expect(found).not.toContain("Context rows");

		// Only content mode emits context rows.
		const content = await run("tgrep_search_code", { pattern: "const", context_lines: 0 });
		expect(content).toContain("Context rows count toward max_results.");
		const files = await run("tgrep_search_code", { pattern: "const", output_mode: "files" });
		expect(files).toContain("narrow path, file_types or glob.");
		expect(files).not.toContain("Context rows");
	});

	test("appends search guidance once per prompt", async () => {
		const { handlers } = load();
		const handler = handlers.get("before_agent_start")!;
		const first = (await handler({ systemPrompt: ["base"] }, { getSystemPrompt: () => ["other"] })) as { systemPrompt: string[] };
		expect(first.systemPrompt[0]).toBe("base");
		expect(first.systemPrompt[1]).toContain("tgrep_search_code");
		expect(await handler({ systemPrompt: first.systemPrompt }, { getSystemPrompt: () => [] })).toBeUndefined();
	});

	it("prewarms on session start without throwing", async () => {
		const { handlers } = load();
		expect(handlers.has("session_start")).toBe(true);
		await handlers.get("session_start")!({}, sessionCtx(ROOT));
	});

	it("stops its service when the session shuts down", async () => {
		const { handlers } = load();
		expect(handlers.has("session_shutdown")).toBe(true);
		const repo = makeRepo("omp-tgrep-shutdown");
		const prepared = prepare(repo);
		await handlers.get("session_start")!({}, sessionCtx(repo));
		expect(await waitForStart(prepared.indexDir)).toBe(true);
		await handlers.get("session_shutdown")!({}, sessionCtx(repo));
		expect(await waitForStop(prepared.indexDir)).toBe(true);
		removeRepo(repo);
	}, 30_000);

	it("releases a finished subagent's lease and stops its server", async () => {
		const { handlers } = load();
		const repo = makeRepo("omp-tgrep-subagent-end");
		const prepared = prepare(repo);
		const ctx = sessionCtx(repo, "sub-session", "sub");
		await handlers.get("session_start")!({}, ctx);
		expect(await waitForStart(prepared.indexDir)).toBe(true);
		await waitForLease(prepared.indexDir, "sub-session");
		await handlers.get("agent_end")!({ type: "agent_end" }, ctx);
		expect(await waitForStop(prepared.indexDir)).toBe(true);
		expect(existsSync(join(dirname(prepared.indexDir), "leases", "sub-session.json"))).toBe(false);
		const { pid } = JSON.parse(readFileSync(join(prepared.indexDir, "serve.json"), "utf8")) as { pid?: number };
		if (typeof pid !== "number") throw new Error("serve.json has no pid");
		expect(() => process.kill(pid, 0)).toThrow();
		removeRepo(repo);
	}, 30_000);

	it("releases a failed subagent's lease too", async () => {
		const { handlers } = load();
		const repo = makeRepo("omp-tgrep-subagent-failed");
		const prepared = prepare(repo);
		const ctx = sessionCtx(repo, "sub-session", "sub");
		await handlers.get("session_start")!({}, ctx);
		expect(await waitForStart(prepared.indexDir)).toBe(true);
		await waitForLease(prepared.indexDir, "sub-session");
		await handlers.get("agent_end")!({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error" }] }, ctx);
		expect(await waitForStop(prepared.indexDir)).toBe(true);
		expect(existsSync(join(dirname(prepared.indexDir), "leases", "sub-session.json"))).toBe(false);
		removeRepo(repo);
	}, 30_000);

	it("keeps a subagent's lease while its run continues", async () => {
		const { handlers } = load();
		const repo = makeRepo("omp-tgrep-subagent-continue");
		const prepared = prepare(repo);
		const ctx = sessionCtx(repo, "sub-session", "sub");
		await handlers.get("session_start")!({}, ctx);
		expect(await waitForStart(prepared.indexDir)).toBe(true);
		await waitForLease(prepared.indexDir, "sub-session");
		await handlers.get("agent_end")!({ type: "agent_end", willContinue: true }, ctx);
		expect(await serverStatus(prepared.indexDir)).not.toBeNull();
		await handlers.get("session_shutdown")!({}, ctx);
		expect(await waitForStop(prepared.indexDir)).toBe(true);
		removeRepo(repo);
	}, 30_000);

	it("keeps the main session's lease on agent_end", async () => {
		const { handlers } = load();
		const repo = makeRepo("omp-tgrep-main-end");
		const prepared = prepare(repo);
		const ctx = sessionCtx(repo, "main-session");
		await handlers.get("session_start")!({}, ctx);
		expect(await waitForStart(prepared.indexDir)).toBe(true);
		await handlers.get("agent_end")!({ type: "agent_end" }, ctx);
		expect(await serverStatus(prepared.indexDir)).not.toBeNull();
		await handlers.get("session_shutdown")!({}, ctx);
		expect(await waitForStop(prepared.indexDir)).toBe(true);
		removeRepo(repo);
	}, 30_000);

	it("releases only its own session's index on shutdown", async () => {
		const first = load();
		const second = load();
		const repoA = makeRepo("omp-tgrep-session-a");
		const repoB = makeRepo("omp-tgrep-session-b");
		const preparedA = prepare(repoA);
		const preparedB = prepare(repoB);
		await first.handlers.get("session_start")!({}, sessionCtx(repoA));
		await second.handlers.get("session_start")!({}, sessionCtx(repoB));
		expect(await waitForStart(preparedA.indexDir)).toBe(true);
		expect(await waitForStart(preparedB.indexDir)).toBe(true);
		await first.handlers.get("session_shutdown")!({}, sessionCtx(repoA));
		expect(await waitForStop(preparedA.indexDir)).toBe(true);
		expect(await serverStatus(preparedB.indexDir)).not.toBeNull();
		await second.handlers.get("session_shutdown")!({}, sessionCtx(repoB));
		expect(await waitForStop(preparedB.indexDir)).toBe(true);
		removeRepo(repoA);
		removeRepo(repoB);
	}, 30_000);

	it("keeps the service while a same-repo peer session lives", async () => {
		const first = load();
		const second = load();
		const repo = makeRepo("omp-tgrep-peer-session");
		const prepared = prepare(repo);
		await first.handlers.get("session_start")!({}, sessionCtx(repo, "session-a"));
		await second.handlers.get("session_start")!({}, sessionCtx(repo, "session-b"));
		await waitForLease(prepared.indexDir, "session-a");
		await waitForLease(prepared.indexDir, "session-b");
		expect(await waitForStart(prepared.indexDir)).toBe(true);
		await first.handlers.get("session_shutdown")!({}, sessionCtx(repo, "session-a"));
		expect(await serverStatus(prepared.indexDir)).not.toBeNull();
		await second.handlers.get("session_shutdown")!({}, sessionCtx(repo, "session-b"));
		expect(await waitForStop(prepared.indexDir)).toBe(true);
		removeRepo(repo);
	}, 30_000);
});
