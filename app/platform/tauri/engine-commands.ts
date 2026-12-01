/**
 * Ordered command lane to the native engine host (ADR 0005 P5).
 *
 * Tauri runs `async` commands as separate tasks, so two `invoke`s sent back
 * to back may reach the engine out of order — a stale fader override could
 * then win over a newer one, or a dispatch could land before `engine_reset`.
 * This lane keeps one engine command in flight and sends the next when it
 * settled; the engine commands only queue and return, so a round trip is
 * short (no waiting for a frame).
 *
 * State commands carry a key (packet type, modifiers, tempo, sinks, …): a
 * command queued directly behind one with the same key replaces it — the
 * same rule as the engine thread's own coalescing (`command.rs`), so order
 * across different kinds never changes. Delta packets (0x1B, 0x1C) carry no
 * key: each changes only part of the state, so none may be dropped.
 */

/** One queued command. */
interface QueuedCommand {
  /** Coalescing key; null = always sent. */
  key: string | null;
  /** Sends the command (an `invoke`). */
  run: () => Promise<unknown>;
}

export class CommandLane {
  private readonly queue: QueuedCommand[] = [];
  private inFlight = false;
  private closed = false;

  /** @param onError Called with a failed command's error (the lane continues). */
  constructor(private readonly onError: (error: unknown) => void) {}

  /** Queues a command (see file comment for `key`). Ignored after `close`. */
  push(key: string | null, run: () => Promise<unknown>): void {
    if (this.closed) return;
    const tail = this.queue[this.queue.length - 1];
    if (key !== null && tail && tail.key === key) tail.run = run;
    else this.queue.push({ key, run });
    this.pump();
  }

  /** Commands waiting behind the one in flight (tests, diagnostics). */
  get pending(): number {
    return this.queue.length;
  }

  /** Drops everything queued and ignores further commands (fatal failure). */
  close(): void {
    this.closed = true;
    this.queue.length = 0;
  }

  /** Sends the next command if none is in flight. */
  private pump(): void {
    if (this.inFlight) return;
    const next = this.queue.shift();
    if (!next) return;
    this.inFlight = true;
    let sent: Promise<unknown>;
    try {
      sent = next.run();
    }
    catch (e) {
      sent = Promise.reject(e);
    }
    sent
      .catch(e => this.onError(e))
      .finally(() => {
        this.inFlight = false;
        this.pump();
      });
  }
}
