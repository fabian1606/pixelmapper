/**
 * Replay cache of engine packets (ABI 12), the state a host re-sends to a
 * fresh engine (worker respawn; the native `EngineCore` keeps the same rule
 * in Rust, `src-tauri/src/engine/core.rs`).
 *
 * - Full packets (every type except the deltas) replace the previous packet
 *   of their type; they replay in first-dispatch order.
 * - Deltas (0x1B channels, 0x1C layout) only change part of their base's
 *   state, so every one is kept in an ordered log; a full packet of the base
 *   type (0x15 for 0x1B, 0x14 for 0x1C) makes the logged deltas of that base
 *   obsolete and drops them.
 * - Replay = full packets, then the delta log in arrival order. Chaser
 *   configs are carried per DMX slot across layout syncs, so a newer full
 *   layout replayed before older channel deltas yields the same state.
 *
 * Deltas are never coalesced or skipped on the way to an engine either
 * (`isDeltaPacket`: the Tauri command lane and the native runner exempt them).
 */

/** Delta packet type → the full packet type it changes part of. */
export const DELTA_BASE_TYPE: ReadonlyMap<number, number> = new Map([
  [0x1b, 0x15], // TYPE_CHAN_DELTA → TYPE_CHAN_BIN
  [0x1c, 0x14], // TYPE_LAYOUT_DELTA → TYPE_LAYOUT_BIN
]);

/** True for delta packets (never coalesced, logged for replay). */
export function isDeltaPacket(packetType: number): boolean {
  return DELTA_BASE_TYPE.has(packetType);
}

/** One cached packet. */
export interface CachedPacket {
  packetType: number;
  payload: Uint8Array;
}

export class PacketReplay {
  /** Latest full packet per type, in first-dispatch order (`Map` keeps it). */
  private readonly full = new Map<number, Uint8Array>();
  /** Deltas since the last full packet of their base, in arrival order. */
  private deltas: CachedPacket[] = [];

  /** Records a dispatched packet (kept by reference; callers never modify it). */
  record(packetType: number, payload: Uint8Array): void {
    if (isDeltaPacket(packetType)) {
      this.deltas.push({ packetType, payload });
      return;
    }
    this.full.set(packetType, payload);
    // A full packet replaces everything its deltas changed.
    if (this.deltas.length > 0) this.deltas = this.deltas.filter(d => DELTA_BASE_TYPE.get(d.packetType) !== packetType);
  }

  /** Forgets everything (`reset`). */
  clear(): void {
    this.full.clear();
    this.deltas = [];
  }

  /** Packets to replay: full packets in first-dispatch order, then the deltas. */
  entries(): CachedPacket[] {
    const out: CachedPacket[] = [];
    for (const [packetType, payload] of this.full) out.push({ packetType, payload });
    return out.concat(this.deltas);
  }
}
