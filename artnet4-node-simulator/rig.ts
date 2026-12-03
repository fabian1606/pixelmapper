/**
 * The simulated rig: which library fixtures hang on the simulated node, and
 * the mutable per-device state RDM can read and change (address,
 * personality, label, identify, connected).
 *
 * Definitions come from `fixture-library/` (own fixtures) with the OFL clone
 * `ofl-data/fixtures/` as fallback, the same overlay the app uses — so the
 * app's RDM auto-match finds them.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { personalityModes, resolveMode } from './ofl-modes';
import type { OflFixture, ResolvedMode } from './ofl-modes';

// ── Rig configuration ──────────────────────────────────────────────────────

/** One fixture type of the rig and how many of it hang on the node. */
export interface RigEntry {
  /** `<manufacturer>/<fixture>` key of the library. */
  fixture: string;
  count: number;
}

/** Default rig: a few bars, moving heads and pars that all carry RDM IDs. */
export const DEFAULT_RIG: RigEntry[] = [
  { fixture: 'botex-xb/x-tube-500', count: 2 },
  { fixture: 'botex-xb/x-tube-1000', count: 2 },
  { fixture: 'robe/robin-300e-wash', count: 2 },
  { fixture: 'martin/mac-viper-wash', count: 2 },
  { fixture: 'etc/colorsource-par', count: 2 },
];

/** Library roots, own fixtures first (they win over the OFL clone). */
const LIBRARY_ROOTS = ['fixture-library', 'ofl-data/fixtures'];

/** First device ID of the simulated UIDs (`<mfr>:5100000n`). */
const DEVICE_ID_BASE = 0x5100_0000;

// ── Device state ───────────────────────────────────────────────────────────

/** Visual kind the UI draws. */
export type DeviceKind = 'bar' | 'head' | 'par';

/** One simulated RDM device. */
export interface SimDevice {
  /** Stable id inside the simulator (`robe/robin-300e-wash#1`). */
  id: string;
  kind: DeviceKind;
  manufacturerName: string;
  modelName: string;
  manufacturerId: number;
  deviceId: number;
  modelId: number;
  /** RDM product category (E1.20 Table A-5). */
  productCategory: number;
  /** Personalities (1-based in RDM, 0-based here). */
  personalities: ResolvedMode[];
  /** Mutable state below. */
  personality: number;
  startAddress: number;
  label: string;
  identify: boolean;
  /** False = unplugged: not in the TOD, no RDM answers, not drawn lit. */
  connected: boolean;
}

/** Footprint of the device's current personality. */
export function footprint(device: SimDevice): number {
  return device.personalities[device.personality - 1]?.slots.length ?? 0;
}

/** `MMMM:DDDDDDDD` text form of the device's UID. */
export function uidText(device: SimDevice): string {
  const hex = (n: number, w: number) => n.toString(16).toUpperCase().padStart(w, '0');
  return `${hex(device.manufacturerId, 4)}:${hex(device.deviceId, 8)}`;
}

// ── Loading ────────────────────────────────────────────────────────────────

/** Reads a JSON file of the first library root that has it. */
function readLibraryJson<T>(repoRoot: string, relPath: string): T | null {
  for (const root of LIBRARY_ROOTS) {
    const path = join(repoRoot, root, relPath);
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as T;
  }
  return null;
}

/** RDM manufacturer ID of a library manufacturer (own list first). */
function manufacturerInfo(repoRoot: string, key: string): { name: string; rdmId: number } | null {
  for (const root of LIBRARY_ROOTS) {
    const path = join(repoRoot, root, 'manufacturers.json');
    if (!existsSync(path)) continue;
    const entry = (JSON.parse(readFileSync(path, 'utf8')) as Record<string, { name: string; rdmId?: number }>)[key];
    if (entry?.rdmId !== undefined) return { name: entry.name, rdmId: entry.rdmId };
  }
  return null;
}

/** Visual kind from the OFL categories. */
function kindOf(fixture: OflFixture): DeviceKind {
  if (fixture.categories.includes('Moving Head')) return 'head';
  if (fixture.categories.some(c => c === 'Pixel Bar' || c === 'Strip' || c === 'Linear')) return 'bar';
  return 'par';
}

/**
 * Builds the devices of a rig and patches them back to back from address 1.
 * Entries whose definition or RDM IDs are missing are skipped with a warning.
 */
export function loadRig(repoRoot: string, rig: RigEntry[] = DEFAULT_RIG): SimDevice[] {
  const devices: SimDevice[] = [];
  let nextAddress = 1;
  const perManufacturer = new Map<number, number>();

  for (const entry of rig) {
    const [manufacturerKey] = entry.fixture.split('/');
    const fixture = readLibraryJson<OflFixture>(repoRoot, `${entry.fixture}.json`);
    const manufacturer = manufacturerKey ? manufacturerInfo(repoRoot, manufacturerKey) : null;
    if (!fixture || !manufacturer || fixture.rdm?.modelId === undefined) {
      console.warn(`[sim] skipping ${entry.fixture}: definition or RDM IDs missing (run bun install for ofl-data?)`);
      continue;
    }
    const personalities = personalityModes(fixture).map(mode => resolveMode(fixture, mode));
    const kind = kindOf(fixture);

    for (let i = 0; i < entry.count; i++) {
      const serial = (perManufacturer.get(manufacturer.rdmId) ?? 0) + 1;
      perManufacturer.set(manufacturer.rdmId, serial);
      const device: SimDevice = {
        id: `${entry.fixture}#${i + 1}`,
        kind,
        manufacturerName: manufacturer.name,
        modelName: fixture.name,
        manufacturerId: manufacturer.rdmId,
        deviceId: DEVICE_ID_BASE + serial,
        modelId: fixture.rdm.modelId,
        productCategory: kind === 'head' ? 0x0102 : 0x0101,
        personalities,
        personality: 1,
        startAddress: nextAddress,
        label: `${fixture.name} ${i + 1}`,
        identify: false,
        connected: true,
      };
      nextAddress += footprint(device);
      devices.push(device);
    }
  }
  if (nextAddress - 1 > 512) console.warn(`[sim] rig needs ${nextAddress - 1} channels, more than one universe`);
  return devices;
}
