import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseAgentId, parsePersonaId, parseProjectId, parseSurfaceId } from "@contracts/ids";
import type { SurfaceBackend, SurfaceKey } from "@contracts/ports/surface-backend";
import type {
  CreateSurfaceRequest,
  SurfaceHandle,
  SurfaceReconciliation,
} from "@contracts/ports/surface-manager";
import type { ProjectId, SurfaceId } from "@contracts/ids";

import {
  buildSurfaceLaunchCommand,
  materializeSystemPromptFile,
  ProcessPiCli,
  resolveLaunchContext,
} from "./pi-cli.js";

class RecordingSurfaceBackend implements SurfaceBackend {
  readonly commands: Array<{ surfaceId: SurfaceId; command: string }> = [];

  async create(_input: CreateSurfaceRequest): Promise<SurfaceHandle> {
    return { surfaceId: parseSurfaceId("00000000-0000-4000-8000-000000000001"), title: "agent" };
  }

  async close(_surfaceId: SurfaceId): Promise<void> {}

  async rename(_surfaceId: SurfaceId, _title: string): Promise<void> {}

  async exists(_surfaceId: SurfaceId): Promise<boolean> {
    return true;
  }

  async list(_projectId: ProjectId): Promise<SurfaceHandle[]> {
    return [];
  }

  async reconcile(_projectId: ProjectId, _expected: SurfaceId[]): Promise<SurfaceReconciliation> {
    return { present: [], missing: [] };
  }

  async sendInput(surfaceId: SurfaceId, text: string): Promise<void> {
    this.commands.push({ surfaceId, command: text });
  }

  async sendKey(_surfaceId: SurfaceId, _key: SurfaceKey): Promise<void> {}

  async runCommand(surfaceId: SurfaceId, command: string): Promise<void> {
    this.commands.push({ surfaceId, command });
  }
}

describe("ProcessPiCli surface launch", () => {
  let tmp: string;
  let connectorExt: string;
  let prevConnectorExt: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pi-cli-"));
    connectorExt = join(tmp, ".pi", "extensions", "multi-agent-v2");
    mkdirSync(connectorExt, { recursive: true });
    writeFileSync(join(connectorExt, "package.json"), "{}");
    prevConnectorExt = process.env.MA2_CONNECTOR_EXT;
    process.env.MA2_CONNECTOR_EXT = connectorExt;
  });

  afterEach(() => {
    if (prevConnectorExt === undefined) delete process.env.MA2_CONNECTOR_EXT;
    else process.env.MA2_CONNECTOR_EXT = prevConnectorExt;
  });

  it("types env + connector extension into the surface pane", async () => {
    const surfaces = new RecordingSurfaceBackend();
    const cli = new ProcessPiCli(surfaces);
    const socketPath = join(tmp, ".pi", "multi-agent-v2", "broker.sock");
    mkdirSync(dirname(socketPath), { recursive: true });
    const surfaceId = parseSurfaceId("00000000-0000-4000-8000-000000000002");
    const launchCwd = join(tmp, "workspace");

    await cli.launch({
      agentId: parseAgentId("demo:reviewer:1"),
      personaId: parsePersonaId("reviewer"),
      projectId: parseProjectId("demo"),
      brokerSocketPath: socketPath,
      cwd: launchCwd,
      surfaceId,
      systemPrompt: "Review carefully.",
    });

    expect(surfaces.commands).toHaveLength(1);
    const command = surfaces.commands[0]?.command ?? "";
    expect(command).toContain(`cd '${launchCwd}' &&`);
    expect(command).toContain("MA2_PROJECT_ID='demo'");
    expect(command).toContain("MA2_AGENT_ID='demo:reviewer:1'");
    expect(command).toContain(`MA2_SOCKET_PATH='${socketPath}'`);
    expect(command).toContain("--no-extensions");
    expect(command).toContain("--no-skills");
    expect(command).toContain(`pi --no-extensions --no-skills --no-prompt-templates --extension '${connectorExt}'`);
    expect(command).not.toContain("Review carefully.");
    const promptPath = join(dirname(socketPath), "prompts", "demo_reviewer_1.system-prompt.txt");
    expect(command).toContain(`--system-prompt '${promptPath}'`);
    expect(existsSync(promptPath)).toBe(true);
    expect(readFileSync(promptPath, "utf8")).toBe("Review carefully.");
  });

  it("accepts MA2_CONNECTOR_EXT pointing at a connector file (pi install -l)", async () => {
    const connectorFile = join(tmp, "dist", "connector", "index.js");
    mkdirSync(dirname(connectorFile), { recursive: true });
    writeFileSync(connectorFile, "// connector");
    process.env.MA2_CONNECTOR_EXT = connectorFile;

    const surfaces = new RecordingSurfaceBackend();
    const cli = new ProcessPiCli(surfaces);
    const socketPath = join(tmp, ".pi", "multi-agent-v2", "broker.sock");
    mkdirSync(dirname(socketPath), { recursive: true });
    const surfaceId = parseSurfaceId("00000000-0000-4000-8000-000000000003");
    const launchCwd = join(tmp, "workspace");

    await cli.launch({
      agentId: parseAgentId("demo:reviewer:1"),
      personaId: parsePersonaId("reviewer"),
      projectId: parseProjectId("demo"),
      brokerSocketPath: socketPath,
      cwd: launchCwd,
      surfaceId,
      tools: ["read", "agent_publish_result"],
      systemPrompt: "Review and publish.",
    });

    const command = surfaces.commands[0]?.command ?? "";
    expect(command).toContain(`pi --no-extensions --no-skills --no-prompt-templates --extension '${connectorFile}'`);
    expect(command).toContain("--tools read,agent_publish_result");
    expect(command).not.toContain("Review and publish.");
    const promptPath = join(dirname(socketPath), "prompts", "demo_reviewer_1.system-prompt.txt");
    expect(command).toContain(`--system-prompt '${promptPath}'`);
    expect(readFileSync(promptPath, "utf8")).toBe("Review and publish.");
    expect(command).not.toContain(".pi/extensions/multi-agent-v2");
  });

  it("prefers connectorExtensionPath on launch config", async () => {
    const connectorFile = join(tmp, "explicit-connector.js");
    writeFileSync(connectorFile, "// connector");

    const surfaces = new RecordingSurfaceBackend();
    const cli = new ProcessPiCli(surfaces);
    const socketPath = join(tmp, ".pi", "multi-agent-v2", "broker.sock");
    mkdirSync(dirname(socketPath), { recursive: true });
    const surfaceId = parseSurfaceId("00000000-0000-4000-8000-000000000004");

    await cli.launch({
      agentId: parseAgentId("demo:reviewer:1"),
      personaId: parsePersonaId("reviewer"),
      projectId: parseProjectId("demo"),
      brokerSocketPath: socketPath,
      cwd: join(tmp, "workspace"),
      surfaceId,
      connectorExtensionPath: connectorFile,
      extensions: ["multi-agent-connector"],
    });

    const command = surfaces.commands[0]?.command ?? "";
    expect(command).toContain(`--extension '${connectorFile}'`);
    expect(command).toContain("--no-extensions");
    expect(command).not.toContain("multi-agent-connector");
  });

  it("resolveLaunchContext matches the surface command builder", () => {
    const socketPath = join(tmp, ".pi", "multi-agent-v2", "broker.sock");
    const launchCwd = join(tmp, "workspace");
    const ctx = resolveLaunchContext({
      agentId: parseAgentId("demo:reviewer:1"),
      personaId: parsePersonaId("reviewer"),
      projectId: parseProjectId("demo"),
      brokerSocketPath: socketPath,
      cwd: launchCwd,
    });

    expect(buildSurfaceLaunchCommand(launchCwd, ctx.env, ctx.piCommand)).toContain(
      `--extension '${connectorExt}'`,
    );
    expect(ctx.piCommand).toContain("--no-extensions");
  });

  it("fails LIVE surface spawn when the pane is missing (no detached fallback)", async () => {
    class MissingSurfaceBackend extends RecordingSurfaceBackend {
      override async exists(): Promise<boolean> {
        return false;
      }
    }
    const surfaces = new MissingSurfaceBackend();
    const cli = new ProcessPiCli(surfaces);
    const socketPath = join(tmp, ".pi", "multi-agent-v2", "broker.sock");
    mkdirSync(dirname(socketPath), { recursive: true });

    await expect(
      cli.launch({
        agentId: parseAgentId("demo:reviewer:1"),
        personaId: parsePersonaId("reviewer"),
        projectId: parseProjectId("demo"),
        brokerSocketPath: socketPath,
        cwd: join(tmp, "workspace"),
        surfaceId: parseSurfaceId("00000000-0000-4000-8000-000000000005"),
      }),
    ).rejects.toThrow(/refusing detached fallback/);
  });

  it("materializes multiline system prompts to a file for surface launches", async () => {
    const surfaces = new RecordingSurfaceBackend();
    const cli = new ProcessPiCli(surfaces);
    const socketPath = join(tmp, ".pi", "multi-agent-v2", "broker.sock");
    mkdirSync(dirname(socketPath), { recursive: true });
    const surfaceId = parseSurfaceId("00000000-0000-4000-8000-000000000006");
    const multilinePrompt = [
      "You are a reviewer specialist.",
      "Read the task, inspect the relevant code,",
      "and report issues.",
      "",
      "[spawn standing instructions]",
      "Prefer concise findings.",
    ].join("\n");

    await cli.launch({
      agentId: parseAgentId("demo:reviewer:1"),
      personaId: parsePersonaId("reviewer"),
      projectId: parseProjectId("demo"),
      brokerSocketPath: socketPath,
      cwd: join(tmp, "workspace"),
      surfaceId,
      systemPrompt: multilinePrompt,
    });

    expect(surfaces.commands).toHaveLength(1);
    const command = surfaces.commands[0]?.command ?? "";
    expect(command).not.toMatch(/\n/);
    expect(command).not.toContain("You are a reviewer specialist.");
    expect(command).not.toContain("Prefer concise findings.");
    const promptPath = join(dirname(socketPath), "prompts", "demo_reviewer_1.system-prompt.txt");
    expect(command).toContain(`--system-prompt '${promptPath}'`);
    expect(readFileSync(promptPath, "utf8")).toBe(multilinePrompt);
  });

  it("keeps prompt text in argv for non-surface launches (no prompt file)", () => {
    const socketPath = join(tmp, ".pi", "multi-agent-v2", "broker.sock");
    mkdirSync(dirname(socketPath), { recursive: true });
    const multilinePrompt = "Line one.\nLine two with standing notes.";
    const input = {
      agentId: parseAgentId("demo:reviewer:1"),
      personaId: parsePersonaId("reviewer"),
      projectId: parseProjectId("demo"),
      brokerSocketPath: socketPath,
      cwd: join(tmp, "workspace"),
      systemPrompt: multilinePrompt,
    };
    const ctx = resolveLaunchContext(input);
    expect(ctx.piCliArgs).toContain(multilinePrompt);
    expect(ctx.piCommand).toContain(multilinePrompt);
    const promptPath = join(dirname(socketPath), "prompts", "demo_reviewer_1.system-prompt.txt");
    expect(existsSync(promptPath)).toBe(false);

    const materialized = materializeSystemPromptFile(input);
    expect(materialized.systemPrompt).toBe(promptPath);
    expect(readFileSync(promptPath, "utf8")).toBe(multilinePrompt);
  });
});
