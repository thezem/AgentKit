# Porting notes — what differs from the TS AgentKit, and why

The original is a TypeScript library (`@ouim/agentkit`) with long-lived
streaming clients per provider. This port is a Blood package with a CLI.
Behavior that is provider-neutral (transcript, policy, skills, tags, durable
store semantics, mock) is ported faithfully and test-covered. Where Blood's
stdlib has no equivalent of the TS machinery, the strongest cheap
substitute was chosen and the capability flags say so.

## Architecture differences

- **Turns are synchronous.** TS sessions stream events to subscribers while
  a turn runs. Blood turns run to completion and return the event list
  (`RunResult.events`). There is no live `session.on(...)` stream, no
  interrupt mid-turn, and no true steer into a running turn — `submit`
  implements queue/steer-fallback/reject, and steer degrades to queue.
- **Permission handlers are values, not closures.** TS `policies` are
  handler functions; Blood closures cannot be stored in fields, so a
  `Policy` enum + `decide()` replaces them, and the UI callback is the
  `ask` parameter of `submit`/`run`. Precedence is identical:
  policy first, handler for questions/pending.
- **Codex and OpenCode are streaming capsules; Claude and Antigravity are
  one-shot.** `std.sys.spawn_io`/`IoChild` (writable stdin, readable stdout
  with timeouts, wait/kill) drives both:
  - Codex: `codex app-server` JSON-RPC 2.0 over stdio, ported from
    `capsules/codex` (throwaway server per operation; thread ids are the
    durable handles). Streaming text/reasoning deltas, typed tool calls,
    in-loop permission and `requestUserInput` answers via policy+`ask`,
    resume/fork/compact/rewind/archive/list/history/goals/plan-usage/
    catalog/fast-tier all work. Servers are closed gracefully (stdin EOF,
    then abort) because Codex's app-server daemonizes out of its process
    group and otherwise keeps holding the thread writer lock. Still out:
    live steer/interrupt (synchronous turns), the TS capsule's goal-turn
    handoff while no turn is live.
  - OpenCode: `opencode run --format json` over a pipe (not the TS
    capsule's `opencode serve` + HTTP/SSE client). Part events stream
    live: text/reasoning suffix diffs, typed tool calls from part state,
    step-finish usage. `--session` gives resume, `--agent` modes,
    `--model`, `-f` images, `--auto` only for an allow-all policy;
    `opencode session list/export` back listing and history, and
    `complete` runs `--archived`. Still out vs serve mode: mid-turn
    permission/question round-trips, steer, fork, compact, rewind, goals,
    slash commands, system-prompt append, live catalogs.
  - Claude Code: `claude -p --output-format json` (unchanged; skipped by
    request — no Claude SDK-protocol replication, no dictation).
  - Antigravity: `agy --print=… --output-format stream-json` (the TS
    capsule already worked this way; its models/usage parsers are ported;
    still one-shot capture, not live streaming).
  Capability flags reflect exactly this.
- **Durable store is JSONL, not sqlite.** Same contract: commit-before-show,
  intent/outcome submissions, idempotent `requestId`, pid single-writer,
  recovery marks dead runs `interrupted` and never re-sends. Tool-call
  replay in `load_transcript` is lossy (name only); text/reasoning/notice
  items replay exactly.
- **MCP hub is the registry half.** Server configs, toggles, native-tool
  definitions, and import from `~/.claude.json` / `~/.codex/config.toml` /
  OpenCode config are ported (incl. `splitCommand` and the Codex TOML
  reader). The TS hub's live loopback proxy (one upstream connection per
  server, secret URL per session, per-provider exclusivity enforcement
  inside each CLI) is **not** implemented; `hub_servers` ride on the
  Session record for when it is.
- **Goals:** mock goal lifecycle (rounds, stall-block, budget-limit) is
  ported and stepped synchronously after each completed turn instead of
  drive-by-turns in the background. Codex goals go through
  `thread/goal/*` (set/get/clear/pause/resume, notifications during
  turns); background goal turns only progress while one of our turns is
  live, since no app-server is held open between turns.
- **Skills:** filesystem discovery, dedupe/ranking, frontmatter parsing,
  and `$skill` in-place expansion are ported. Providers' native skill
  listings (`skills/list`, `commands()`) are not merged in for the
  one-shot capsules have no such call, so `visibleTo` comes from the folder rules only, and
  Codex gets the tag form instead of a native skill item (its
  `skills/list` RPC exists but is unused).
  Byte offsets replace JS UTF-16 offsets in token ranges.
- **Not ported:** the web harness example (`examples/web`, `harness-server`
  HTTP+SSE), dictation (`transcribe*`, Claude voice websocket), plan-usage
  for Claude/Codex (only mock + Antigravity `agy usage`), image attachments
  into real CLIs (the `<attachments>` tag still rides in the text),
  structured output beyond Antigravity's `--json-schema`, and the npm
  package surface (`@ouim/agentkit/capsules/*` subpath exports). The Blood
  API mirrors the names (`Kit`, `Session.submit`, `reduce_transcript`,
  `discover_skills`, …) but consumers import Blood modules, not npm.

## Verified

- `blood test`: 12 tests — transcript reducer, policies, skill/attachment
  tags, skills scoring/frontmatter, hub `splitCommand` + Codex TOML,
  store round-trip + crash recovery, JSON scanners + `agy` parsers,
  mock echo/directives, session submit idempotency + restore, mock goals.
- Live turns through the built CLI: Codex app-server `run` (new thread +
  resume on the same store key), `complete codex`, `sessions codex`, and a
  supervised file-write turn correctly DECLINED (no file created);
  OpenCode `run` + resume, `complete opencode`, `sessions opencode`;
  one-shot `complete` on claude and antigravity; durable store persisted
  session + submission + events for both.
- `blood check` clean. `blood lint` reports warnings only (mostly
  `needless_clone` advice from defensive `.clone()` calls and
  `empty_catch_swallow` in best-effort store saves); no lint errors.

## Benchmarks vs the TS original (mock provider, same machine)

In-process (`agentkit bench` here vs `bench.ts` in the TS repo; TS mock
`tokenDelayMs: 0`, Blood mock has no delays). Millisecond per op:

| Workload | Blood | TS (node) | |
| --- | --- | --- | --- |
| `providers()` (cached probes) | 22.6 | 16.1 | first call probes 4 CLIs (~450 ms Blood vs ~320 ms TS), then cached |
| `catalog(mock)` | 0.0003 | 0.017 | trivial either way |
| `session.run("hello world")` | 0.31 | 4.4 | ~14× — TS pays async emitter + timer per word |
| `skills(cwd)` | 2.1 | 51 | Blood caches by cwd for the Kit's lifetime; TS rescans/home-scans each call as measured |
| `searchSkills(blood)` | 0.63 | 1.44 | |

Cold start, one-shot process + one mock turn, median of 15: **Blood 43 ms
(binary) vs TS 625 ms (node + module graph)**.

Caveats: Blood turns are synchronous whole-turn returns where TS streams
(the TS numbers exclude its default 15 ms/word mock pacing), the skills
bench cwd differs (/tmp here, repo there; home roots dominate both), and
these are compute numbers — real provider turns are dominated by the
model, not either host.
