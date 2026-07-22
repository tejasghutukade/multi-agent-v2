/** Opt-in delivery tracing: MA2_DEBUG_DELIVERY=1 (or true). */
export function deliveryDebugEnabled(): boolean {
  const v = process.env.MA2_DEBUG_DELIVERY;
  return v === "1" || v === "true";
}

export function deliveryDebug(scope: string, ...args: unknown[]): void {
  if (!deliveryDebugEnabled()) return;
  console.error(`[ma2-delivery:${scope}]`, ...args);
}
