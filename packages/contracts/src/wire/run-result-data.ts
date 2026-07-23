export const STAGE_MANIFEST_KIND = "stage-manifest" as const;
export const REWORK_REQUESTED_KIND = "rework-requested" as const;
export const NEEDS_PRIOR_STAGE_KIND = "needs-prior-stage" as const;

export type StageManifestData = {
  kind: typeof STAGE_MANIFEST_KIND;
  keyPaths?: string[];
  openQuestions?: string[];
  decisions?: string[];
  blockers?: string[];
};

export type ReworkRequestedData = {
  kind: typeof REWORK_REQUESTED_KIND;
  targetStage: string;
  feedback: string;
};

export type NeedsPriorStageData = {
  kind: typeof NEEDS_PRIOR_STAGE_KIND;
  targetPersona: string;
  feedback: string;
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalStringArray(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) && value.every((item) => typeof item === "string"));
}

export function isStageManifest(value: unknown): value is StageManifestData {
  if (!isRecord(value) || value.kind !== STAGE_MANIFEST_KIND) {
    return false;
  }
  return (
    isOptionalStringArray(value.keyPaths) &&
    isOptionalStringArray(value.openQuestions) &&
    isOptionalStringArray(value.decisions) &&
    isOptionalStringArray(value.blockers)
  );
}

export function isReworkRequested(value: unknown): value is ReworkRequestedData {
  return (
    isRecord(value) &&
    value.kind === REWORK_REQUESTED_KIND &&
    typeof value.targetStage === "string" &&
    typeof value.feedback === "string"
  );
}

export function isNeedsPriorStage(value: unknown): value is NeedsPriorStageData {
  return (
    isRecord(value) &&
    value.kind === NEEDS_PRIOR_STAGE_KIND &&
    typeof value.targetPersona === "string" &&
    typeof value.feedback === "string"
  );
}
