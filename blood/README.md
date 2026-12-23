# AgentKit, in Blood

A Blood rewrite of [`@ouim/agentkit`](https://github.com/thezem/AgentKit):
one layer over the coding agents you're already signed in to — Claude Code,
Codex, OpenCode, Antigravity — plus a deterministic mock. Same sessions,
events, permissions, modes, interrupt-shaped lifecycle, resume and rewind
(where the provider supports it) behind one provider-neutral API.

```sh
export PATH="$HOME/.blood/bin:$PATH" BLOOD_CC=clang-18
blood test                 # mock conformance + durable store + policies (free, no CLIs)
blood build -o agentkit    # the CLI binary
./agentkit doctor          # what's installed per provider
./agentkit run codex "Add a --verbose flag to the CLI" --cwd /tmp --access auto-edit
./agentkit complete claude "Say exactly: ok"
./agentkit skills --search blood
```

## Layout (mirrors the TS repo)

| File | TS origin | What |
| --- | --- | --- |
| `contract.blood` | `capsules/shared/contract.ts` | Provider, Capabilities, TimelineItem, AgentEvent, permissions, goals, usage |
| `transcript.blood` | `src/transcript.ts` + shared `timeline.ts` | Pure transcript reducer, append/merge, paging |
| `policy.blood` | `src/policy.ts` | Access levels → native modes, categorize, policies |
| `skill_tags.blood` / `attachment_tags.blood` | `src/skill-tags.ts`, `src/attachment-tags.ts` | `$skill` tokens, `<skill-invoked>`, `<attachments>` |
| `skills.blood` | `src/skills.ts` | Discovery across every agent's folders, ranking, `$skill` expansion |
| `store.blood` | `src/store.ts` | Durable store (JSONL here, sqlite there): commit-before-show, idempotent submissions, crash recovery |
| `hub.blood` | `src/hub.ts` | MCP hub registry + import from Claude/Codex/OpenCode configs |
| `mock.blood` | `capsules/mock` | Deterministic fake provider, all capabilities on |
| `codex.blood` | `capsules/codex` | `codex app-server` JSON-RPC over stdio: streaming deltas, typed tools, in-loop permissions/questions, resume/fork/compact/rewind/goals |
| `opencode.blood` | `capsules/opencode` | `opencode run --format json` streamed over a pipe: part diffs, typed tools, `--session` resume; list/export for listing/history |
| `providers.blood` | Claude/Antigravity capsules | One-shot print mode via `std.sys.run_bytes`, JSON output parsed |
| `session.blood` | `src/session.ts` | `submit` (queue/steer/reject), inbox withdraw/reorder, goals, fork/compact/rewind |
| `kit.blood` | `src/kit.ts` | `Kit.session/resume/restore/complete/planUsage/skills/listSessions` |
| `main.blood` | `examples/doctor.ts`, `quickstart.ts` | `doctor` / `run` / `complete` / `skills` CLI |
| `conformance_tests.blood` | `test/e2e/conformance.ts` (mock parts) | Idempotent submit, restore, goals |

Blood has no async sessions, so a turn runs synchronously and returns its
events (Codex/OpenCode events stream in during the turn and are returned
as one list); permission handlers are the `ask` parameter composed with
the session `Policy`. See [PORTING.md](PORTING.md) for the honest gap list
(steer/interrupt of a live turn, OpenCode serve-mode features, MCP hub
proxying, dictation, the web harness, TS npm API surface).

Verified live against the installed CLIs: `claude` and `agy` one-shot turns;
Codex app-server turns (run, resume across processes, complete, sessions,
permission-denied file write); OpenCode run-mode turns (run, resume,
complete, sessions).

Requirements: Blood 0.0.19 (`~/.blood/bin`), Clang 16+ (`BLOOD_CC=clang-18`),
plus whichever agent CLIs you use.
