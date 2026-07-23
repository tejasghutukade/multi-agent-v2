import { describe, expect, it } from "vitest";

import {
  isNeedsPriorStage,
  isReworkRequested,
  isStageManifest,
} from "./run-result-data";

describe("run-result-data", () => {
  const rework = {
    kind: "rework-requested",
    targetStage: "scout",
    feedback: "Scout report missing keyPaths for auth",
  };

  const needsPrior = {
    kind: "needs-prior-stage",
    targetPersona: "scout",
    feedback: "Need scout to expand keyPaths before worker can proceed",
  };

  const scoutManifest = {
    kind: "stage-manifest",
    keyPaths: ["src/auth.ts", "src/session.ts"],
  };

  it("isReworkRequested is true for valid rework and false for other kinds", () => {
    expect(isReworkRequested(rework)).toBe(true);
    expect(isReworkRequested(scoutManifest)).toBe(false);
    expect(isReworkRequested(needsPrior)).toBe(false);
  });

  it("isNeedsPriorStage is true for valid board send-back and false for rework", () => {
    expect(isNeedsPriorStage(needsPrior)).toBe(true);
    expect(isNeedsPriorStage(rework)).toBe(false);
  });

  it("isStageManifest accepts a minimal scout manifest with only keyPaths", () => {
    expect(isStageManifest(scoutManifest)).toBe(true);
  });
});
