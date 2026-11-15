/**
 * Simulator page: receives rig state and DMX over `/ws`, draws every device
 * and lets you plug/unplug devices (which changes the node's TOD).
 */
import { deviceLook } from './device-look';
import { drawDevice, drawUniverse } from './draw';
import type { ClientMessage, DeviceView, ServerMessage } from '../protocol';

// ── State ──────────────────────────────────────────────────────────────────

let devices: DeviceView[] = [];
let dmx = new Uint8Array(512);
let socket: WebSocket | null = null;

/** Card elements per device id. */
const cards = new Map<string, { root: HTMLElement; canvas: HTMLCanvasElement; meta: HTMLElement; toggle: HTMLInputElement; title: HTMLElement }>();

const list = document.getElementById('devices')!;
const nodeInfo = document.getElementById('node-info')!;
const stats = document.getElementById('stats')!;
const universe = document.getElementById('universe') as HTMLCanvasElement;

// ── Cards ──────────────────────────────────────────────────────────────────

/** Creates the card of a device. */
function createCard(d: DeviceView) {
  const root = document.createElement('article');
  root.className = 'device';
  const title = document.createElement('div');
  title.className = 'title';
  const name = document.createElement('span');
  const label = document.createElement('label');
  const toggle = document.createElement('input');
  toggle.type = 'checkbox';
  toggle.addEventListener('change', () => send({ type: 'connect', id: d.id, connected: toggle.checked }));
  label.append(toggle, 'Connected');
  title.append(name, label);
  const canvas = document.createElement('canvas');
  const meta = document.createElement('div');
  meta.className = 'muted mono';
  root.append(title, canvas, meta);
  list.append(root);
  const card = { root, canvas, meta, toggle, title: name };
  cards.set(d.id, card);
  return card;
}

/** Updates the text parts of all cards from the rig state. */
function renderCards(): void {
  for (const d of devices) {
    const card = cards.get(d.id) ?? createCard(d);
    card.title.textContent = d.label;
    card.toggle.checked = d.connected;
    card.root.classList.toggle('off', !d.connected);
    card.root.classList.toggle('identify', d.identify);
    const end = d.startAddress + d.footprint - 1;
    card.meta.innerHTML = '';
    card.meta.append(
      `${d.manufacturerName} ${d.modelName}`, document.createElement('br'),
      `UID ${d.uid}`, document.createElement('br'),
      `DMX ${d.startAddress}–${end} · P${d.personality}/${d.personalityCount} ${d.personalityName} (${d.footprint} ch)`,
    );
  }
}

// ── Frame loop ─────────────────────────────────────────────────────────────

/** Redraws every device each animation frame (strobe needs time). */
function frame(): void {
  const now = Date.now();
  for (const d of devices) {
    const card = cards.get(d.id);
    if (!card) continue;
    const look = d.connected
      ? deviceLook(d.slots, d.pixelCount, dmx, d.startAddress, now)
      : { pixels: [], pan: null, tilt: null };
    drawDevice(card.canvas, d, look);
  }
  drawUniverse(universe, dmx, devices);
  requestAnimationFrame(frame);
}

// ── Socket ─────────────────────────────────────────────────────────────────

/** Sends a message to the simulator. */
function send(msg: ClientMessage): void {
  socket?.send(JSON.stringify(msg));
}

/** Connects (and reconnects) to the simulator process. */
function connect(): void {
  socket = new WebSocket(`ws://${location.host}/ws`);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = event => {
    if (event.data instanceof ArrayBuffer) {
      dmx = new Uint8Array(event.data);
      return;
    }
    const msg = JSON.parse(event.data as string) as ServerMessage;
    if (msg.type !== 'rig') return;
    devices = msg.devices;
    nodeInfo.textContent = `Node on udp ${msg.node.listen} · Port-Address ${msg.node.portAddress} · ${devices.filter(d => d.connected).length}/${devices.length} devices connected`;
    const s = msg.node.stats;
    stats.textContent = `ArtPoll ${s.polls} · ArtDmx ${s.dmx} · ArtRdm ${s.rdm} · TOD ${s.tod}`;
    renderCards();
  };
  socket.onclose = () => {
    nodeInfo.textContent = 'disconnected, retrying…';
    setTimeout(connect, 1000);
  };
}

connect();
requestAnimationFrame(frame);
