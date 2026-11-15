/**
 * Canvas drawing of the simulated devices (bar, par, moving head) and of the
 * universe overview.
 */
import type { DeviceLook, Rgb } from './device-look';
import type { DeviceView } from '../protocol';

/** CSS colour of an RGB triple (0..1). */
const css = ([r, g, b]: Rgb, alpha = 1) => `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${alpha})`;

/** Brightness 0..1 of a colour. */
const brightness = ([r, g, b]: Rgb) => Math.max(r, g, b);

/** A bar: one cell per pixel. */
function drawBar(ctx: CanvasRenderingContext2D, w: number, h: number, look: DeviceLook): void {
  const n = look.pixels.length;
  const bw = w - 24;
  const cell = bw / n;
  const y = h / 2 - 10;
  look.pixels.forEach((px, i) => {
    ctx.shadowColor = css(px);
    ctx.shadowBlur = 16 * brightness(px);
    ctx.fillStyle = brightness(px) > 0 ? css(px) : '#1f1f23';
    ctx.fillRect(12 + i * cell + 1, y, cell - 2, 20);
  });
  ctx.shadowBlur = 0;
}

/** A par: one round lens with glow. */
function drawPar(ctx: CanvasRenderingContext2D, w: number, h: number, look: DeviceLook): void {
  const px = look.pixels[0] ?? [0, 0, 0];
  const r = h * 0.3;
  const glow = ctx.createRadialGradient(w / 2, h / 2, r * 0.3, w / 2, h / 2, r * 2.2);
  glow.addColorStop(0, css(px, brightness(px)));
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);
  ctx.beginPath();
  ctx.arc(w / 2, h / 2, r, 0, Math.PI * 2);
  ctx.fillStyle = brightness(px) > 0 ? css(px) : '#1f1f23';
  ctx.fill();
}

/**
 * A moving head from above: the beam points in the pan direction and grows
 * with the tilt angle (tilt 0 = straight down = a dot).
 */
function drawHead(ctx: CanvasRenderingContext2D, w: number, h: number, look: DeviceLook): void {
  const px = look.pixels[0] ?? [0, 0, 0];
  const cx = w / 2;
  const cy = h / 2;
  const pan = ((look.pan ?? 0) * Math.PI) / 180;
  const tilt = ((look.tilt ?? 0) * Math.PI) / 180;
  const length = Math.abs(Math.sin(tilt)) * (h * 0.48) * Math.sign(Math.cos(tilt) || 1);
  const dir = tilt < 0 ? pan + Math.PI : pan;

  if (brightness(px) > 0) {
    const ex = cx + Math.sin(dir) * Math.abs(length);
    const ey = cy - Math.cos(dir) * Math.abs(length);
    const spread = 0.25;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(ex + Math.cos(dir) * Math.abs(length) * spread, ey + Math.sin(dir) * Math.abs(length) * spread);
    ctx.lineTo(ex - Math.cos(dir) * Math.abs(length) * spread, ey - Math.sin(dir) * Math.abs(length) * spread);
    ctx.closePath();
    ctx.fillStyle = css(px, 0.55 * brightness(px));
    ctx.fill();
    ctx.beginPath();
    ctx.arc(ex, ey, 6 + Math.abs(length) * spread, 0, Math.PI * 2);
    ctx.fillStyle = css(px, 0.35 * brightness(px));
    ctx.fill();
  }
  // Yoke and head.
  ctx.strokeStyle = '#52525b';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, 16, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, 9, 0, Math.PI * 2);
  ctx.fillStyle = brightness(px) > 0 ? css(px) : '#1f1f23';
  ctx.fill();

  ctx.fillStyle = '#a1a1aa';
  ctx.font = '11px ui-monospace, monospace';
  ctx.fillText(`pan ${Math.round(look.pan ?? 0)}°  tilt ${Math.round(look.tilt ?? 0)}°`, 8, h - 8);
}

/** Draws one device into its canvas (sized to its CSS box). */
export function drawDevice(canvas: HTMLCanvasElement, device: DeviceView, look: DeviceLook): void {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== w * dpr) canvas.width = w * dpr;
  if (canvas.height !== h * dpr) canvas.height = h * dpr;
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (device.kind === 'bar') drawBar(ctx, w, h, look);
  else if (device.kind === 'head') drawHead(ctx, w, h, look);
  else drawPar(ctx, w, h, look);
}

/** Universe overview: 64 × 8 cells, brightness = value, device start slots marked. */
export function drawUniverse(canvas: HTMLCanvasElement, dmx: Uint8Array, devices: DeviceView[]): void {
  const ctx = canvas.getContext('2d')!;
  const cols = 64;
  const cw = canvas.width / cols;
  const ch = canvas.height / Math.ceil(512 / cols);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < 512; i++) {
    const v = dmx[i] ?? 0;
    // Zero stays a visible dark cell so the grid reads as 512 slots.
    ctx.fillStyle = v === 0 ? '#1f1f23' : `rgb(${v}, ${v}, ${v})`;
    ctx.fillRect((i % cols) * cw + 0.5, Math.floor(i / cols) * ch + 0.5, cw - 1, ch - 1);
  }
  // Mark the first slot of each connected device.
  ctx.fillStyle = '#71717a';
  for (const d of devices) {
    if (!d.connected) continue;
    const i = d.startAddress - 1;
    ctx.fillRect((i % cols) * cw, Math.floor(i / cols) * ch, 2, ch);
  }
}
