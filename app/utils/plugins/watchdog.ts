/**
 * Worker watchdog (ADR §6.7, plan P3.10).
 *
 * Every message of the engine worker is a heartbeat (previews at display
 * rate, plus a dedicated `heartbeat` every 250 ms). A plugin stuck in a loop
 * the budget instrumentation did not catch would freeze the worker; when no
 * heartbeat arrives for `timeoutMs`, `onStall` fires once (the owner
 * terminates and respawns the worker). Checking stops while the page is
 * hidden (browsers throttle workers' timers there).
 *
 * Legitimate long work: before a task that runs no plugin code but may take
 * long (canvas draw blocked on the GPU process, a large layout packet, a
 * full canvas scene, the replay of a respawned worker) the worker posts a
 * busy notice (`busy()`); until its next message the silence limit is
 * `busyTimeoutMs` instead of `timeoutMs`. Plugin code (the render tick) is
 * never announced, so a runaway plugin is still caught after `timeoutMs`.
 *
 * A blocked MAIN thread is not a stall: its heartbeats wait in the message
 * queue, and the first check after the block may run before them. A check
 * that ran late (more than two intervals after the previous one) therefore
 * never fires: a block longer than `timeoutMs` re-baselines (the worker gets
 * another `timeoutMs` to show up), a shorter one leaves the decision to the
 * next on-time check, after the queued heartbeats were handled.
 */
export interface WatchdogOptions {
  /** Silence before a stall is declared (default 1 000 ms). */
  timeoutMs?: number;
  /** Silence allowed after a busy notice (default 300 000 ms). */
  busyTimeoutMs?: number;
  /** Check interval (default 250 ms). */
  intervalMs?: number;
  /** Called once per stall. */
  onStall: () => void;
  /** Clock (tests). */
  now?: () => number;
}

export class Watchdog {
  private last = 0;
  /** False until the first heartbeat (worker start-up is not a stall). */
  private armed = false;
  /** True between a busy notice and the worker's next message. */
  private busyNow = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Time of the previous check (detects main-thread blocks). */
  private lastCheck = 0;
  private readonly timeoutMs: number;
  private readonly busyTimeoutMs: number;
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: WatchdogOptions) {
    this.timeoutMs = opts.timeoutMs ?? 1000;
    this.busyTimeoutMs = opts.busyTimeoutMs ?? 300_000;
    this.intervalMs = opts.intervalMs ?? 250;
    this.now = opts.now ?? (() => Date.now());
  }

  /** Records a heartbeat (also ends a busy period). */
  beat(): void {
    this.last = this.now();
    this.armed = true;
    this.busyNow = false;
  }

  /** Records a busy notice: a heartbeat, then up to `busyTimeoutMs` of silence is fine. */
  busy(): void {
    this.beat();
    this.busyNow = true;
  }

  /** Waits for the next heartbeat before checking again (e.g. after a respawn). */
  disarm(): void {
    this.armed = false;
    this.busyNow = false;
  }

  /** Starts watching (the first heartbeat arms it). */
  start(): void {
    this.stop();
    this.last = this.now();
    this.lastCheck = this.last;
    this.armed = false;
    this.busyNow = false;
    this.timer = setInterval(() => this.check(), this.intervalMs);
  }

  /** Stops watching. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One check; exposed for tests. */
  check(): void {
    const now = this.now();
    const sinceCheck = now - this.lastCheck;
    this.lastCheck = now;
    if (!this.armed) return;
    // This check ran late: the main thread was blocked, not (necessarily)
    // the worker. Its heartbeats may still be queued behind this check.
    if (sinceCheck > this.timeoutMs) {
      this.last = now;
      return;
    }
    if (sinceCheck > 2 * this.intervalMs) return;
    if (typeof document !== 'undefined' && document.hidden) {
      this.last = now;
      return;
    }
    const limit = this.busyNow ? this.busyTimeoutMs : this.timeoutMs;
    if (now - this.last > limit) {
      this.last = now;
      this.busyNow = false;
      this.opts.onStall();
    }
  }
}
