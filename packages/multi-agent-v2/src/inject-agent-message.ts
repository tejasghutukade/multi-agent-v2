/**
 * Inject a broker-delivered AgentMessage into the Pi session.
 * Always pass deliverAs: "followUp" (matches prototype + Pi extension guidance).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import type { AgentMessage } from "@contracts/messages";

import { deliveryDebug } from "./delivery-debug.js";
import { sleep } from "./ready-delay.js";

const INJECT_ATTEMPTS = 3;
const INJECT_RETRY_MS = 2000;

export function formatInboundAgentMessage(
  message: AgentMessage,
  options?: { kindLabel?: string; footer?: string },
): string {
  const meta = message.body.metadata ?? {};
  if (meta.kind === "run_result_notify") {
    return [
      `[Run result from ${message.from}]`,
      `outcome: ${String(meta.outcome ?? "")}`,
      `summary: ${String(meta.summary ?? message.body.text ?? "")}`,
      `taskId: ${String(meta.taskId ?? message.taskId ?? "")}`,
      `runId: ${String(meta.runId ?? message.runId ?? "")}`,
      "",
      "Use this result to answer the user. Do not poll get_task_status.",
    ].join("\n");
  }
  const title = message.body.metadata?.["title"];
  const kind =
    options?.kindLabel ??
    (message.type === "question" ? "Question" : message.type === "task" ? "Task" : "Message");
  const lines = [
    `[${kind} from ${message.from} via the multi-agent broker (message ${message.messageId})]`,
    ...(typeof title === "string" && title ? [title, ""] : []),
    message.body.text ?? "",
  ];
  if (options?.footer) {
    lines.push("", options.footer);
  }
  return lines.join("\n");
}

/**
 * Inject text into the Pi session. Always passes deliverAs: "followUp".
 * When idle, Pi starts a turn immediately; when streaming, it queues.
 * Retries up to 3 times with 2s gaps when still "already processing", then throws.
 */
export async function injectText(
  pi: ExtensionAPI,
  text: string,
  isBusy: () => boolean,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < INJECT_ATTEMPTS; attempt++) {
    if (attempt > 0) await sleep(INJECT_RETRY_MS);
    try {
      const busy = isBusy();
      deliveryDebug(
        "inject-text",
        "sendUserMessage call",
        `attempt=${attempt + 1}`,
        `busy=${busy}`,
        `deliverAs=followUp`,
        `chars=${text.length}`,
        `preview=${JSON.stringify(text.slice(0, 60))}`,
      );
      pi.sendUserMessage(text, { deliverAs: "followUp" });
      return;
    } catch (error) {
      lastError = error;
      const msg = error instanceof Error ? error.message : String(error);
      if (!/already processing/i.test(msg)) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function injectAgentMessage(
  pi: ExtensionAPI,
  message: AgentMessage,
  options?: {
    kindLabel?: string;
    footer?: string;
    isBusy?: () => boolean;
  },
): Promise<void> {
  const text = formatInboundAgentMessage(message, options);
  await injectText(pi, text, options?.isBusy ?? (() => false));
}

export type PendingInjectItem = {
  messageId: string;
  text: string;
  onSuccess: () => Promise<void>;
};

/**
 * Local pending queue: hold broker messages until the Pi agent is idle,
 * inject, then let the caller ack. No ack on failure (mailbox can replay).
 */
export class IdleGatedInjectQueue {
  private busy = false;
  private readonly items = new Map<string, PendingInjectItem>();
  /** Injected (or in-flight) ids for this session — blocks broker re-push duplicates. */
  private readonly seenIds = new Set<string>();
  private draining: Promise<void> | null = null;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly logPrefix = "[ma2]",
  ) {}

  get isBusy(): boolean {
    return this.busy;
  }

  markBusy(): void {
    this.busy = true;
  }

  markIdle(): Promise<void> {
    this.busy = false;
    return this.drain();
  }

  enqueue(item: PendingInjectItem): void {
    if (this.seenIds.has(item.messageId) || this.items.has(item.messageId)) {
      deliveryDebug(
        "inject-queue",
        "SKIP duplicate enqueue",
        `messageId=${item.messageId}`,
        `busy=${this.busy}`,
        `pending=${this.items.size}`,
        `seen=${this.seenIds.size}`,
      );
      return;
    }
    this.seenIds.add(item.messageId);
    this.items.set(item.messageId, item);
    deliveryDebug(
      "inject-queue",
      "ENQUEUE",
      `messageId=${item.messageId}`,
      `busy=${this.busy}`,
      `pending=${this.items.size}`,
    );
    if (!this.busy) void this.drain();
  }

  private async drain(): Promise<void> {
    if (this.draining) return this.draining;
    this.draining = this.runDrain().finally(() => {
      this.draining = null;
      if (!this.busy && this.items.size > 0) void this.drain();
    });
    return this.draining;
  }

  private async runDrain(): Promise<void> {
    while (!this.busy && this.items.size > 0) {
      const next = this.items.entries().next().value;
      if (!next) break;
      const [id, item] = next;
      this.items.delete(id);
      try {
        deliveryDebug("inject-queue", "INJECT start", `messageId=${id}`, `busy=${this.busy}`);
        await injectText(this.pi, item.text, () => this.busy);
        deliveryDebug("inject-queue", "INJECT ok", `messageId=${id}`);
        await item.onSuccess();
        deliveryDebug("inject-queue", "ACK ok", `messageId=${id}`);
      } catch (err) {
        // Allow a later broker redelivery / reconnect replay to retry.
        this.seenIds.delete(id);
        deliveryDebug("inject-queue", "INJECT fail (seen cleared)", `messageId=${id}`, String(err));
        console.error(
          `${this.logPrefix} inject failed after retries (message ${id}):`,
          String(err),
        );
      }
    }
  }
}
