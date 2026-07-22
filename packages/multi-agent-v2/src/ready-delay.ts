/** Extra settle time after resources_discover before broker/connector work. */
const DEFAULT_READY_DELAY_MS = 5_000;

/**
 * Shared delay for orchestrator broker boot and specialist connector connect.
 * Env: MA2_READY_DELAY_MS (preferred), or MA2_CONNECTOR_READY_DELAY_MS.
 */
export function readyDelayMs(): number {
  const raw = process.env.MA2_READY_DELAY_MS ?? process.env.MA2_CONNECTOR_READY_DELAY_MS;
  if (raw === undefined || raw === "") return DEFAULT_READY_DELAY_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_READY_DELAY_MS;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
