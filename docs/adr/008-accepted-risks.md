# ADR 008: Accepted risks, including no workspace trust prompt

Status: **Accepted with review changes, 2026-09-30**

## Context

The specification deliberately removes per-project trust prompts for a classroom experience. That does not make opening an unknown repository safe. The risks must be documented as product decisions before implementation, not hidden behind optimistic guardrail claims.

## Decision

Kova does not add a workspace-trust dialog. Initialize configured local stdio MCP processes when the Kova workspace session opens. Load hooks at initialization and run their commands at BeforeToolExecution/AfterToolExecution. Show exact executable and argv in the UI and Output channel. Agent writes to `.kova/mcp.json`, `.kova/hooks.json`, `.git/**` and `.vscode/**` require explicit approval in all modes; file/path containment still applies.

Use VS Code's untrusted-workspace support declaration consistently with this choice; do not accidentally introduce an additional Kova trust gate. This does not disable or alter VS Code's own global security settings. Resolve capability behavior against the supported VS Code version during the foundation milestone.

The README states that Kova should be used only in trusted projects. Accept heuristic command classification, local processes with user privileges, absence of checkpoints, imperfect model decisions, token-estimation error, and residual path race conditions. No claim that Auto, MCP or hooks are sandboxed.

## Consequences and mitigations

- Opening an unknown workspace with Kova enabled can execute configured MCP commands. Hooks execute during a tool lifecycle, including a call ultimately blocked by a guardrail; hooks are themselves trusted local code. Visibility and protected config reduce hidden reconfiguration, not preexisting malicious configuration.
- A malicious local script can hide destructive behavior, bypass a regex blocklist or access other folders. Default Auto command matching is exact and excludes shell syntax; project-controlled `npm test`/build scripts can still execute arbitrary project code.
- An MCP server can lie about behavior and act outside workspace boundaries. Local reviewed risk overrides, conservative defaults and explicit approval reduce accidental trust, but are not containment.
- File/diff/process/MCP content is untrusted model input. A system instruction labels it as data; real policy enforcement is outside the model. Selected skill text cannot alter coded permissions either.
- Editor undo and Git are rollback mechanisms; external process/MCP effects may be irreversible. Commit changes before allowing edits.
- Built-in realpath/expected-version revalidation reduces symlink/editor races; it cannot prove atomic OS-level containment.

Review these accepted risks before each release. Marketplace publisher access and branding rights must be verified before publication.

## Security hardening update (P0-01): Workspace Trust and Explicit Consent

The initial classroom design accepted automatic initialization of project-configured stdio MCP servers and execution hooks without a separate workspace-trust or configuration-consent gate. For a distributed extension, that default is no longer retained:

- **Workspace Trust:** In untrusted or restricted workspaces (`vscode.workspace.isTrusted === false`), MCP servers and execution hooks are not started, and existing MCP/hook integrations are not activated.
- **Explicit Consent Bound to Workspace and Configuration:** In trusted workspaces, project-configured MCP servers (`.kova/mcp.json`) and execution hooks (`.kova/hooks.json`) require explicit user consent before launch. Consent is bound to the workspace root and exact configuration fingerprint (command, arguments, working directory, risk/timeout metadata) and is invalidated when the configuration or workspace changes, or when consent is not granted.
- **No Self-Approval:** The agent cannot grant its own workspace trust or execution consent.

### Command Execution Semantics and Destructive Command Detection Limits (P0-02)

- **Single validated plan:** `CommandRiskClassifier` produces an immutable `CommandAssessment` (`executionMode: 'Argv' | 'Shell' | 'Invalid'`, `executable`, `args`, `allowlistKey`, `risk`) used across preparation, policy evaluation, approval, and execution without reparsing the raw string into a different execution path.
- **Separation of `Argv` and `Shell` execution:** Direct `Argv` invocations use explicit `executable` and `args` with `shell: false` (and reject direct `.cmd`/`.bat` shim execution without explicit shell handling). Shell expressions (`executionMode: 'Shell'`) never inherit automatic approval from the `Argv` allowlist and require explicit approval. Ambiguous, malformed, or unsafe control-character inputs (`executionMode: 'Invalid'`) are blocked rather than falling back to a shell.
- **Pre-execution revalidation:** `RunCommandTool` re-evaluates the approved command plan and re-resolves the canonical working directory (`StalePath` / `StaleCommandPlan` checks) immediately before spawning the process.
- **Limits of destructive command detection:** Heuristic/regex pattern matching in `CommandRiskClassifier` (`rm -rf`, `rmdir`, `find ... -delete`, `git clean`, `git reset --hard`, `del`, `erase`, `remove-item`, `format`, `mkfs`) is **not a security boundary**. It cannot detect all destructive actions—such as file deletion via general-purpose scripts or interpreters (`node -e`, `python -c`), aliases, shell functions, alternative flags, environment/PATH differences, or platform-specific behaviors—and may produce false positives or false negatives. Treat workspace trust, least privilege, and explicit human approval as the primary controls.

### Hook Authorization and Fail-Closed Execution Lifecycle (P1-03)

- **Execution order:** Tool execution follows a strict fail-closed pipeline: input validation → tool preparation → permission policy & initial guardrails → explicit user approval (when required) → post-approval guardrail revalidation → pre-hooks (`BeforeToolExecution`) → tool execution → post-hooks (`AfterToolExecution`).
- **No execution on blocked, denied, stale, cancelled, or Plan-mode calls:** Hooks never run for calls rejected by policy, guardrails, user approval, stale preparation keys, cancellation, or in `Plan` mode.
- **Independent hook authorization:** Workspace hooks run native executables (`CommandHook` with `shell: false`) gated by explicit workspace trust consent (`WorkspaceExecutionConsentStore`), and never inherit authorization from an underlying tool's `ReadOnly` risk classification.
- **Post-hook failure semantics:** Pre-hook vetoes or failures block the tool from running. Post-hook failures or vetoes cannot undo an already completed tool operation, so the completed tool result is preserved while an `ErrorOccurred` (`AfterHookFailed`) event is explicitly emitted and recorded.

### Network Access Policy and Outbound Fetch Controls (P1-04)

- **Public-by-default destination policy:** Generic web tools (`web_fetch` and `web_search` helpers) allow only `http:` and `https:` URLs without embedded credentials (`username`/`password`) and block `localhost`, loopback, RFC1918 private, CGNAT, link-local, reserved, and IPv4-mapped IPv6 destinations unless explicit private-network access is permitted (`allowPrivateNetwork: true`).
- **DNS and redirect validation:** Hostname resolution checks all returned addresses (`isNonPublicIp`) before connecting, and redirects are handled with a bounded hop limit (`MAX_REDIRECTS`) and destination revalidation on each hop so checks are not bypassed by a single initial lookup.
- **Provider isolation:** Local inference endpoints (such as Ollama) remain separate from generic agent web tool restrictions and are not broken by `web_fetch` or `web_search` network guards.
- **Untrusted external content boundary:** Fetched web content is wrapped as untrusted external data (`[UNTRUSTED_EXTERNAL_WEB_CONTENT]`) rather than treated as trusted instructions, alongside existing download size, timeout, and cancellation limits.

### Streaming Byte Cap and Safe UTF-8 Decoding (P1-05)

- **Streaming byte enforcement:** Response bodies (`ReadableStream<Uint8Array>`, `Uint8Array`, or string) are measured by actual byte length during streaming rather than waiting for full buffering or counting UTF-16 code units (`string.length`), aborting immediately when `maxBytes` is exceeded even when `Content-Length` is missing or inaccurate.
- **Chunk-safe decoding and resource cleanup:** Multi-byte UTF-8 sequences spanning chunk boundaries are decoded incrementally with `TextDecoder` (`{ stream: true }`), while stream readers, abort controllers, timers, and cancellation listeners are released across success, limit, timeout, and cancellation paths.
- **Separated limits and explicit error semantics:** Byte download limits remain distinct from output character truncation (`max_characters`), surfacing explicit error categories for download limit exceeded (`DownloadLimitError`), timeout (`FetchTimeoutError`), and cancellation (`Cancelled`).

### Project-Controlled Command Allowlist and Mutation Approval (P1-06)

- **Conservative default command allowlist:** Default `kova.commands.allow` entries in `packages/vscode/extension.package.json` omit project script, build, and test runners (`npm test`, `dotnet build`, `dotnet test`) because workspace files, scripts, task/CI/hook configurations, and nested projects are mutable and execute project-controlled code rather than providing process isolation.
- **Approval invalidation on mutable project changes:** Exact command matching in `Auto` mode does not bypass approval when mutable project inputs or nested workspace files have changed (`hasMutatedProjectInputs`), requiring explicit approval (`RequireApproval`) and respecting user denial.

### Truncated Provider Responses and Explicit Incomplete Outcomes (P1-07)

- **Explicit `LengthLimit` stop outcome:** Responses ending with `finishReason === 'Length'` are no longer reported as `Completed`; `ChatAgent` stops the run with reason `'LengthLimit'`, preserves partial assistant output in conversation history, and avoids executing potentially truncated tool calls.
- **Stream termination integrity:** Provider streams missing a final event still fail with `AgentFailed` rather than being treated as normal completion, while cancellation (`Cancelled`) and complete responses (`Completed`) remain distinct across core, protocol, session state, and UI timeline rendering.

### Paired Automatic Test Tool Calls and Failure Visibility (P1-08)

- **Paired assistant call and tool result:** Automatically triggered post-edit test runs (`runPostEditTests`) record a preceding `assistant` entry carrying the synthetic `toolCall` ID before appending the matching `role: 'tool'` result, avoiding orphan tool results during persistence, reload, context compaction, and provider serialization.
- **Explicit failure and interruption reporting:** Non-passing automatic test outcomes (`Error`, `Denied`, `Blocked`, `Cancelled`) retain their status and error details in the tool result rather than appearing successful.

### Bounded Agent Budgets and Progress-Aware Loop Guard (P2-09)

- **Explicit bounded budgets:** `LoopGuard` enforces a bounded tool attempt cap (`1` to `10`, with `10` as the intentional product default and current bounded maximum), tracks separate model round limits, invalid-call retry limits, and wall-clock run deadlines (`maxRunDurationMs`), and includes automatically triggered post-edit tests in the tool attempt budget.
- **Progress-aware cycle detection:** Tool calls are evaluated against a bounded recent signature history and workspace mutation state (`recordWorkspaceMutation`), allowing legitimate repeated reads or follow-up calls after state changes while stopping non-progress loops (`RepeatedToolCall`) and preserving explicit stop reasons (`IterationLimit`, `MalformedToolCall`).

### Bounded Live Command Output and Best-Effort Process Termination (P2-10)

- **Bounded live streaming:** `LiveOutputGate` coalesces and paces live `CommandOutput` chunks within a cumulative character budget and per-event cap while reporting omitted characters, and the timeline state enforces per-entry (`30,000` chars), entry-count (`200`), and total-size (`256,000` chars) bounds without persisting live chunks as conversation messages.
- **Best-effort cancellation and timeouts:** `NodeProcessRunner` stops child processes idempotently on cancellation or timeout (`SIGTERM` followed by `SIGKILL` grace and a bounded hard-stop fallback setting `terminationFailed` when `close` does not arrive in time), without claiming full process-tree containment across all OSes or detached/re-grouped descendants.

### Explicit Context Overflow Handling and Tool Disablement (P2-11)

- **Explicit transition and bounded compaction:** When tool schemas exceed the context budget, active tools are disabled explicitly with a visible event (`ContextOverflowToolsDisabled`), eviction tracking (`Disabled`), and a model notice prohibiting false execution claims, while `ContextBuilder` compacts older turns and preserves paired tool calls/results and untrusted-data boundaries.
- **Hard overflow outcome:** When required context still exceeds the available budget even without tools, the run fails explicitly (`Failed`) rather than calling the provider or silently reporting completion.

### Residual TOCTOU and Filesystem Boundary Risks (P1/P2-12)

- **Strengthened write & boundary checks:** `NodeWorkspacePathGuard`, `NodeWorkspaceWriter`, and `VsCodeWorkspaceWriter` preserve canonical path checks, protected-path rules, and expected-version/document checks, while `NodeWorkspaceWriter` additionally checks regular-file status (`isFile()`, non-symlink), rejects hard-linked targets (`nlink > 1`), re-validates state/hash before `rename`/`link`, and cleans up temporary `.kova-*.tmp` files in `finally`.
- **Residual platform limitations:** User-space filesystem checks in Node.js and editor APIs do not eliminate all kernel-level races, symlinks/junctions, case-folding edge cases, or special-file behavior across operating systems and filesystems; those residual risks remain accepted and covered by isolated temporary-directory tests.

### Extended Audit Review (Section 4)

- **Finding & fix (`ToolInputValidator`):** Hardened argument validation in `packages/core/src/tools/ToolInputValidator.ts` by enforcing a `512 KB` maximum raw JSON input size before `JSON.parse` and rejecting prototype-sensitive keys (`__proto__`, `constructor`, `prototype`) in object keys and `$ref` segments, covered by `tests/unit/tool-validator-hardening.test.ts`.
- **Reviewed boundaries:** MCP configuration/client/tool execution, Ollama connection/stream handling, and VS Code webview host/launcher message validation and CSP were reviewed; existing bounds, cancellation/cleanup handling, and non-privileged risk defaults remain in place.

### Architecture and Code Hygiene Refactoring (Section 5)

- **Preserved package boundaries and dependencies:** Retained existing separation across `core`, `runtime`, `vscode`, `ollama`, `mcp`, `protocol`, `webview`, and `tests`, keeping public contracts intact and avoiding unmotivated interface/service wrappers or changes to architecture/file-size rules.
- **Incremental `ChatAgent` decomposition:** Extracted cohesive responsibilities from `packages/core/src/agents/ChatAgent.ts` without altering loop semantics, event ordering, or pairing invariants:
  - `packages/core/src/agents/conversationEntries.ts` — encapsulates appending user/assistant entries, attaching tool calls to assistant turns, recording validation-repair entries, and formatting/pairing tool results with bounded output truncation.
  - `packages/core/src/agents/consumeProviderStream.ts` — isolates provider stream reading, text/thinking/candidate limits, usage reconciliation, and incremental partial-text capture so interrupted or failed streams retain partial assistant output.
- **Runtime review:** Verified `DefaultToolRuntime` execution ordering across preparation, policy evaluation, guardrails, approval gates, pre/post-hooks, and tool execution.

### Performance Audit and Measurements (Section 6)

- **Environment & methodology:** Measured on `Node v24.22.3` (`win32 x64`) with `25` samples per scenario using a deterministic fake provider and `InMemoryConversationRepository` to isolate local `ContextBuilder`, `TokenCounter`, and `ChatAgent` overhead from network/model latency across a small conversation (`10` entries, `120` chars/entry) and a large conversation (`120` entries, `1200` chars/entry).
- **Targeted optimization:** Added per-message token calculation in `TokenCounter.message()` and per-`build()` `WeakMap` message token caching plus updated `entries` JSON length tracking during compaction in `ContextBuilder` without altering context budgeting, eviction rules, write ordering, or tool/command execution semantics.
- **Baseline vs. final results:**
  - Small context build (`avgMs`): `0.21 ms` -> `0.13 ms` (`p95`: `1.00 ms` -> `0.78 ms`).
  - Large context build (`avgMs`): `107.33 ms` -> `8.45 ms` (`p95`: `121.00 ms` -> `10.78 ms`).
  - Large `ChatAgent.run` (`avgMs`): `107.24 ms` -> `7.86 ms` (`repoSavesPerRun`: `2` -> `2`).
  - Process RSS memory: `73.0 MB` -> `75.5 MB` (`+2.5 MB` difference observed across runs).
- **Unmeasured scope in this benchmark:** MCP initialization/reconnection overhead, multi-round tool execution, batched post-edit tests, time-to-first-token under real provider streaming, and cancellation latency were not isolated in this synthetic harness and are not estimated.
