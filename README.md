# omp-tgrep

tgrep's indexed code search as two omp tools, written in TypeScript for the Bun
ecosystem. No Python, no MCP bridge: the tools drive the `tgrep` binary that is
already on your PATH.

The tool names, parameters, limits and failure behaviour match tgrep's own MCP
adapter (the `search_code` / `find_files` tools of the pi and Codex
integrations), so guidance written for those applies here unchanged.

## What you get

| Tool | Purpose |
| --- | --- |
| `tgrep_search_code` | Search repository contents; returns relative paths, line numbers and context. |
| `tgrep_find_files` | Find files by basename or repository-relative path glob, keeping ignore rules. |

On session start the plugin warms the per-repository index service, and each
agent turn gets a short guidance block appended to the system prompt so the
model reaches for these tools instead of a shell grep.

## Requirements

- `tgrep` on PATH (`tgrep --version` must work). Override with `TGREP_BINARY`.
- Optional: `TGREP_INDEX_FLAGS` for extra index flags, e.g.
  `TGREP_INDEX_FLAGS="--max-filesize 8M"`.

## Install

As a user-scoped plugin (linked into `~/.omp/plugins`):

```bash
omp plugin install /path/to/omp-tgrep
```

Project-scoped, or for a one-off session:

```bash
omp plugin install --scope project /path/to/omp-tgrep
omp -e /path/to/omp-tgrep/src/index.ts
```

Restart omp (or `/reload`) after installing. The plugin registers no built-in
tool and overrides nothing.

## Behaviour

- `freshness: "indexed"` (default) queries the warm service; results may lag
  filesystem changes. `freshness: "current"` rescans the filesystem, which is
  what you want after an edit.
- `path` must stay beneath the repository root. Symlinks are resolved first, so
  a link pointing outside the root is refused.
- `max_results` is 1-1000 (default 100) and counts context rows too. Output is
  additionally capped at roughly 48 KB of records; a truncated result says so.
- `file_types` and `glob` accept at most 100 entries.
- `find_files` filters the normally searchable file list with a
  case-sensitive `fnmatch` glob (like the reference implementation): `*`
  matches any run including `/`, so `**/*.rs` needs at least one directory
  level and never re-includes ignored files.
- No match is a successful, empty result - not an error. Invalid arguments and
  unreadable paths are errors.
- Queries time out after 30 seconds; cancelling kills the CLI child.
- The response reports the mode: `indexed` when the warm service answered from
  a finished index, `indexed or scan` while that index is still building (tgrep
  falls back to scanning internally and says so on its own stderr line), and
  `scan` when the filesystem was searched directly.

## Service state

One indexed service is kept per (repository root, index flags):

```text
<cache>/tgrep-agent/<key>/index/      index, serve.json, serve.lock
<cache>/tgrep-agent/<key>/leases/     one lease per live omp session
<cache>/tgrep-agent/<key>/serve.log   server diagnostics
```

`<cache>` is `$XDG_CACHE_HOME`, `%LOCALAPPDATA%` on Windows, else `~/.cache`.
This plugin keeps its own cache key: a pi or Codex install of the same
repository runs a separate service.

Concurrent sessions share one server, so it outlives any single session. Each
session writes a lease named by its omp session id (a parent session and its
subagents are distinct), refreshes it every 30 s, and removes it on
`session_shutdown`; the last lease to go stops the server. A subagent also
releases its lease when its run ends, successfully or with an error
(`agent_end` without a continuation), because a kept-alive subagent is parked
rather than shut down and would otherwise hold the lease until the parent
exits. A live peer's lease keeps an exiting session from taking its index, and
a lease older than 10 minutes is treated as a crash and cleaned up.

A `serve.json` whose recorded pid is gone, or whose `instance` does not match
the server answering on its port, is treated as absent: a stale record left by
a killed server must not direct a query or a shutdown at a reused port.

Stopping the server matters on Windows: `tgrep serve` pins the repository root
with a directory handle that denies deletion, so a server left running keeps
the project folder locked. Its working directory is the state directory for
the same reason. The next session rebuilds the index, which is why the service
is kept alive across a session switch but not across exits.

## Development

```bash
bun install      # typescript + @types/bun, for type checking
bun test
bun run typecheck
```

The tests run the real `tgrep` binary against a temporary fixture repository
and are skipped when `tgrep` is not on PATH. `tsconfig.json` covers `src` and
`test`; omp's TypeScript language server reads that same file, so editor and
CLI diagnostics agree.
