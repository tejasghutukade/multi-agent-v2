import type { AgentId, PersonaId, ProjectId, SurfaceId, TaskId } from "@contracts/ids";
import type { PersonaDefinition } from "@contracts/persona";
import type { ResolvedLaunchConfig } from "@contracts/ports/pi-runtime-adapter";

export interface PersonaLaunchInput {
  agentId: AgentId;
  projectId: ProjectId;
  taskId?: TaskId;
  cwd?: string;
  surfaceId?: SurfaceId;
  brokerSocketPath?: string;
}

export function personaToLaunchConfig(
  persona: PersonaDefinition,
  input: PersonaLaunchInput,
): ResolvedLaunchConfig {
  const launch: ResolvedLaunchConfig = {
    agentId: input.agentId,
    personaId: persona.id as PersonaId,
    projectId: input.projectId,
  };
  if (input.taskId) launch.taskId = input.taskId;
  if (input.cwd) launch.cwd = input.cwd;
  if (input.surfaceId) launch.surfaceId = input.surfaceId;
  if (input.brokerSocketPath) launch.brokerSocketPath = input.brokerSocketPath;
  if (persona.systemPrompt) launch.systemPrompt = persona.systemPrompt;
  if (persona.model) launch.model = persona.model;
  if (persona.thinking) launch.thinkingLevel = persona.thinking;
  if (persona.tools) launch.tools = [...persona.tools];
  if (persona.skills) launch.skills = [...persona.skills];
  if (persona.extensions) launch.extensions = [...persona.extensions];
  return launch;
}
