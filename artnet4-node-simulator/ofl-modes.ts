/**
 * Minimal OFL reader of the simulator: resolves the channel list of one mode
 * into slots with a render role (dimmer, colour, pan/tilt, shutter, other).
 *
 * Deliberately independent of the app's fixture code (`app/utils/ofl`), so
 * the simulator stays a separate layer that only sees what a real device
 * would: the DMX bytes on its universe.
 */

// ── Types ──────────────────────────────────────────────────────────────────

/** Subset of an OFL capability the simulator reads. */
export interface OflCapability {
  type: string;
  dmxRange?: [number, number];
  color?: string;
  angleStart?: string;
  angleEnd?: string;
  shutterEffect?: string;
  brightnessStart?: string;
  brightnessEnd?: string;
}

/** Subset of an OFL channel. */
export interface OflChannel {
  fineChannelAliases?: string[];
  capability?: OflCapability;
  capabilities?: OflCapability[];
}

/** One `insert: matrixChannels` block of a mode. */
interface OflMatrixInsert {
  insert: 'matrixChannels';
  repeatFor: string | string[];
  channelOrder: 'perPixel' | 'perChannel';
  templateChannels: Array<string | null>;
}

/** Subset of an OFL mode. */
export interface OflMode {
  name: string;
  shortName?: string;
  rdmPersonalityIndex?: number;
  channels: Array<string | null | OflMatrixInsert>;
}

/** Subset of an OFL fixture definition. */
export interface OflFixture {
  name: string;
  categories: string[];
  rdm?: { modelId: number };
  matrix?: { pixelCount?: [number, number, number]; pixelKeys?: Array<Array<Array<string | null>>>; pixelGroups?: Record<string, unknown> };
  availableChannels?: Record<string, OflChannel>;
  templateChannels?: Record<string, OflChannel>;
  modes: OflMode[];
}

/** Render role of one DMX slot. */
export type SlotRole =
  | { kind: 'dimmer'; fine: boolean }
  | { kind: 'color'; color: string; pixel: number | null; fine: boolean }
  | { kind: 'pan' | 'tilt'; fine: boolean; range: number }
  | { kind: 'shutter'; ranges: ShutterRange[] }
  | { kind: 'other'; name: string };

/** One DMX range of a shutter/strobe channel. */
export interface ShutterRange {
  from: number;
  to: number;
  /** `open`, `closed` or `strobe`. */
  effect: 'open' | 'closed' | 'strobe';
}

/** A resolved mode: slot roles in DMX order plus the pixel count. */
export interface ResolvedMode {
  name: string;
  slots: SlotRole[];
  pixelCount: number;
}

// ── Pixel keys ─────────────────────────────────────────────────────────────

/** Pixel keys of a matrix in X→Y→Z order (explicit `pixelKeys` or generated `1..n`). */
function pixelKeys(fixture: OflFixture): string[] {
  const m = fixture.matrix;
  if (!m) return [];
  if (m.pixelKeys) {
    return m.pixelKeys.flat(2).filter((k): k is string => typeof k === 'string');
  }
  const [x, y, z] = m.pixelCount ?? [1, 1, 1];
  const count = x * y * z;
  return Array.from({ length: count }, (_, i) => String(i + 1));
}

/** Keys an `insert` block repeats for (pixel keys or group names). */
function repeatKeys(insert: OflMatrixInsert, keys: string[]): string[] {
  if (Array.isArray(insert.repeatFor)) return insert.repeatFor;
  // All built-in orders are fine for rendering as long as keys stay unique;
  // ABC sorts naturally (so "10" follows "9").
  if (insert.repeatFor === 'eachPixelABC') {
    return [...keys].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }
  return keys;
}

// ── Channel lookup ─────────────────────────────────────────────────────────

/** A channel key resolved to its definition, fine flag and pixel. */
interface ChannelRef {
  name: string;
  channel: OflChannel | null;
  fine: boolean;
  pixelKey: string | null;
}

/** Builds a lookup of every concrete channel key (including fine aliases). */
function channelLookup(fixture: OflFixture): (key: string) => ChannelRef {
  const direct = new Map<string, ChannelRef>();
  for (const [name, channel] of Object.entries(fixture.availableChannels ?? {})) {
    direct.set(name, { name, channel, fine: false, pixelKey: null });
    for (const alias of channel.fineChannelAliases ?? []) {
      direct.set(alias, { name, channel, fine: true, pixelKey: null });
    }
  }
  // Template channels (`Red $pixelKey`) match a concrete key by regex.
  const templates: Array<{ re: RegExp; ref: Omit<ChannelRef, 'pixelKey'> }> = [];
  for (const [name, channel] of Object.entries(fixture.templateChannels ?? {})) {
    const toRe = (t: string) => new RegExp(`^${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('\\$pixelKey', '(.+)')}$`);
    templates.push({ re: toRe(name), ref: { name, channel, fine: false } });
    for (const alias of channel.fineChannelAliases ?? []) {
      templates.push({ re: toRe(alias), ref: { name, channel, fine: true } });
    }
  }
  return (key: string) => {
    const hit = direct.get(key);
    if (hit) return hit;
    for (const t of templates) {
      const m = t.re.exec(key);
      if (m) return { ...t.ref, name: key, pixelKey: m[1] ?? null };
    }
    return { name: key, channel: null, fine: false, pixelKey: null };
  };
}

// ── Roles ──────────────────────────────────────────────────────────────────

/** Parses `"540deg"` into degrees; null when it is not an angle. */
function degrees(value: string | undefined): number | null {
  const m = value ? /^(-?[\d.]+)deg$/.exec(value) : null;
  return m ? Number(m[1]) : null;
}

/** Maps an OFL shutter effect onto the three effects the renderer knows. */
function shutterEffect(cap: OflCapability): ShutterRange['effect'] {
  if (cap.shutterEffect === 'Open') return 'open';
  if (cap.shutterEffect === 'Closed') return 'closed';
  return 'strobe';
}

/** Render role of one channel reference. */
function roleOf(ref: ChannelRef, pixelIndex: Map<string, number>): SlotRole {
  const caps = ref.channel?.capabilities ?? (ref.channel?.capability ? [ref.channel.capability] : []);
  const single = caps.length === 1 ? caps[0] : undefined;
  if (single?.type === 'Intensity') return { kind: 'dimmer', fine: ref.fine };
  if (single?.type === 'ColorIntensity' && single.color) {
    const pixel = ref.pixelKey !== null ? pixelIndex.get(ref.pixelKey) ?? null : null;
    return { kind: 'color', color: single.color.toLowerCase(), pixel, fine: ref.fine };
  }
  if (single?.type === 'Pan' || single?.type === 'Tilt') {
    const start = degrees(single.angleStart) ?? 0;
    const end = degrees(single.angleEnd) ?? (single.type === 'Pan' ? 540 : 270);
    return { kind: single.type === 'Pan' ? 'pan' : 'tilt', fine: ref.fine, range: Math.abs(end - start) };
  }
  if (!ref.fine && caps.some(c => c.type === 'ShutterStrobe')) {
    const ranges = caps.map(c => ({
      from: c.dmxRange?.[0] ?? 0,
      to: c.dmxRange?.[1] ?? 255,
      // Non-shutter parts of a combined channel (e.g. NoFunction at 0) leave the light on.
      effect: c.type === 'ShutterStrobe' ? shutterEffect(c) : 'open' as const,
    }));
    return { kind: 'shutter', ranges };
  }
  return { kind: 'other', name: ref.name };
}

// ── Public API ─────────────────────────────────────────────────────────────

/** Resolves one mode into its slots (one entry per DMX channel). */
export function resolveMode(fixture: OflFixture, mode: OflMode): ResolvedMode {
  const keys = pixelKeys(fixture);
  const pixelIndex = new Map(keys.map((k, i) => [k, i]));
  const lookup = channelLookup(fixture);
  const slots: SlotRole[] = [];

  for (const entry of mode.channels) {
    if (entry === null) {
      slots.push({ kind: 'other', name: '(unused)' });
    } else if (typeof entry === 'string') {
      slots.push(roleOf(lookup(entry), pixelIndex));
    } else {
      const repeat = repeatKeys(entry, keys);
      const pairs: Array<[string, string | null]> = entry.channelOrder === 'perChannel'
        ? entry.templateChannels.flatMap(t => repeat.map(k => [k, t] as [string, string | null]))
        : repeat.flatMap(k => entry.templateChannels.map(t => [k, t] as [string, string | null]));
      for (const [key, template] of pairs) {
        if (template === null) {
          slots.push({ kind: 'other', name: '(unused)' });
          continue;
        }
        slots.push(roleOf(lookup(template.replace('$pixelKey', key)), pixelIndex));
      }
    }
  }
  return { name: mode.name, slots, pixelCount: Math.max(1, keys.length) };
}

/**
 * RDM personalities of a fixture: the modes with `rdmPersonalityIndex` in
 * index order, or every mode in file order when none declares one.
 */
export function personalityModes(fixture: OflFixture): OflMode[] {
  const indexed = fixture.modes.filter(m => typeof m.rdmPersonalityIndex === 'number');
  if (indexed.length === 0) return fixture.modes;
  return [...indexed].sort((a, b) => (a.rdmPersonalityIndex ?? 0) - (b.rdmPersonalityIndex ?? 0));
}
