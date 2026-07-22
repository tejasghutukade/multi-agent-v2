# ADR 0005 — Pi runtime strategy (M6R-1)

- Status: Accepted (Milestone 6, runtime, ticket WB-0038)
- Implements blueprint §9.1 (Pi Runtime Adapter), §9.2 (runtime implementations A/B),
  §9.3 (Pi extension responsibilities).
- Supersedes the "SDK worker first" assumption; records the contracted runtime
  mechanism and the refined generic `ResolvedLaunchConfig`.

## Context

M6R turns multi-agent-v2 into an **external execution backend** for Pi: an upstream
orchestrator (e.g. pi-workboard) asks the broker to spawn a specialist, and the
broker must launch a *real* Pi process that is visible, controllable, and
reportable. The runtime seam already exists:

- `packages/runtime/src/pi-cli.ts` — `ProcessPiCli` spawns `process.execPath`
  (`agent-connector-bin.ts`); `SafePiCli` is the no-spawn test double.
- `packages/runtime/src/pi-runtime-adapter.ts` — `PiRuntimeAdapter` delegates to
  `PiCli` and emits `sessionStarted` / `messageDelivered` / `sessionStopped` /
  `sessionAborted`.
- `packages/broker-core/src/composition/composition-root.ts:178` — real Pi is
  selected under `options.live` (`new ProcessPiCli()`).
- `packages/broker-core/src/application/broker.ts:512` — `runtime.launch(launchConfig)`
  after workspace + surface allocation.

Two viable mechanisms were on the table (§9.2):

- **Option A — Pi CLI + broker-connected Pi extension.** The broker spawns a Pi
  CLI process running a *connector* extension that dials the broker socket,
  authenticates with a registration token, and maps lifecycle/result events back.
- **Option B — Pi SDK worker.** The broker embeds a Pi SDK worker in-process that
  drives the agent programmatically.

We must pick one and refine the generic launch contract (`ResolvedLaunchConfig`)
so the broker can pass everything the runtime needs without re-deriving policy.

## Decision

**Adopt Option A: Pi CLI + broker-connected Pi extension.** The broker spawns a Pi
CLI child process (`ProcessPiCli`) that runs a broker-connected extension
(`agent-connector`). The extension owns the connection lifecycle; the broker owns
policy resolution. We do **not** build the Pi SDK worker (Option B) initially —
repository evidence (a working `ProcessPiCli` spawn path + `SafePiCli` double,
already gated on `options.live`) shows the CLI path is real and testable today. An
SDK worker remains a documented fallback if the extension cannot satisfy a future
requirement, but no such requirement exists in scope (M6R-2..M6R-4 own the flow).

### Why Option A (justification against each required dimension)

- **Native cmux visibility.** `ProcessPiCli` spawns a real OS process; `CmuxSurfaceManager`
  already attaches each spawn to a cmux pane (broker.ts surface phase). A native
  child is visible in cmux exactly like any Pi session — no extra bridging needed.
- **Process isolation.** Each specialist is a separate `node` process with its own
  workspace path (`cwd`/workspace), so a crash, OOM, or runaway tool cannot take
  down the broker. The SDK worker (Option B) would share the broker's event loop
  and memory space, raising blast-radius and fencing concerns (WB-0023).
- **Initial task delivery.** `ResolvedLaunchConfig.initialTask` (title + description)
  is handed to the extension at launch; the broker also delivers the initial task
  message over the socket (broker.ts `initial-task` phase). Both paths stay.
- **System prompt / persona / model / thinking level.** Carried as
  `systemPrompt`, `personaId`, `model`, `thinkingLevel` — resolved by the broker
  from the persona store, never re-derived by the runtime.
- **Tools / skills / extensions.** `tools`, `skills`, `extensions` arrays flow
  through the same resolved config so the connector can start Pi with the exact
  capability set the persona declares.
- **Broker registration.** `brokerRegistrationToken` (opaque, `ids.generate("reg")`)
  + `brokerSocketPath` let the child authenticate and register (WB-0022 reconnect
  uses the same credential on reconnect).
- **Lifecycle reporting.** `PiRuntimeAdapter` emits `sessionStarted` /
  `messageDelivered` / `sessionStopped` / `sessionAborted`; the extension maps its
  internal transitions onto these and the broker surfaces them (M6R-5).
- **Result publication.** Results are delivered over the broker socket as ordinary
  agent messages (the connector model); the runtime adapter's `deliver` is unused
  for the connector (documented in pi-cli.ts), keeping the broker as the single
  results channel.
- **Abort / shutdown.** `PiRuntimeAdapter.abort` sends `SIGKILL` (immediate),
  `shutdown` sends `SIGTERM` (graceful). M5 kill sequencing (WB-0007/WB-0014)
  already calls these; the extension must settle/release on `sessionStopped`.
- **Session restoration.** `sessionRestore` (`SessionRestore`: `sessionId` +
  optional `lastCheckpoint`) lets a reconnected child resume rather than restart
  (WB-0022 replay).

### Refined generic launch contract

`ResolvedLaunchConfig` (packages/contracts/src/ports/pi-runtime-adapter.ts) is the
single generic contract consumed by `PiRuntimeAdapter.launch`. Changes are **additive
and generic** — no workboard vocabulary (no `ticketId` / `stageRunId` / `reviewRound`):

| Field | Source | Notes |
| --- | --- | --- |
| `agentId`, `personaId`, `projectId` | existing | identity |
| `taskId?`, `runId?` (nullable) | **added** | generic correlation keys (task/run, not ticket) |
| `initialTask?`, `systemPrompt?`, `cwd?` | existing | launch inputs |
| `model?`, `thinkingLevel?`, `tools?`, `skills?`, `extensions?` | existing | capability set |
| `workspace?: ResolvedWorkspace` | **added** | derived from `WorkspaceManager` handle |
| `resourcePolicies?: ResourcePolicy` | **added** | per-tenant limits |
| `externalReference?: ExternalReference` | **added** | reuses **WB-0036** `ExternalReference` |
| `brokerRegistrationToken?`, `brokerSocketPath?` | existing | registration |
| `sessionRestore?`, `persistent?` | existing | lifecycle |

Supporting types (same file):

- `ResolvedWorkspace { workspaceId, mode: WorkspaceMode, path, readOnly: boolean }`
  — derived from the `WorkspaceManager` `WorkspaceHandle` (mode + path); `readOnly`
  is `!isWritableWorkspaceMode(mode)` (WB-0036-aligned). Generic: no ticket fields.
- `ResourcePolicy { maxRuntimeMs?, maxConcurrentTools?, maxMemoryBytes? }` — an
  optional, extensible envelope for per-tenant limits; the runtime honors what it
  can, ignores the rest.

`ExternalReference` is **not** redefined here: WB-0036 shipped it
(broker-client.ts) precisely so external orchestrators can attach a structured
`{ system, entityType, entityId, executionId?, metadata? }` that the broker carries
opaquely. WB-0038 reuses it as the launch contract's `externalReference`.

`ProcessPiCli.launch` forwards the new fields as CLI flags
(`--task`, `--run`, `--workspace`, `--workspace-path`, `--workspace-mode`,
`--workspace-readonly`, `--resource-policy` JSON, `--external-ref` JSON) so the
connector extension can read them (full wiring is M6R-2). `SafePiCli` is unchanged
(its `launch` is a pure double) — tests stay hermetic.

## Contract surface

- `packages/contracts/src/ports/pi-runtime-adapter.ts` —
  `ResolvedLaunchConfig`, `ResolvedWorkspace`, `ResourcePolicy` (additive).
- `packages/contracts/src/ports/broker-client.ts` — `SpawnRequest` gains optional
  `resourcePolicies?` + `externalReference?` (generic carry-through).
- `packages/runtime/src/pi-cli.ts` — `ProcessPiCli.launch` forwards new fields.
- `packages/broker-core/src/application/broker.ts` — `requestSpawn` populates
  `taskId`/`runId`/`workspace`/`resourcePolicies`/`externalReference`.
- Dependency direction preserved: `contracts ← broker-core ← runtime` (runtime and
  broker-core both import `@contracts/*`; no `pi-workboard` import).

## Out of scope (explicitly deferred)

- Launch/lifecycle/result flow implementation (M6R-2, M6R-3, M6R-4).
- Real cmux wiring beyond the existing `CmuxSurfaceManager` (M6R-6).
- Event subscription/retention changes (M6R-5).
- The external pi-workboard adapter (consumes `externalReference`, does not define it).

## References

- blueprint §9.1 Pi Runtime Adapter; §9.2 runtime implementations (A/B); §9.3 Pi extension responsibilities.
- `packages/contracts/src/ports/pi-runtime-adapter.ts`, `pi-cli.ts`, `broker-client.ts`, `workspace-manager.ts`.
- `packages/broker-core/src/application/broker.ts`, `composition-root.ts`.
- WB-0036 (ExternalReference / correlation — reused, not redefined here).
- WB-0025 (reconciliation), WB-0023 (fencing), WB-0022 (reconnect/replay), WB-0007 (workspace release).
- WB-0038 (this ticket).
