/**
 * Watchdog arming: start-up, respawns, main-thread blocks and announced
 * long tasks (busy notices) are not stalls; silence after a heartbeat is.
 */
import { describe, it, expect, vi } from 'vitest';
import { Watchdog } from './watchdog';

/** A watchdog on a manual clock. */
function setup() {
  let t = 0;
  const onStall = vi.fn();
  const wd = new Watchdog({ onStall, timeoutMs: 1000, now: () => t });
  wd.start();
  wd.stop(); // checks are driven manually
  /** Advances in on-time check steps (250 ms) for `ms`, checking after each. */
  const run = (ms: number) => { for (let left = ms; left > 0; left -= 250) { t += Math.min(250, left); wd.check(); } };
  return { wd, onStall, advance: (ms: number) => { t += ms; }, run };
}

describe('Watchdog', () => {
  it('does not fire before the first heartbeat (slow worker start-up)', () => {
    const { wd, onStall, advance } = setup();
    advance(5000);
    wd.check();
    expect(onStall).not.toHaveBeenCalled();
  });

  it('fires once after silence following a heartbeat', () => {
    const { wd, onStall, run } = setup();
    wd.beat();
    run(1000);
    expect(onStall).not.toHaveBeenCalled();
    run(250);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it('waits for the next heartbeat after disarm (respawn)', () => {
    const { wd, onStall, advance, run } = setup();
    wd.beat();
    wd.disarm();
    advance(5000);
    wd.check();
    expect(onStall).not.toHaveBeenCalled();
    wd.beat();
    run(1500);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it('does not fire when the MAIN thread was blocked (the check itself ran late)', () => {
    const { wd, onStall, advance } = setup();
    wd.beat();
    advance(250);
    wd.check();
    // 1.5 s main-thread block: the next check runs late, heartbeats still queued.
    advance(1500);
    wd.check();
    expect(onStall).not.toHaveBeenCalled();
    // The queued heartbeats arrive.
    wd.beat();
    advance(250);
    wd.check();
    expect(onStall).not.toHaveBeenCalled();
    // A worker that stays silent is still detected.
    for (let i = 0; i < 5; i++) { advance(250); wd.check(); }
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it('does not fire on the late check after a main-thread block shorter than the timeout', () => {
    const { wd, onStall, advance, run } = setup();
    wd.beat();
    run(500);
    // 900 ms block: the check after it runs before the queued heartbeats.
    advance(900);
    wd.check();
    expect(onStall).not.toHaveBeenCalled();
    wd.beat();
    run(750);
    expect(onStall).not.toHaveBeenCalled();
    // A silent worker is still detected by the next on-time checks.
    run(500);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it('allows long silence after a busy notice, until the worker speaks again', () => {
    const { wd, onStall, run } = setup();
    wd.busy();
    // A 20 s canvas draw / layout sync / replay.
    run(20_000);
    expect(onStall).not.toHaveBeenCalled();
    // The next message (idle notice, heartbeat) restores the normal limit:
    // a plugin stuck in the following render tick is caught after 1 s.
    wd.beat();
    run(1250);
    expect(onStall).toHaveBeenCalledTimes(1);
  });

  it('still fires when a busy period exceeds its own limit', () => {
    let t = 0;
    const onStall = vi.fn();
    const wd = new Watchdog({ onStall, timeoutMs: 1000, busyTimeoutMs: 5000, now: () => t });
    wd.start();
    wd.stop();
    wd.busy();
    for (let i = 0; i < 22; i++) { t += 250; wd.check(); }
    expect(onStall).toHaveBeenCalledTimes(1);
  });
});
