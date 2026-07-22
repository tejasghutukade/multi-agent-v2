# Multi-Agent Orchestration System — Code Writing Guidelines

## 1. Purpose

These rules are mandatory for all implementation work on the multi-agent orchestration system.

The goal is to keep the codebase:

- modular;
- understandable by a human reviewer;
- easy to test;
- safe to change;
- replaceable at component boundaries;
- resistant to “god files,” hidden coupling, and oversized classes.

The implementation agent must follow these rules even when a faster single-file solution appears possible.

---

## 2. Non-negotiable architectural rules

### 2.1 One responsibility per file

Each source file must have one clear primary responsibility.

Good:

```text
broker-server.ts
agent-registry.ts
message-router.ts
orchestrator-lease-service.ts
persona-loader.ts
persona-schema.ts
cmux-surface-manager.ts
pi-runtime-adapter.ts
agent-spawn-tool.ts
agent-release-tool.ts
```

Bad:

```text
multi-agent-system.ts
broker-and-registry.ts
all-tools.ts
utils.ts
helpers.ts
manager.ts
```

A file must not combine unrelated concerns such as:

- socket transport and registry persistence;
- persona parsing and Pi session launching;
- cmux pane management and task routing;
- tool registration and business logic;
- domain models and filesystem operations.

### 2.2 Interfaces before implementations

Every major component must have a stable interface before a concrete implementation is written.

Required interface boundaries include:

```text
MessageBroker
BrokerTransport
AgentRegistry
TaskRepository
MessageRepository
LeaseRepository
PersonaStore
ArtifactStore
WorkspaceManager
SurfaceManager
PiRuntimeAdapter
Clock
IdGenerator
AuditLogger
```

Example:

```ts
export interface AgentRegistry {
  register(agent: AgentRecord): Promise<void>;
  findById(agentId: AgentId): Promise<AgentRecord | null>;
  list(filter?: AgentFilter): Promise<AgentRecord[]>;
  updateStatus(agentId: AgentId, status: AgentStatus): Promise<void>;
  remove(agentId: AgentId): Promise<void>;
}
```

The implementation belongs in a separate file:

```text
agent-registry.ts
sqlite-agent-registry.ts
in-memory-agent-registry.ts
```

### 2.3 Separate contracts from implementation

Shared contracts must live in a dedicated package or folder.

```text
packages/contracts/
  agent.ts
  task.ts
  run.ts
  message.ts
  broker.ts
  persona.ts
  artifact.ts
  events.ts
  errors.ts
```

Contracts must not import from implementation packages.

Allowed:

```text
broker → contracts
pi-extension → contracts
runtime → contracts
cmux → contracts
```

Forbidden:

```text
contracts → broker
contracts → pi-extension
contracts → runtime
```

### 2.4 Use dependency inversion

Business logic depends on interfaces, not filesystem, socket, cmux, database, or Pi SDK details.

Bad:

```ts
class SpawnAgentService {
  async spawn(input: SpawnInput) {
    await execFile("cmux", ["new-split"]);
    await fs.writeFile(...);
    await socket.write(...);
  }
}
```

Good:

```ts
class SpawnAgentService {
  constructor(
    private readonly personas: PersonaStore,
    private readonly surfaces: SurfaceManager,
    private readonly runtime: PiRuntimeAdapter,
    private readonly registry: AgentRegistry,
    private readonly ids: IdGenerator,
  ) {}
}
```

### 2.5 Composition happens in one place

Concrete implementations are wired together only in a composition root.

Examples:

```text
apps/broker-cli/src/main.ts
apps/agent-worker/src/main.ts
packages/pi-extension/src/index.ts
```

Business modules must not instantiate infrastructure dependencies internally.

Bad:

```ts
const registry = new SqliteAgentRegistry();
```

inside a service.

Good:

```ts
const registry = createRegistry(config);
const service = new SpawnAgentService(...);
```

inside the application bootstrap.

---

## 3. File and function size limits

These limits are defaults. Exceeding them requires a written explanation in the pull request.

### 3.1 Source files

- Preferred: under 200 lines.
- Warning threshold: 250 lines.
- Hard limit: 350 lines.
- Generated files are exempt.
- Test fixtures may exceed the limit when clearly organized.

A source file near 250 lines should be reviewed for extraction by responsibility, not split arbitrarily.

### 3.2 Functions and methods

- Preferred: under 30 lines.
- Warning threshold: 40 lines.
- Hard limit: 60 lines.
- Maximum nesting depth: 3.
- Maximum parameters: 4; otherwise use an input object.
- Maximum cyclomatic complexity: 10.

Do not shorten code by compressing multiple operations onto one line.

### 3.3 Classes

- A class should represent one role.
- Preferred: fewer than 10 public methods.
- Avoid classes whose names end in vague terms such as `Manager`, `Helper`, or `Utils`.
- A class with several unrelated dependencies is likely doing too much.
- More than 6 constructor dependencies requires design review.

---

## 4. Folder and module structure

Use feature-oriented modules with clear domain, application, and infrastructure boundaries.

```text
packages/
  contracts/

  broker/
    src/
      domain/
        agent-record.ts
        agent-status.ts
        task-state.ts
        broker-errors.ts

      application/
        register-agent-service.ts
        send-message-service.ts
        acquire-orchestrator-lease-service.ts
        release-agent-service.ts

      ports/
        agent-registry.ts
        message-repository.ts
        lease-repository.ts
        broker-transport.ts
        audit-logger.ts

      infrastructure/
        unix-socket-broker-transport.ts
        sqlite-agent-registry.ts
        sqlite-message-repository.ts
        file-audit-logger.ts

      presentation/
        broker-server.ts
        protocol-handler.ts

  pi-extension/
    src/
      lifecycle/
        session-lifecycle-handler.ts
        status-reporter.ts
        task-context-controller.ts

      tools/
        agent-spawn-tool.ts
        agent-release-tool.ts
        agents-list-tool.ts
        agent-send-message-tool.ts
        agent-task-context-tool.ts

      broker/
        broker-client.ts
        reconnect-controller.ts

      index.ts

  runtime/
    src/
      ports/
        pi-runtime-adapter.ts

      pi-cli/
        pi-cli-runtime-adapter.ts
        pi-cli-launch-command.ts

      pi-sdk/
        pi-sdk-runtime-adapter.ts
        pi-sdk-worker.ts

  cmux/
    src/
      ports/
        surface-manager.ts

      cmux-surface-manager.ts
      cmux-command-builder.ts
      cmux-output-parser.ts

  personas/
    src/
      persona-store.ts
      yaml-persona-store.ts
      persona-schema.ts
      persona-policy-resolver.ts

  artifacts/
    src/
      artifact-store.ts
      filesystem-artifact-store.ts
      artifact-manifest.ts
```

Do not create catch-all folders such as:

```text
common/
misc/
shared-utils/
helpers/
```

Shared code must have a specific purpose and owner.

---

## 5. Domain model rules

### 5.1 Use explicit domain types

Do not pass plain strings for unrelated identifiers.

```ts
type ProjectId = string & { readonly __brand: "ProjectId" };
type AgentId = string & { readonly __brand: "AgentId" };
type TaskId = string & { readonly __brand: "TaskId" };
type RunId = string & { readonly __brand: "RunId" };
type SurfaceId = string & { readonly __brand: "SurfaceId" };
```

Create constructors or parsers:

```ts
export function parseAgentId(value: string): AgentId {
  if (!value.trim()) {
    throw new InvalidAgentIdError(value);
  }

  return value as AgentId;
}
```

### 5.2 Use state machines, not loose booleans

Bad:

```ts
isWorking: boolean;
isIdle: boolean;
isDisconnected: boolean;
shouldRelease: boolean;
```

Good:

```ts
type AgentStatus =
  | "starting"
  | "ready"
  | "idle"
  | "working"
  | "settling"
  | "release-pending"
  | "disconnected"
  | "failed"
  | "terminated";
```

State transitions must be validated in one dedicated module:

```text
agent-state-machine.ts
task-state-machine.ts
run-state-machine.ts
```

### 5.3 Keep agent, task, and run separate

Never merge these into one large record.

```ts
interface AgentRecord {
  agentId: AgentId;
  persona: string;
  status: AgentStatus;
}

interface TaskRecord {
  taskId: TaskId;
  assignedBy: AgentId | "human";
  status: TaskStatus;
}

interface RunRecord {
  runId: RunId;
  taskId: TaskId;
  agentId: AgentId;
  status: RunStatus;
}
```

### 5.4 Validate all external input

External input includes:

- broker messages;
- persona YAML;
- Pi tool arguments;
- environment variables;
- cmux command output;
- persisted JSON;
- command-line arguments.

Use a schema library such as TypeBox or Zod at system boundaries.

Never trust TypeScript types as runtime validation.

---

## 6. Service design rules

### 6.1 Services contain use-case logic

Each application service should correspond to a clear action:

```text
SpawnAgentService
ReleaseAgentService
SendAgentMessageService
RegisterAgentService
UpdateAgentStatusService
PublishArtifactService
RecoverDisconnectedAgentsService
```

Do not create a single:

```text
MultiAgentService
AgencyManager
OrchestrationManager
```

that performs all operations.

### 6.2 Keep transport handlers thin

Socket handlers and Pi tools should:

1. validate input;
2. call one application service;
3. map the result to a response;
4. map known errors.

They must not contain orchestration logic.

Bad:

```ts
pi.registerTool({
  async execute(_, input) {
    // 180 lines of spawn logic
  },
});
```

Good:

```ts
pi.registerTool({
  async execute(_, input) {
    const request = AgentSpawnSchema.parse(input);
    const result = await spawnAgent.execute(request);
    return mapToolResult(result);
  },
});
```

### 6.3 Avoid generic utility functions

Prefer:

```text
parse-cmux-surface-id.ts
calculate-lease-expiry.ts
build-agent-identity.ts
validate-persona-policy.ts
```

over:

```text
utils.ts
helpers.ts
common.ts
```

---

## 7. Error handling

### 7.1 Use typed domain errors

Examples:

```text
AgentNotFoundError
AgentAlreadyRegisteredError
OrchestratorLeaseConflictError
InvalidStateTransitionError
MessageDeliveryExpiredError
PersonaNotFoundError
CapabilityEscalationError
SurfaceCreationError
RuntimeStartError
```

Do not throw generic strings.

Bad:

```ts
throw new Error("something went wrong");
```

Good:

```ts
throw new AgentNotFoundError(agentId);
```

### 7.2 Map errors at boundaries

Domain and application services throw typed errors.

Transport, CLI, and Pi tool layers translate them into user-facing or protocol responses.

Do not leak raw stack traces through broker messages.

### 7.3 Never swallow errors silently

Every caught error must be:

- handled;
- converted;
- retried with policy;
- or logged and rethrown.

Empty `catch` blocks are forbidden.

---

## 8. Async, concurrency, and reliability rules

### 8.1 Every external operation has a timeout

Required for:

- broker requests;
- cmux commands;
- Pi startup;
- registration handshakes;
- message delivery;
- graceful release;
- artifact writes where appropriate.

Timeout values must come from configuration.

### 8.2 Support cancellation

Long-running operations should accept `AbortSignal`.

```ts
interface SpawnAgentOptions {
  signal?: AbortSignal;
}
```

### 8.3 Serialize state-changing operations when required

Operations affecting the same agent, task, lease, or surface must use:

- database transactions;
- compare-and-set;
- keyed mutexes;
- or another explicit concurrency mechanism.

Do not rely on “Node is single-threaded.”

### 8.4 Make commands idempotent

The following operations must support retries safely:

```text
agent registration
agent spawn request
message send
status update
artifact publish
agent release
disconnect cleanup
```

Use idempotency keys and persisted receipts.

### 8.5 Do not promise exactly-once delivery

Use:

```text
at-least-once delivery
+ acknowledgement
+ duplicate detection
+ idempotent handlers
```

---

## 9. Configuration rules

- Configuration is parsed once at application startup.
- Application services receive a typed configuration object.
- Do not read `process.env` throughout business logic.
- Environment variable access belongs in a dedicated configuration loader.
- Defaults must be visible and documented.
- Invalid configuration should fail fast.

```text
config/
  app-config.ts
  load-app-config.ts
  config-schema.ts
```

---

## 10. Logging and observability

### 10.1 Use structured logs

Every log entry should include relevant identifiers:

```ts
logger.info("Agent registered", {
  projectId,
  agentId,
  connectionId,
  persona,
});
```

### 10.2 Never use console output as state

`console.log` may be used temporarily during local debugging but must not be the system’s status mechanism.

Use structured lifecycle events and persisted audit records.

### 10.3 Do not log secrets or full prompts by default

Redact:

- broker tokens;
- registration tokens;
- environment secrets;
- provider credentials;
- sensitive user content.

---

## 11. Testing requirements

Testing is part of implementation, not a later phase.

### 11.1 Unit tests

Every application service, state machine, policy resolver, parser, and command builder must have unit tests.

Required unit-test areas:

```text
agent ID generation
orchestrator lease acquisition and fencing
agent state transitions
task state transitions
run state transitions
persona policy resolution
capability escalation rejection
message delivery normalization
idempotency handling
message deduplication
graceful release decisions
forced release decisions
artifact path generation
cmux output parsing
Pi lifecycle-to-status mapping
```

### 11.2 Contract tests

Every implementation of an interface must pass the same contract suite.

Example:

```ts
describeAgentRegistryContract(
  () => new InMemoryAgentRegistry(),
);

describeAgentRegistryContract(
  () => new SqliteAgentRegistry(testDatabase),
);
```

Required contract suites:

```text
AgentRegistry
MessageRepository
LeaseRepository
ArtifactStore
SurfaceManager
PiRuntimeAdapter
BrokerTransport
```

### 11.3 Integration tests

Integration tests should cover component boundaries:

```text
broker server + Unix socket client
broker + registry + persistence
spawn service + fake surface + fake runtime
Pi extension + fake broker
persona YAML + policy resolver
artifact store + filesystem
```

### 11.4 End-to-end tests

Use real Pi/cmux only in a small dedicated E2E suite.

Required E2E scenarios:

```text
spawn two agents
send independent messages
close one agent without affecting the other
reject second orchestrator
gracefully release an idle agent
defer release of a working agent
force-release a working agent
restore broker state after restart
reconnect a surviving agent
```

### 11.5 Test naming

Use behavioural names:

```ts
it("rejects a second orchestrator while the existing lease is valid")
it("starts a normal turn when a message is delivered to an idle agent")
it("queues follow-up input while the agent is working")
it("closes only the requested cmux surface")
```

### 11.6 Test isolation

- Tests must not depend on execution order.
- Tests must not use production state directories.
- Use temporary directories.
- Use deterministic clocks and ID generators.
- Avoid arbitrary sleeps; use controllable fake clocks or event synchronization.

---

## 12. Test doubles

Prefer explicit fakes over heavy mocking.

Examples:

```text
FakeClock
DeterministicIdGenerator
InMemoryAgentRegistry
InMemoryMessageRepository
FakeSurfaceManager
FakePiRuntimeAdapter
RecordingAuditLogger
```

Use mocks mainly to verify a narrow interaction, not to reproduce entire systems.

A service requiring more than five heavily mocked dependencies is a design smell.

---

## 13. Code quality requirements

### TypeScript

- Enable `strict`.
- Enable `noUncheckedIndexedAccess`.
- Enable `exactOptionalPropertyTypes`.
- Do not use `any`.
- Use `unknown` at untrusted boundaries and validate it.
- Avoid type assertions except in validated constructors.
- Prefer readonly properties and immutable return values.
- Export the smallest possible public API.

Recommended compiler settings:

```json
{
  "compilerOptions": {
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "noImplicitReturns": true
  }
}
```

### Naming

- Use domain-specific names.
- Boolean names begin with `is`, `has`, `can`, or `should`.
- Commands use verbs: `spawnAgent`, `releaseAgent`.
- Records/entities use nouns: `AgentRecord`, `TaskRecord`.
- Avoid abbreviations except established terms such as `id`, `IPC`, `SDK`.

### Comments

Comments explain:

- why a decision exists;
- a non-obvious invariant;
- protocol or concurrency behaviour;
- a workaround with a source or issue reference.

Comments must not narrate obvious code.

---

## 14. Dependency rules

Allowed dependency direction:

```text
contracts
   ↑
domain
   ↑
application
   ↑
presentation / infrastructure
```

Business logic must not import from:

```text
cmux concrete implementation
Pi SDK concrete implementation
Unix socket implementation
SQLite driver
filesystem implementation
CLI framework
```

Use automated dependency-boundary checks.

Recommended tools:

```text
eslint import restrictions
dependency-cruiser
madge for circular dependencies
```

Circular dependencies are forbidden.

---

## 15. CI quality gates

A pull request must fail when any of the following occurs:

- TypeScript compilation fails.
- Linting fails.
- Unit or contract tests fail.
- Coverage falls below the agreed threshold.
- A source file exceeds the hard size limit.
- Cyclomatic complexity exceeds the hard threshold.
- Circular dependencies are detected.
- Forbidden package dependency direction is detected.
- Public contract changes are not documented.
- New application logic has no tests.

Suggested starting coverage thresholds:

```text
Statements: 85%
Branches:   80%
Functions:  85%
Lines:      85%
```

Critical modules should target 95% branch coverage:

```text
state machines
authorization
lease fencing
message deduplication
release logic
persona capability resolution
```

Coverage is a guardrail, not proof of correctness. Tests must assert meaningful behaviour.

---

## 16. Pull request size and sequencing

Implementation should be delivered in small, reviewable changes.

Preferred pull request size:

```text
under 500 changed lines excluding generated files and lockfiles
```

Each pull request should implement one coherent slice.

Examples:

```text
PR 1: shared agent and task contracts
PR 2: agent registry interface + in-memory implementation
PR 3: orchestrator lease service + tests
PR 4: Unix socket protocol contracts
PR 5: broker registration flow
PR 6: persona schema and policy resolver
PR 7: cmux surface adapter
PR 8: Pi lifecycle status adapter
```

Do not submit “implement entire multi-agent system” as one pull request.

---

## 17. Mandatory implementation-agent workflow

Before writing code, the implementation agent must:

1. Identify the bounded component being changed.
2. List the files it plans to create or modify.
3. Define or update the relevant interface.
4. Define expected failure cases.
5. Define unit-test cases.
6. Confirm dependency direction.
7. Implement the smallest complete slice.
8. Run tests and static checks.
9. Report created files and architectural decisions.

The agent must not:

- place multiple components in one file for convenience;
- create a generic manager containing unrelated operations;
- bypass an interface by importing a concrete implementation;
- defer all tests until the end;
- introduce a dependency cycle;
- create a new generic `utils.ts`;
- change public contracts silently;
- combine protocol handling, persistence, and domain logic;
- add speculative abstractions with no immediate use;
- refactor unrelated modules during a feature change.

---

## 18. Required response format from the implementation agent

For each implementation step, the agent must report:

```text
Scope
- What bounded component was implemented.

Files created
- path/to/file.ts — responsibility
- path/to/file.test.ts — tested behaviours

Files modified
- path/to/file.ts — reason

Interfaces
- Added or changed contracts.

Tests
- Unit tests added.
- Contract tests added.
- Integration tests added.
- Commands executed and results.

Architecture checks
- File sizes.
- Dependency-boundary result.
- Circular-dependency result.

Remaining work
- Explicitly deferred items.
```

This makes architectural drift visible immediately.

---

## 19. Definition of done

A component is complete only when:

- Its public interface is defined.
- Its implementation has one responsibility.
- Input is validated at boundaries.
- Errors are typed and mapped.
- Unit tests cover normal and failure behaviour.
- It passes the relevant contract test.
- Logs and observability are included.
- No forbidden dependency direction exists.
- File and complexity limits are respected.
- The implementation is documented through readable names and focused modules.
- The complete test suite passes.

---

## 20. Instruction to place in the main blueprint

Use the following as a mandatory implementation directive:

> Build this system as small, independently testable modules. Every major component must have an interface and a separate implementation. Do not place broker, registry, runtime, cmux, persona, tool, artifact, or task logic in the same file. Source files should normally remain under 200 lines and must not exceed 350 lines without an explicit documented reason. Keep Pi-, cmux-, storage-, and transport-specific code behind adapters. Add unit tests with each component, shared contract tests for interchangeable implementations, and a small E2E suite for real Pi/cmux workflows. CI must reject circular dependencies, forbidden dependency directions, untested application logic, excessive complexity, and oversized source files.
