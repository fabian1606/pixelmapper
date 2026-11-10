import { startLongTaskMonitor } from '~/utils/long-task-monitor';

/**
 * Dev-only long-task monitor (ADR 0005 D8): logs main-thread tasks over
 * 50 ms as `[perf] long task …`. Production builds drop the body
 * (`import.meta.dev` is statically false there).
 */
export default defineNuxtPlugin(() => {
  if (!import.meta.dev) return;
  const stop = startLongTaskMonitor();
  // Vite HMR re-runs plugins: stop the previous monitor first.
  import.meta.hot?.dispose(stop);
});
