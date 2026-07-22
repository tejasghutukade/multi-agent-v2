import { BrokerClientMessageDeliveryService } from "@broker-core/application/client-message-delivery-service";
import { InMemoryConnectionIdentityRegistry } from "@broker-core/infrastructure/connection-identity/in-memory-connection-identity-registry";
import { InMemoryMessageRepository } from "@broker-core/infrastructure/in-memory/in-memory-message-repository";
import { InMemoryTaskRepository } from "@broker-core/infrastructure/in-memory/in-memory-task-repository";
import { InMemoryRunResultRepository } from "@broker-core/infrastructure/in-memory/in-memory-run-result-repository";
import { YamlPersonaManager } from "@broker-core/infrastructure/persona/yaml-persona-manager";
import { DelegatingSurfaceManager } from "@broker-core/infrastructure/surface/delegating-surface-manager";
import { SafeSurfaceBackend } from "@broker-core/infrastructure/surface/safe-surface-backend";
import { RepositoryTaskManager } from "@broker-core/infrastructure/task/repository-task-manager";
import { createCmuxSurfaceBackend } from "@broker/cmux";
import type { ClientMessageDeliveryService } from "@contracts/ports/client-message-delivery";
import type { ConnectionIdentityRegistry } from "@contracts/ports/connection-identity";
import type { PersonaManager } from "@contracts/ports/persona-manager";
import type { SurfaceManager } from "@contracts/ports/surface-manager";
import type { Clock } from "@contracts/ports/clock";
import { serializeAgentMessageNotification } from "@contracts/wire/agent-message-wire";

import type { PrototypeConfig } from "./config.js";
import { ProcessPiLauncher } from "./process-pi-launcher.js";
import { PrototypeTaskService } from "./prototype-task-service.js";
import { SpawnAgentService } from "./spawn-agent-service.js";

export interface PrototypeComposition {
  config: PrototypeConfig;
  registry: ConnectionIdentityRegistry;
  delivery: ClientMessageDeliveryService;
  personas: PersonaManager;
  surfaces: SurfaceManager;
  tasks: PrototypeTaskService;
  spawn: SpawnAgentService;
  writers: Map<string, (line: string) => boolean>;
}

const systemClock: Clock = {
  now: () => new Date().toISOString(),
};

export function createPrototypeComposition(config: PrototypeConfig): PrototypeComposition {
  const registry = new InMemoryConnectionIdentityRegistry();
  const writers = new Map<string, (line: string) => boolean>();
  const messages = new InMemoryMessageRepository();

  const delivery = new BrokerClientMessageDeliveryService(
    messages,
    (connectionId, message) => {
      const write = writers.get(connectionId);
      if (!write) return false;
      return write(serializeAgentMessageNotification(message));
    },
    systemClock,
  );

  const personas = new YamlPersonaManager(config.personasDir);
  const backend = config.live ? createCmuxSurfaceBackend() : new SafeSurfaceBackend();
  const surfaces = new DelegatingSurfaceManager(backend);
  const launcher = new ProcessPiLauncher(surfaces);
  const tasks = new PrototypeTaskService(
    new RepositoryTaskManager(new InMemoryTaskRepository()),
    new InMemoryRunResultRepository(),
    config.projectId,
    systemClock,
  );
  const spawn = new SpawnAgentService(personas, surfaces, launcher, delivery, tasks, config);

  return { config, registry, delivery, personas, surfaces, tasks, spawn, writers };
}
