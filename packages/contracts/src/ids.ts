import { InvalidIdentifierError } from "./errors";

export type ProjectId = string & { readonly __brand: "ProjectId" };
export type AgentId = string & { readonly __brand: "AgentId" };
export type PersonaId = string & { readonly __brand: "PersonaId" };
export type ConnectionId = string & { readonly __brand: "ConnectionId" };
export type SessionId = string & { readonly __brand: "SessionId" };
export type SurfaceId = string & { readonly __brand: "SurfaceId" };
export type WorkspaceId = string & { readonly __brand: "WorkspaceId" };
export type TaskId = string & { readonly __brand: "TaskId" };
export type RunId = string & { readonly __brand: "RunId" };
export type MessageId = string & { readonly __brand: "MessageId" };
export type ArtifactId = string & { readonly __brand: "ArtifactId" };
export type LeaseId = string & { readonly __brand: "LeaseId" };
export type InstanceId = string & { readonly __brand: "InstanceId" };

function parseId<T extends string>(value: string, kind: string): T {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new InvalidIdentifierError(kind, "must be a non-empty string");
  }
  return trimmed as T;
}

export const parseProjectId = (value: string): ProjectId => parseId<ProjectId>(value, "ProjectId");
export const parseAgentId = (value: string): AgentId => parseId<AgentId>(value, "AgentId");
export const parsePersonaId = (value: string): PersonaId => parseId<PersonaId>(value, "PersonaId");
export const parseConnectionId = (value: string): ConnectionId =>
  parseId<ConnectionId>(value, "ConnectionId");
export const parseSessionId = (value: string): SessionId => parseId<SessionId>(value, "SessionId");
export const parseSurfaceId = (value: string): SurfaceId => parseId<SurfaceId>(value, "SurfaceId");
export const parseWorkspaceId = (value: string): WorkspaceId =>
  parseId<WorkspaceId>(value, "WorkspaceId");
export const parseTaskId = (value: string): TaskId => parseId<TaskId>(value, "TaskId");
export const parseRunId = (value: string): RunId => parseId<RunId>(value, "RunId");
export const parseMessageId = (value: string): MessageId => parseId<MessageId>(value, "MessageId");
export const parseArtifactId = (value: string): ArtifactId =>
  parseId<ArtifactId>(value, "ArtifactId");
export const parseLeaseId = (value: string): LeaseId => parseId<LeaseId>(value, "LeaseId");
export const parseInstanceId = (value: string): InstanceId =>
  parseId<InstanceId>(value, "InstanceId");

export function orchestratorAgentId(projectId: ProjectId): AgentId {
  return parseAgentId(`${projectId}:orchestrator`);
}

export function stageRouterAgentId(projectId: ProjectId): AgentId {
  return parseAgentId(`${projectId}:stage-router`);
}

export function specialistAgentId(
  projectId: ProjectId,
  persona: PersonaId,
  suffix: string,
): AgentId {
  return parseAgentId(`${projectId}:${persona}:${suffix}`);
}
