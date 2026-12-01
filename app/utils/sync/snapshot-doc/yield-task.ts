/**
 * Yield to the event loop between slices of long work (input, rendering and
 * timers run in between). A message-channel task avoids the 4 ms clamp of
 * nested `setTimeout(0)`; without `MessageChannel` it falls back to a timer.
 */
export function yieldTask(): Promise<void> {
  if (typeof MessageChannel === 'undefined') return new Promise(resolve => setTimeout(resolve, 0));
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

/** Length of one slice of sliced persistence work (ms). */
export const SLICE_MS = 8;

/** Runs `step(deadline)` in slices until it returns true. */
export async function runSliced(step: (deadline: number) => boolean, isCancelled: () => boolean = () => false): Promise<void> {
  while (!isCancelled() && !step(performance.now() + SLICE_MS)) await yieldTask();
}
