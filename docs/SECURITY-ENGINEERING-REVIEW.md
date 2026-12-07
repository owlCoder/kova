# Security and Engineering Audit Report — Kova

> **Scope & Disclaimer:** Internal engineering review for the Kova VS Code extension repository. This document does not claim an absolute security guarantee. Detailed exploit steps for any unresolved or open findings must not be published in public repositories.

## 1. Git State and Worktree Status

- **Initial branch / commit:** `fix/security-hardening` (branched from baseline `49aaaed27ce9069cd8e40e650337e3d42bc09d55`)
- **Final branch / commit:** `fix/security-hardening` / `e5d2b8bf707a96e5fae90788a40e80489657ba1b` (`e5d2b8b`)
- **Worktree status:** `dirty` — `?? docs/SECURITY-ENGINEERING-REVIEW.md` (plus any uncommitted local working-tree changes outside the committed history)

## 2. Findings Table

| ID                     | Severity | Status                              | Root Cause                                                                                                                                                                                                                         | Affected Files / Lines                                                                                                                                             | Implementation & Regression Test                                                                                                                                                                                   |
| :--------------------- | :------- | :---------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SEC-TOOL-ARGS`        | `High`   | `Confirmed and fixed`               | Tool argument validation required stricter schema/input hardening before execution                                                                                                                                                 | Tool argument validation modules (commit `e9737a0` — `Harden tool argument validation`)                                                                            | Hardened tool argument validation in commit `e9737a0`; verified across Vitest unit/agent test suite (`npm run check`)                                                                                              |
| `SEC-FS-RACE`          | `High`   | `Confirmed and fixed`               | Workspace file write paths required hardening against filesystem race conditions                                                                                                                                                   | Workspace write implementation in runtime/core (commit `44ba201` — `Harden workspace writes against filesystem races`)                                             | Hardened workspace writes against filesystem races in commit `44ba201`; verified via workspace agent and unit tests (`npm run check`)                                                                              |
| `SEC-PROC-OUTPUT`      | `Medium` | `Confirmed and fixed`               | Live process output and termination required explicit bounds to prevent unbounded output or hung termination                                                                                                                       | Process execution / output handling (commit `00ff06d` — `Bound live output and process termination`)                                                               | Added bounded live output and termination handling in commit `00ff06d`; covered by unit/integration tests (`npm run check`)                                                                                        |
| `SEC-BOUNDARIES`       | `Medium` | `Accepted only with owner approval` | MCP, Ollama connection, and VS Code webview/launcher boundaries (`ProcessExecution` risk, CSP with `nonce`, message validation, byte/character limits, disallowing credentials in URLs) required verification and owner acceptance | MCP, Ollama, and VS Code webview/launcher boundaries (ADR 008)                                                                                                     | Reviewed security boundaries and documented acceptance/guardrails in ADR 008; verified alongside test suite (`npm run check`)                                                                                      |
| `BUG-LENGTH-LIMIT`     | `Medium` | `Confirmed and fixed`               | Length-limited provider responses needed explicit handling without partial tool execution                                                                                                                                          | Provider stream / agent loop handling (commit `0c9833d` — `Handle length-limited provider responses`)                                                              | Handled length-limited responses explicitly in commit `0c9833d`; covered by `tests/unit/chat.test.ts`                                                                                                              |
| `BUG-POST-EDIT-TESTS`  | `Medium` | `Confirmed and fixed`               | Automatic post-edit test execution needed proper pairing with visible tool call/result entries                                                                                                                                     | Agent / test execution loop (commit `ccf8636` — `Pair post-edit test calls with visible results`)                                                                  | Paired post-edit test calls with visible results in commit `ccf8636`; covered by `tests/unit/chat.test.ts` and `tests/unit/loop-guard.test.ts`                                                                     |
| `BUG-LOOP-GUARD`       | `Medium` | `Confirmed and fixed`               | Agent tool loops needed bounded iteration and repeated/alternating call termination                                                                                                                                                | Agent loop guard logic (commit `81caea4` — `Add bounded agent loop guard`)                                                                                         | Added bounded loop guard in commit `81caea4`; covered by `tests/unit/loop-guard.test.ts`                                                                                                                           |
| `BUG-CONTEXT-OVERFLOW` | `Medium` | `Confirmed and fixed`               | Context window overflow needed explicit handling without silently dropping tool definitions or failing untracked                                                                                                                   | Context builder / agent flow (commit `22820e1` — `Handle context overflow without silent tool loss`)                                                               | Added explicit overflow handling in commit `22820e1`; covered by `tests/unit/context-overflow.test.ts` and `tests/unit/chat.test.ts`                                                                               |
| `ARCH-CHAT-AGENT`      | `Low`    | `Confirmed and fixed`               | `ChatAgent.ts` combined conversation entry/pairing persistence, provider stream consumption, and agent loop orchestration                                                                                                          | `packages/core/src/agents/ChatAgent.ts`, `packages/core/src/agents/conversationEntries.ts`, `packages/core/src/agents/consumeProviderStream.ts` (commit `07f03a1`) | Extracted entry persistence and stream consumption modules in commit `07f03a1` while preserving partial text on cancel/error and call/result pairing; verified across test suite                                   |
| `PERF-CONTEXT-TOKENS`  | `Medium` | `Confirmed and fixed`               | Repeated `JSON.stringify` and per-character token estimation across `ContextBuilder.build()` loops and repeated `entries` JSON length checks during compaction                                                                     | `packages/core/src/context/TokenCounter.ts`, `packages/core/src/context/ContextBuilder.ts` (commit `e5d2b8b`)                                                      | Added `TokenCounter.message()`, per-`build()` `WeakMap` message token caching, and updated `entries` JSON length during compaction in commit `e5d2b8b`; benchmarked in `tests/perf/agent-context-baseline.test.ts` |

## 3. Architecture, Refactoring, and Behavior Changes

- **Package boundaries:** Preserved separation across workspace packages (`core`, `runtime`, `vscode`, `ollama`, `mcp`, `protocol`, `webview`, and `tests`).
- **Refactoring:** Extracted `conversationEntries.ts` and `consumeProviderStream.ts` from `ChatAgent.ts` (commit `07f03a1`), keeping partial streamed text on cancellation/error without storing ephemeral reasoning, and preserving call/result pairing.
- **Intentional behavior / API changes & migration notes:** Added `TokenCounter.message(message: ChatMessage): number` as a helper alongside existing `estimate`, `messages`, and `reconcile` methods. No breaking public API changes or data migrations were introduced.

## 4. Verification Results and Limitations

| Command                  | Exit Code               | Results (Pass / Fail / Skip)                            | Notes                                                                                                             |
| :----------------------- | :---------------------- | :------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------- |
| `npm run check`          | `0`                     | `60` test files passed (`402` tests passed; `0` failed) | Runs `typecheck`, `lint`, `format:check`, and `vitest run` (`tests/perf/agent-context-baseline.test.ts` included) |
| `npm run package`        | Not run in this session | N/A                                                     | Packaging verification command not executed in this turn                                                          |
| `npm run verify:package` | Not run in this session | N/A                                                     | Package verification command not executed in this turn                                                            |
| `npm audit`              | Not run in this session | N/A                                                     | Dependency audit command not executed in this turn                                                                |

- **CI links:** Not run via CI in this session.
- **Platform limitations:** Verification and performance measurements were executed locally on `win32 x64` (`Node v24.22.3`). `macOS` and `Linux` environments were not executed in this session.
- **Checks not run & reasons:** `npm run package`, `npm run verify:package`, `npm run smoke:vsix`, `npm run smoke:vscode`, `npm run smoke:ollama`, `npm run smoke:ers`, and `npm audit` were not executed in this turn; no release was published.

## 5. Performance Benchmark

- **Methodology:** Measured with `25` samples per case on `Node v24.22.3` (`win32 x64`) using a deterministic fake `LlmProvider` and `InMemoryConversationRepository` (`tests/perf/agent-context-baseline.test.ts`) to isolate local `ContextBuilder`, `TokenCounter`, and `ChatAgent` overhead from network and model latency across a small conversation (`10` entries, `120` chars/entry) and a large conversation (`120` entries, `1200` chars/entry).
- **Before vs. After:**
  - Small context build (`avgMs`): `0.21 ms` -> `0.13 ms` (`p95`: `1.00 ms` -> `0.78 ms`)
  - Large context build (`avgMs`): `107.33 ms` -> `8.45 ms` (`p95`: `121.00 ms` -> `10.78 ms`)
  - Large `ChatAgent.run` (`avgMs`): `107.24 ms` -> `7.86 ms` (`repoSavesPerRun`: `2` -> `2`)
  - Process RSS memory: `73.0 MB` -> `75.5 MB` (`+2.5 MB` observed delta)
- **Unmeasured items:** MCP initialization/reconnection overhead, multi-round tool calls, batched post-edit tests, real provider streaming time-to-first-token, and cancellation latency were not measured in this benchmark.

## 6. Dependencies, Packaging, and Residual Risks

- **Dependency audit (`npm audit`):** Not run in this session; production vs. development dependency advisory status is therefore unverified here.
- **Packaging audit:** VSIX packaging and `verify-package` were not executed in this session; no release was published.
- **Documented limitations vs. defects:** Synthetic benchmark scope (local fake provider/in-memory repo, single OS `win32 x64`, and unmeasured network/MCP/streaming metrics) and ADR 008 boundary assumptions are documented scope/limitations rather than unverified claims of universal coverage. Any open environment/CI/packaging checks remain unverified rather than assumed passed.
- **Owner decisions required:** Owner confirmation of accepted security boundaries in ADR 008 and completion of remaining packaging/audit checks prior to any release decision.

## 7. Commits, Changed Files, Remaining Work, and Recommendation

- **Commits:**
  - `0c9833d` — `Handle length-limited provider responses`
  - `ccf8636` — `Pair post-edit test calls with visible results`
  - `81caea4` — `Add bounded agent loop guard`
  - `00ff06d` — `Bound live output and process termination`
  - `22820e1` — `Handle context overflow without silent tool loss`
  - `44ba201` — `Harden workspace writes against filesystem races`
  - `e9737a0` — `Harden tool argument validation`
  - `07f03a1` — `Refactor ChatAgent stream and entry handling`
  - `e5d2b8b` — `Optimize conversation context token counting`
- **Changed files:** Core agent, context, token counting, runtime/tool/loop/overflow modules, unit tests (`chat.test.ts`, `loop-guard.test.ts`, `context-overflow.test.ts`, etc.), performance benchmark `tests/perf/agent-context-baseline.test.ts`, and audit report `docs/SECURITY-ENGINEERING-REVIEW.md`.
- **Remaining work:** Run `npm run package`, `npm run verify:package`, and `npm audit` if needed for final sign-off, decide whether to keep or commit `tests/perf/agent-context-baseline.test.ts` and `docs/SECURITY-ENGINEERING-REVIEW.md`, and verify on `macOS`/`Linux` or CI if cross-platform coverage is required.
- **Recommendation:** `Ready for review` (all `60` Vitest test files / `402` tests in `npm run check` passed on `win32 x64`; not marked `Ready for release` because packaging, `npm audit`, and cross-platform CI checks were not executed in this session).
