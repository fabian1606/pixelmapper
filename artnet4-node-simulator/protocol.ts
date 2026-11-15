/**
 * Messages between the simulator process and its web page (WebSocket `/ws`).
 * DMX travels as a binary 512-byte message; everything else as JSON.
 */
import type { SlotRole } from './ofl-modes';

/** One device as the page sees it. */
export interface DeviceView {
  id: string;
  kind: 'bar' | 'head' | 'par';
  manufacturerName: string;
  modelName: string;
  uid: string;
  label: string;
  startAddress: number;
  footprint: number;
  personality: number;
  personalityName: string;
  personalityCount: number;
  identify: boolean;
  connected: boolean;
  /** Slot roles of the current personality. */
  slots: SlotRole[];
  pixelCount: number;
}

/** Server → page. */
export type ServerMessage = {
  type: 'rig';
  node: { listen: string; portAddress: number; stats: { polls: number; dmx: number; rdm: number; tod: number } };
  devices: DeviceView[];
};

/** Page → server: plug or unplug a device (changes the TOD). */
export type ClientMessage = { type: 'connect'; id: string; connected: boolean };
