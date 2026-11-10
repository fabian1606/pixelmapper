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
 * A blocked MAIN thread is not a stall: its heartbeats wait in the message
 * queue, and the first check after the block may run before them. A check
 * that itself ran late by more than `timeoutMs` therefore only re-baselines
 * (the worker gets another `timeoutMs` to show up).
 */
export interface WatchdogOptions {
  /** Silence before a stall is declared (default 1 000 ms). */
  timeoutMs?: number;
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
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Time of the previous check (detects main-thread blocks). */
  private lastCheck = 0;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly opts: WatchdogOptions) {
    this.timeoutMs = opts.timeoutMs ?? 1000;
    this.now = opts.now ?? (() => Date.now());
  }

  /** Records a heartbeat. */
  beat(): void {
    this.last = this.now();
    this.armed = true;
  }

  /** Waits for the next heartbeat before checking again (e.g. after a respawn). */
  disarm(): void {
    this.armed = false;
  }

  /** Starts watching (the first heartbeat arms it). */
  start(): void {
    this.stop();
    this.last = this.now();
    this.lastCheck = this.last;
    this.armed = false;
    this.timer = setInterval(() => this.check(), this.opts.intervalMs ?? 250);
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
    // This check ran late: the main thread was blocked, not the worker.
    if (sinceCheck > this.timeoutMs) {
      this.last = now;
      return;
    }
    if (typeof document !== 'undefined' && document.hidden) {
      this.last = this.now();
      return;
    }
    if (this.now() - this.last > this.timeoutMs) {
      this.last = this.now();
      this.opts.onStall();
    }
  }
}
