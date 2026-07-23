# pi-workboard: what you need to implement

**Pass this to the pi-workboard agent.** Full API detail lives in [pi-workboard-stage-router.md](./pi-workboard-stage-router.md).

MA2 now has a peer privileged role: **`stage_router`**. Workboard uses that lease so MA2 orch can still spawn unrelated jobs in the **same project** at the same time.

---

## Do this (required)

### 1. Connect as stage_router (not orch)

- Socket: `<projectCwd>/.pi/multi-agent-v2/broker.sock`
- `projectId`: same formula as MA2 (`ma2-` + first 10 hex of sha256 of resolved cwd)
- Holder id: `{projectId}:stage-router` (use `stageRouterAgentId(projectId)` if you share contracts)
- Instance id: unique per workboard manager process (e.g. `wb-mgr-<uuid>`)

```ts
const lease = await client.acquireStageRouterLease(projectId, holderAgentId, holderInstanceId);
const auth = {
  projectId,
  kind: "stage_router" as const,
  holderAgentId,
  holderInstanceId,
  fencingToken: lease.fencingToken,
};
await client.authenticate(auth);
```

**Do not** call `acquireOrchestratorLease`. That slot belongs to MA2 orch.

### 2. Subscribe before spawn

Subscribe on the socket before any `requestSpawn` so you do not miss publish / terminal events.

### 3. Put an agent on a ticket stage

For each stage assignment:

1. `requestSpawn` with:
   - persona for that column/stage
   - unique `idempotencyKey`
   - `externalReference` = your ticket correlation (`system`, `entityType`, `entityId`, optional `executionId`)
   - task text / standing instructions that tell the specialist to publish:
     - done → `completed` + `data.kind: "stage-manifest"`
     - send-back → `partial` + `data.kind: "needs-prior-stage"` (not orch `rework-requested`)
2. Optionally `send` follow-up instructions to the live agent
3. Observe completion (below)
4. `requestRelease` when the assignment is done (`preserveWorkspace: true` while chaining stages)

### 4. Read results and move the ticket (you own this)

| Signal | How you get it | What you do |
|---|---|---|
| Stage done | `getRunResult(runId)` → `outcome: "completed"` + `data.kind === "stage-manifest"` | Advance ticket to next column; spawn next persona |
| Needs prior stage | `data.kind === "needs-prior-stage"` | Move ticket to earlier column; spawn that stage |
| Failed / cancelled | run / task terminal events | Your board policy |
| Correlation after settle | `task.terminal` payload includes `externalReference` | Match to ticket / execution |

MA2 never moves columns. Only workboard does.

### 5. Chain workspaces across stages

- Reuse workspace: spawn next stage with `attachWorkspaceId` from the prior spawn
- Keep tree on release: `preserveWorkspace: true`
- Clean up when the ticket is fully done

### 6. Optional: bring your own personas

In the project’s `.pi/settings.json`:

```json
{
  "multi-agent-v2": {
    "personaDirectories": ["./path/to/workboard-personas"]
  }
}
```

Restart the broker after changing this. Malformed YAML files are skipped.

---

## Do not do

- Do not call MA2 Pi tools (`spawn_specialist`, `send_task`, …) — those are orch-session tools
- Do not take the orchestrator lease
- Do not expect MA2 to understand ticket ids or columns (only `externalReference` + `RunResult.data`)
- Do not call `reconcile` / `recover` / `retryOrphanedTasks` — orch-only
- Do not publish / instruct `rework-requested` on the board path — use `needs-prior-stage`

---

## Minimal checklist

- [ ] Connect to `broker.sock` with same `projectId` as MA2
- [ ] `acquireStageRouterLease` + `authenticate({ kind: "stage_router", ... })`
- [ ] Keep lease alive (renew as needed)
- [ ] `subscribe` before spawn
- [ ] Spawn with `idempotencyKey` + `externalReference`
- [ ] Instruct specialists for `stage-manifest` / `needs-prior-stage`
- [ ] On publish: `getRunResult` → advance or send-back **in workboard**
- [ ] Chain with `attachWorkspaceId` + `preserveWorkspace`
- [ ] `requestRelease` when the stage assignment ends
- [ ] (Optional) persona dirs in `.pi/settings.json`

---

## Where to look in MA2

| Need | Location |
|---|---|
| Full integration guide | `docs/integrations/pi-workboard-stage-router.md` |
| Lease kinds ADR | `docs/decisions/0006-control-plane-lease-kinds.md` |
| `BrokerClient` / `SpawnRequest` / `ExternalReference` | `packages/contracts/src/ports/broker-client.ts` |
| Structured `RunResult.data` kinds | `packages/contracts/src/wire/run-result-data.ts` |
| Live signal proof (E1–E4) | `packages/multi-agent-v2/README.md` |
