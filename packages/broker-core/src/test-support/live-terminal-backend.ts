import { createCmuxSurfaceBackend } from "@broker/cmux";
import type { SurfaceBackend } from "@contracts/ports/surface-backend";

import type { RealCompositionOptions } from "../composition/composition-root";

export function withLiveTerminalBackend(
  options: RealCompositionOptions,
): RealCompositionOptions {
  if (!options.live || options.surfaceBackend || options.surfaceManager) return options;
  return { ...options, surfaceBackend: createCmuxSurfaceBackend() };
}

export function liveTerminalBackend(): SurfaceBackend {
  return createCmuxSurfaceBackend();
}
