/**
 * Does the editor canvas draw? Captures the worker canvas (`captureCanvas`,
 * the OffscreenCanvas the engine draws into) and counts its lit pixels and
 * distinct colours, takes a page screenshot, and reports the browser
 * features the canvas path relies on (OffscreenCanvas, WebGL2 in a worker,
 * instanced drawing, IndexedDB). Meant for comparing browsers (`driver.ts`
 * with `PW_BROWSER=webkit`): a shader that fails to compile leaves the
 * canvas blank, which shows up here as `lit: 0`.
 *
 * Args: `NAME` (screenshot name, default `canvas`). With `E2E_ASSERT=1`
 * fails when the capture has no lit pixel.
 */
import { writeFileSync } from 'node:fs';

import { ENGINE } from '../measure';

export default async ({ page, shot }: any) => {
  const args = (globalThis as any).E2E_ARGS ?? {};
  await page.waitForTimeout(1500);
  const screenshot = await shot(args.NAME ?? 'canvas');
  const result = await page.evaluate(`(async () => {
    const out = {};
    // Feature probes of the canvas path, run in a fresh worker like the engine's.
    const src = 'const c = new OffscreenCanvas(4, 4); const gl = c.getContext("webgl2");'
      + 'postMessage({ webgl2: !!gl, instanced: !!(gl && gl.drawArraysInstanced), renderer: gl ? String(gl.getParameter(gl.RENDERER)) : null, maxTex: gl ? gl.getParameter(gl.MAX_TEXTURE_SIZE) : 0 });';
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    out.worker = await new Promise(r => { w.onmessage = e => r(e.data); w.onerror = e => r({ error: String(e.message) }); setTimeout(() => r({ error: 'timeout' }), 5000); });
    w.terminate();
    out.offscreenCanvas = typeof OffscreenCanvas === 'function';
    out.transferControl = typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function';
    out.indexedDB = typeof indexedDB === 'object';
    // The engine canvas itself.
    try {
      const blob = await ${ENGINE}.engine.captureCanvas(5000);
      const bmp = await createImageBitmap(blob);
      const c = document.createElement('canvas');
      c.width = bmp.width; c.height = bmp.height;
      const g = c.getContext('2d');
      g.drawImage(bmp, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      // Background = the most common colour; lit = differs from it by > 24.
      const hist = new Map();
      for (let i = 0; i < d.length; i += 4 * 7) { const k = (d[i] >> 3) << 10 | (d[i + 1] >> 3) << 5 | (d[i + 2] >> 3); hist.set(k, (hist.get(k) || 0) + 1); }
      const bgKey = [...hist.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const bg = [(bgKey >> 10 & 31) << 3, (bgKey >> 5 & 31) << 3, (bgKey & 31) << 3];
      let lit = 0, colourful = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (Math.max(Math.abs(d[i] - bg[0]), Math.abs(d[i + 1] - bg[1]), Math.abs(d[i + 2] - bg[2])) > 24) lit++;
        if (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) > 60) colourful++;
      }
      out.capture = { width: c.width, height: c.height, background: bg, lit, colourful, distinctColours: hist.size };
      out.png = c.toDataURL('image/png').split(',')[1];
    }
    catch (e) { out.capture = { error: String(e && e.message || e) }; }
    return out;
  })()`);
  const lit = result.capture?.lit ?? 0;
  // The capture next to the screenshot (`<name>-capture.png`).
  let capturePng: string | undefined;
  if (result.png) {
    capturePng = screenshot.replace(/\.png$/, '-capture.png');
    writeFileSync(capturePng, Buffer.from(result.png, 'base64'));
    delete result.png;
  }
  return { failed: process.env.E2E_ASSERT === '1' && !(lit > 0), screenshot, capturePng, ...result };
};
