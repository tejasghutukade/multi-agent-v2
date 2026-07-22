import { randomUUID } from "node:crypto";

import {
  parseAgentId,
  parseMessageId,
  parsePersonaId,
  parseSurfaceId,
  type AgentId,
  type RunId,
  type SurfaceId,
  type TaskId,
} from "@contracts/ids";
import type { AgentMessage } from "@contracts/messages";
import type { ClientDeliveryOutcome, ClientMessageDeliveryService } from "@contracts/ports/client-message-delivery";
import type { PersonaManager } from "@contracts/ports/persona-manager";
import type { SurfaceManager } from "@contracts/ports/surface-manager";
import type { PersonaDefinition } from "@contracts/persona";
import { buildPiLaunchCommand } from "@broker-core/infrastructure/persona/build-pi-launch-command";
import { draftAgentMessage } from "@contracts/wire/agent-message-wire";

import type { PrototypeConfig } from "./config.js";
import { ProcessPiLauncher } from "./process-pi-launcher.js";
import {
  deriveTaskTitle,
  formatTaskDeliveryText,
  type PrototypeTaskService,
} from "./prototype-task-service.js";

const CONNECTOR_PLACEHOLDER = "prototype-connector";

export interface SpawnAgentRequest {
  personaId: string;
  messageText: string;
  from: AgentId;
}

export interface SpawnAgentResult {
  spawned: boolean;
  delivered: ClientDeliveryOutcome;
  surfaceId?: SurfaceId;
  agentId: AgentId;
  taskId: TaskId;
  runId: RunId;
  command?: string;
}

export interface ReleaseAgentResult {
  agentId: AgentId;
  released: boolean;
  surfaceId?: SurfaceId;
}

export class SpawnAgentService {
  private readonly surfacesByAgent = new Map<string, SurfaceId>();
  private lastSpecialistSurface: SurfaceId | undefined;

  constructor(
    private readonly personas: PersonaManager,
    private readonly surfaces: SurfaceManager,
    private readonly launcher: ProcessPiLauncher,
    private readonly delivery: ClientMessageDeliveryService,
    private readonly tasks: PrototypeTaskService,
    private readonly config: PrototypeConfig,
  ) {}

  async listAgents(): Promise<
    Array<{ id: string; name: string; role: string; description: string; live: boolean }>
  > {
    const list = await this.personas.list();
    return list.map((p) => {
      const id = String(p.id);
      return {
        id,
        name: p.name,
        role: p.role,
        description: p.description,
        live: this.delivery.isConnected(parseAgentId(id)),
      };
    });
  }

  async spawn(request: SpawnAgentRequest): Promise<SpawnAgentResult> {
    const personaId = parsePersonaId(request.personaId);
    const persona = await this.personas.get(personaId);
    if (!persona) {
      throw new Error(`unknown persona: ${request.personaId}`);
    }

    const agentId = parseAgentId(String(persona.id));
    const active = await this.tasks.materialize(
      agentId,
      deriveTaskTitle(request.messageText),
      request.messageText,
    );
    const deliveryText = formatTaskDeliveryText(active.taskId, request.messageText);
    const message = this.buildMessage(agentId, request.from, deliveryText);
    const delivered = await this.delivery.deliver(message);

    if (this.delivery.isConnected(agentId)) {
      return {
        spawned: false,
        delivered,
        agentId,
        taskId: active.taskId,
        runId: active.runId,
      };
    }

    const orchSurfaceEnv = process.env.MA2_ORCH_SURFACE_ID?.trim() ?? process.env.CMUX_SURFACE_ID?.trim();
    const orchSurface = orchSurfaceEnv ? parseSurfaceId(orchSurfaceEnv) : undefined;
    const relativeTo = this.lastSpecialistSurface ?? orchSurface;
    const direction = this.lastSpecialistSurface ? "down" : "right";
    const paneTitle = String(agentId).includes(":")
      ? String(agentId).split(":").slice(-2).join(":")
      : String(agentId);

    const surface = await this.surfaces.create({
      projectId: this.config.projectId,
      title: paneTitle,
      direction,
      ...(relativeTo ? { relativeTo } : {}),
      cwd: this.config.projectLocation,
    });
    this.lastSpecialistSurface = surface.surfaceId;

    const command = buildPiLaunchCommand(this.personaForLaunch(persona), {
      isolateResources: true,
    });
    await this.launcher.runOnSurface(
      surface.surfaceId,
      this.launchEnv(agentId, persona),
      command,
      this.config.projectLocation,
    );

    this.surfacesByAgent.set(String(agentId), surface.surfaceId);

    return {
      spawned: true,
      delivered,
      surfaceId: surface.surfaceId,
      agentId,
      taskId: active.taskId,
      runId: active.runId,
      command,
    };
  }

  async release(agentId: AgentId): Promise<ReleaseAgentResult> {
    const key = String(agentId);
    const surfaceId = this.surfacesByAgent.get(key);
    if (!surfaceId) {
      return { agentId, released: false };
    }
    if (await this.surfaces.exists(surfaceId)) {
      await this.surfaces.sendKey(surfaceId, "ctrl+c").catch(() => undefined);
      await this.surfaces.close(surfaceId);
    }
    this.surfacesByAgent.delete(key);
    if (this.lastSpecialistSurface === surfaceId) {
      this.lastSpecialistSurface = undefined;
    }
    this.tasks.clearActive(agentId);
    if (this.delivery.isConnected(agentId)) {
      this.delivery.onClientDisconnected(agentId);
    }
    return { agentId, released: true, surfaceId };
  }

  private personaForLaunch(persona: PersonaDefinition): PersonaDefinition {
    const extensions = (persona.extensions ?? [])
      .filter((ext) => ext !== CONNECTOR_PLACEHOLDER)
      .concat([this.config.connectorExtensionPath]);
    return { ...persona, extensions };
  }

  private launchEnv(agentId: AgentId, persona: PersonaDefinition): Record<string, string> {
    return {
      MA2_PROJECT_ID: String(this.config.projectId),
      MA2_AGENT_ID: String(agentId),
      MA2_PERSONA_ID: String(persona.id),
      MA2_SOCKET_PATH: this.config.socketPath,
    };
  }

  private buildMessage(to: AgentId, from: AgentId, text: string): AgentMessage {
    return draftAgentMessage({
      projectId: this.config.projectId,
      from,
      to,
      text,
      messageId: parseMessageId(`msg-${randomUUID().slice(0, 8)}`),
      idempotencyKey: `idem-${randomUUID().slice(0, 8)}`,
    });
  }
}
