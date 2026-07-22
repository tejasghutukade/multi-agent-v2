import { describe, expect, it } from "vitest";

import { parseProjectId, parseSurfaceId } from "@contracts/ids";
import type { CreateSurfaceRequest } from "@contracts/ports/surface-manager";
import { DelegatingSurfaceManager } from "@broker-core/infrastructure/surface/delegating-surface-manager";
import { SafeSurfaceBackend } from "@broker-core/infrastructure/surface/safe-surface-backend";
import {
  createCmuxSurfaceBackend,
  parseNewSplitReply,
  ProcessCmuxCli,
  type CmuxCommandRunner,
} from "./index";

function createRequest(title: string): CreateSurfaceRequest {
  return { projectId: parseProjectId("p"), title, direction: "right" };
}

class FakeRunner implements CmuxCommandRunner {
  liveSurfacesByPane = new Map<string, Array<[string, string]>>();
  panes: string[] = [];
  newSplitReply =
    "OK surface=11111111-1111-1111-1111-111111111111 pane=22222222-2222-2222-2222-222222222222";
  runCalls: string[][] = [];

  async run(args: string[]): Promise<string> {
    this.runCalls.push(args);
    const cmd = args.includes("new-split")
      ? "new-split"
      : args.includes("list-panes")
        ? "list-panes"
        : args.includes("list-pane-surfaces")
          ? "list-pane-surfaces"
          : args.includes("rename-tab")
            ? "rename-tab"
            : args.includes("close-surface")
              ? "close-surface"
              : args[0]!;
    if (cmd === "new-split") return this.newSplitReply;
    if (cmd === "list-panes") {
      return this.panes.map((id) => `${id}`).join("\n");
    }
    if (cmd === "list-pane-surfaces") {
      const paneIdx = args.indexOf("--pane");
      const pane = paneIdx >= 0 ? args[paneIdx + 1] : undefined;
      if (pane && this.liveSurfacesByPane.has(pane)) {
        return (this.liveSurfacesByPane.get(pane) ?? [])
          .map(([id, title]) => `${id} ${title}`)
          .join("\n");
      }
      // Focused-pane only (legacy): empty unless explicitly seeded under ""
      return (this.liveSurfacesByPane.get("") ?? [])
        .map(([id, title]) => `${id} ${title}`)
        .join("\n");
    }
    return "";
  }

  runSync(_args: string[]): string {
    return "";
  }
}

describe("DelegatingSurfaceManager (SafeSurfaceBackend)", () => {
  it("creates and tracks a surface", async () => {
    const manager = new DelegatingSurfaceManager(new SafeSurfaceBackend());
    const handle = await manager.create(createRequest("reviewer"));
    expect(handle.surfaceId).toBeDefined();
    expect(await manager.exists(handle.surfaceId)).toBe(true);
    expect(await manager.list(parseProjectId("p"))).toHaveLength(1);
  });

  it("closes a surface", async () => {
    const manager = new DelegatingSurfaceManager(new SafeSurfaceBackend());
    const handle = await manager.create(createRequest("reviewer"));
    await manager.close(handle.surfaceId);
    expect(await manager.exists(handle.surfaceId)).toBe(false);
  });

  it("renames a surface title", async () => {
    const manager = new DelegatingSurfaceManager(new SafeSurfaceBackend());
    const handle = await manager.create(createRequest("reviewer"));
    await manager.rename(handle.surfaceId, "scout:abc");
    const listed = await manager.list(parseProjectId("p"));
    expect(listed[0]?.title).toBe("scout:abc");
  });

  it("reconciles expected surfaces against the safe in-memory set", async () => {
    const manager = new DelegatingSurfaceManager(new SafeSurfaceBackend());
    const live = await manager.create(createRequest("live"));
    const closed = parseSurfaceId("surf-closed");
    const result = await manager.reconcile(parseProjectId("p"), [live.surfaceId, closed]);
    expect(result.present).toContain(live.surfaceId);
    expect(result.missing).toContain(closed);
  });
});

describe("parseNewSplitReply", () => {
  it("parses surface=uuid replies", () => {
    expect(
      parseNewSplitReply(
        "OK surface=11111111-1111-1111-1111-111111111111 pane=22222222-2222-2222-2222-222222222222",
      ),
    ).toBe("11111111-1111-1111-1111-111111111111");
  });

  it("parses legacy OK uuid replies", () => {
    expect(parseNewSplitReply("OK 11111111-1111-1111-1111-111111111111")).toBe(
      "11111111-1111-1111-1111-111111111111",
    );
  });
});

describe("ProcessCmuxCli (real adapter, faked command runner)", () => {
  it("creates via new-split, renames, and exists even when list is pane-scoped elsewhere", async () => {
    const runner = new FakeRunner();
    // New surface lives in pane B; focused list (no --pane) is empty — the bug we hit.
    runner.panes = ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "22222222-2222-2222-2222-222222222222"];
    runner.liveSurfacesByPane.set("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", [
      ["bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", "orch"],
    ]);
    runner.liveSurfacesByPane.set("22222222-2222-2222-2222-222222222222", [
      ["11111111-1111-1111-1111-111111111111", "scout:1"],
    ]);

    const backend = createCmuxSurfaceBackend("cmux", runner);
    const handle = await backend.create(createRequest("scout:1"));
    expect(handle.surfaceId).toBe(parseSurfaceId("11111111-1111-1111-1111-111111111111"));
    expect(runner.runCalls[0]).toEqual(["--id-format", "uuids", "new-split", "right"]);
    expect(runner.runCalls[1]?.[0]).toBe("--id-format");
    expect(runner.runCalls[1]).toContain("rename-tab");
    // Critical: exists must be true even if focused-pane list would miss it.
    expect(await backend.exists(handle.surfaceId)).toBe(true);
  });

  it("exists finds surface by scanning all panes when not in known cache", async () => {
    const runner = new FakeRunner();
    runner.panes = ["pane-a", "pane-b"];
    // Use UUID panes
    runner.panes = ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"];
    runner.liveSurfacesByPane.set("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", [
      ["0277A8DA-C6BB-43BB-AD41-4FFBC90783CF", "scout"],
    ]);
    const backend = createCmuxSurfaceBackend("cmux", runner);
    expect(
      await backend.exists(parseSurfaceId("0277a8da-c6bb-43bb-ad41-4ffbc90783cf")),
    ).toBe(true);
  });

  it("passes relativeTo as --surface on new-split", async () => {
    const runner = new FakeRunner();
    const backend = createCmuxSurfaceBackend("cmux", runner);
    const relativeTo = parseSurfaceId("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
    await backend.create({ ...createRequest("scout"), relativeTo, direction: "down" });
    expect(runner.runCalls[0]).toEqual([
      "--id-format",
      "uuids",
      "new-split",
      "down",
      "--surface",
      String(relativeTo),
    ]);
  });

  it("closes a surface via close-surface", async () => {
    const runner = new FakeRunner();
    const backend = createCmuxSurfaceBackend("cmux", runner);
    const id = parseSurfaceId("11111111-1111-1111-1111-111111111111");
    await backend.close(id);
    expect(runner.runCalls[0]).toEqual([
      "--id-format",
      "uuids",
      "close-surface",
      "--surface",
      String(id),
    ]);
  });

  it("reconcile splits expected ids into present and missing", async () => {
    const runner = new FakeRunner();
    runner.panes = ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"];
    runner.liveSurfacesByPane.set("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", [
      ["11111111-1111-1111-1111-111111111111", "live"],
    ]);
    const backend = createCmuxSurfaceBackend("cmux", runner);
    const present = parseSurfaceId("11111111-1111-1111-1111-111111111111");
    const missing = parseSurfaceId("22222222-2222-2222-2222-222222222222");
    const result = await backend.reconcile(parseProjectId("p"), [present, missing]);
    expect(result.present).toEqual([present]);
    expect(result.missing).toEqual([missing]);
  });

  it("ProcessCmuxCli is constructible directly", () => {
    expect(new ProcessCmuxCli("cmux", new FakeRunner())).toBeDefined();
  });

  it("sendInput types into a surface via cmux send", async () => {
    const runner = new FakeRunner();
    const backend = createCmuxSurfaceBackend("cmux", runner);
    const id = parseSurfaceId("11111111-1111-1111-1111-111111111111");
    await backend.sendInput(id, "echo hi");
    expect(runner.runCalls[0]).toEqual(["send", "--surface", id, "echo hi"]);
  });

  it("sendKey injects a key via cmux send-key", async () => {
    const runner = new FakeRunner();
    const backend = createCmuxSurfaceBackend("cmux", runner);
    const id = parseSurfaceId("11111111-1111-1111-1111-111111111111");
    await backend.sendKey(id, "ctrl+c");
    expect(runner.runCalls[0]).toEqual(["send-key", "--surface", id, "ctrl+c"]);
  });

  it("runCommand sends text then enter", async () => {
    const runner = new FakeRunner();
    const backend = createCmuxSurfaceBackend("cmux", runner);
    const id = parseSurfaceId("11111111-1111-1111-1111-111111111111");
    await backend.runCommand(id, "cd /tmp && pi");
    expect(runner.runCalls).toEqual([
      ["send", "--surface", id, "cd /tmp && pi"],
      ["send-key", "--surface", id, "enter"],
    ]);
  });
});
