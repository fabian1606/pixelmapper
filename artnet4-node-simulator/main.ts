#!/usr/bin/env bun
/**
 * Pixelmapper Art-Net 4 simulator (development only).
 *
 * Starts a simulated Art-Net node with RDM devices from the fixture library
 * and a small web page that draws what the devices would show.
 *
 * Usage:
 *   bun run dev --simulate         # together with the app; the bridge polls the simulator
 *   bun run simulator              # standalone
 *   bun run simulator --ui-port 4100 --listen 127.0.0.1:6455 --universe 1
 *
 * The bridge must poll it: `pmnet-bridge serve --udp-port 0 --broadcast 127.0.0.1:6455`
 * (`scripts/start-pmnet-bridge.ts --simulate` does that).
 */
import { fileURLToPath } from 'node:url';
import { SimNode } from './artnet-node';
import { footprint, loadRig, uidText } from './rig';
import type { SimDevice } from './rig';
import type { ClientMessage, DeviceView, ServerMessage } from './protocol';
import index from './ui/index.html';

// ── Options ────────────────────────────────────────────────────────────────

/** Default UDP address of the simulated node (next to the bridge's own socket). */
export const SIM_LISTEN = '127.0.0.1:6455';
/** Default port of the web page. */
const SIM_UI_PORT = 4100;
/** Most DMX frames per second pushed to the page. */
const UI_FPS = 30;

/** Reads `--name value` from argv. */
function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

const [host = '127.0.0.1', udpPort = '6455'] = arg('listen', SIM_LISTEN).split(':');
const uiPort = Number(arg('ui-port', String(SIM_UI_PORT)));
const portAddress = Number(arg('universe', '1'));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// ── State ──────────────────────────────────────────────────────────────────

const devices = loadRig(repoRoot);
let dmxDirty = true;

/** Serializable view of one device for the page. */
function view(d: SimDevice): DeviceView {
  const mode = d.personalities[d.personality - 1];
  return {
    id: d.id, kind: d.kind, manufacturerName: d.manufacturerName, modelName: d.modelName,
    uid: uidText(d), label: d.label, startAddress: d.startAddress, footprint: footprint(d),
    personality: d.personality, personalityName: mode?.name ?? '', personalityCount: d.personalities.length,
    identify: d.identify, connected: d.connected, slots: mode?.slots ?? [], pixelCount: mode?.pixelCount ?? 1,
  };
}

const node = new SimNode({
  host,
  port: Number(udpPort),
  portAddress,
  devices,
  onDmx: () => { dmxDirty = true; },
  onDevicesChanged: () => broadcastRig(),
});

// ── Web page ───────────────────────────────────────────────────────────────

/** WebSocket topic every page subscribes to. */
const TOPIC = 'sim';

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: uiPort,
  development: true,
  routes: { '/': index },
  fetch(req, srv) {
    if (new URL(req.url).pathname === '/ws' && srv.upgrade(req)) return undefined;
    return new Response('Not found', { status: 404 });
  },
  websocket: {
    open(ws) {
      ws.subscribe(TOPIC);
      ws.send(JSON.stringify(rigMessage()));
      ws.send(node.dmx);
    },
    message(_ws, raw) {
      try {
        handleClient(JSON.parse(String(raw)) as ClientMessage);
      } catch (error) {
        console.warn('[sim] bad client message', error);
      }
    },
  },
});

/** Full rig state for the page. */
function rigMessage(): ServerMessage {
  return {
    type: 'rig',
    node: { listen: `${host}:${udpPort}`, portAddress, stats: node.stats },
    devices: devices.map(view),
  };
}

/** Pushes the rig state to every page. */
function broadcastRig(): void {
  server.publish(TOPIC, JSON.stringify(rigMessage()));
}

/** Applies a change from the page (plug/unplug a device). */
function handleClient(msg: ClientMessage): void {
  if (msg.type !== 'connect') return;
  const device = devices.find(d => d.id === msg.id);
  if (!device || device.connected === msg.connected) return;
  device.connected = msg.connected;
  if (!device.connected) device.identify = false;
  console.log(`[sim] ${device.label} ${device.connected ? 'plugged in' : 'unplugged'}`);
  node.announceTod();
  broadcastRig();
}

// DMX at most UI_FPS times a second, stats once a second.
setInterval(() => {
  if (!dmxDirty) return;
  dmxDirty = false;
  server.publish(TOPIC, node.dmx);
}, 1000 / UI_FPS);
setInterval(broadcastRig, 1000);

// ── Start ──────────────────────────────────────────────────────────────────

try {
  await node.start();
} catch (error) {
  console.error(`[sim] cannot bind udp ${host}:${udpPort} (already running?)`, error);
  process.exit(1);
}
console.log(`[sim] Art-Net node on udp ${host}:${udpPort}, Port-Address ${portAddress}, ${devices.length} RDM devices`);
console.log(`[sim] page: http://127.0.0.1:${server.port}/`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    node.stop();
    server.stop(true);
    process.exit(0);
  });
}
