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
