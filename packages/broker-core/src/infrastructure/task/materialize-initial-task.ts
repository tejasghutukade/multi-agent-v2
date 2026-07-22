import type { AgentId, ProjectId, TaskId } from "@contracts/ids";
import type { ResolvedAgentTask } from "@contracts/ports/broker-client";
import type { TaskRecord } from "@contracts/tasks";

export interface MaterializeInitialTaskInput {
  taskId: TaskId;
  projectId: ProjectId;
  agentId: AgentId;
  initialTask: ResolvedAgentTask;
  idempotencyKey: string;
  now: string;
}

export function buildInitialTaskRecord(input: MaterializeInitialTaskInput): TaskRecord {
  const { initialTask } = input;
  const hasDeps = Array.isArray(initialTask.dependsOn) && initialTask.dependsOn.length > 0;
  return {
    taskId: input.taskId,
    projectId: input.projectId,
    title: initialTask.title,
    status: hasDeps ? "created" : "assigned",
    assignedAgentId: input.agentId,
    dependsOn: initialTask.dependsOn ?? [],
    idempotencyKey: input.idempotencyKey,
    ...(initialTask.outputArtifacts ? { outputArtifacts: initialTask.outputArtifacts } : {}),
    ...(initialTask.inputArtifacts ? { inputArtifacts: initialTask.inputArtifacts } : {}),
    createdAt: input.now,
    updatedAt: input.now,
  };
}
