/**
 * End-to-end test of the worker output path (ADR 0005 P3) against the real
 * bridge (`pmnet-bridge serve`) and the simulated node (`pmnet sim`):
 *
 *   ArtNetNodeConnector.outputSink() ─▶ SinkRuntime (engine worker code)
 *   WsBridgeBackend ─ worker relay ─▶ the runtime's WebSocket ─▶ bridge ─▶ UDP relay (counts ArtDmx) ─▶ sim
 *
 * The backend handshakes and discovers through the relay (one client at
 * the bridge), the runtime sends the frame sets with its own `dmxRoutes`.
 * Runs in one Node thread, so it proves the data path and the rate, not the
 * independence from a busy main thread (that is measured in a browser,
 * ADR 0005 P3 status).
 *
 * Opt-in like `bridge-sim.e2e.test.ts` (`bun run test:e2e:artnet`); skipped
 * without the hardware repo. Imports host code (the worker's sink runtime)
 * on purpose: it is the counterpart under test.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OutputSinkEvent } from '@pixelmapper/extension-api';
import { SinkRuntime } from '../../../app/utils/engine/sinks/sink-runtime';
import { SinkSocketRelays } from '../../../app/utils/engine/sink-socket-relay';
import { NodeDirectory } from '../bridge/node-directory';
import { WsBridgeBackend, type WebSocketFactory } from '../bridge/ws-bridge-backend';
import { createWorkerRelayTransport } from '../bridge/worker-relay-transport';
import { portAddressOf } from '../bridge/protocol-model';
import { ArtNetNodeConnector } from '../node/node-connector';
import { buildBinaries, freeTcpPort, freeUdpPort, resolveHardwareDir, startProcess, type RunningProcess } from './processes.test-support';
import { startArtDmxRelay, type ArtDmxRelay } from './udp-relay.test-support';

const HARDWARE_DIR = resolveHardwareDir();
/** UID (= node id) of the simulated node. */
const SIM_NODE = '7FF0:80123456';
/** Origin the bridge allows. */
const ALLOWED_ORIGIN = 'http://localhost:3000';
/** Worker tick (`engine-worker.ts`: `setInterval(tick, 16)`). */
const TICK_MS = 16;

/** Node's WebSocket sending an allowed `Origin` (browsers send the page origin). */
class OriginWebSocket extends WebSocket {
  constructor(url: string) {
    super(url, { headers: { Origin: ALLOWED_ORIGIN } } as unknown as string[]);
  }
}

/** Polls `probe` every 50 ms until it returns something truthy. */
async function waitFor<T>(what: string, probe: () => T | null | undefined | false, timeoutMs = 15_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

describe.skipIf(!HARDWARE_DIR)('worker sinks ↔ pmnet-bridge ↔ pmnet sim', () => {
  let sim: RunningProcess | null = null;
  let bridge: RunningProcess | null = null;
  let relay: ArtDmxRelay | null = null;
  let bridgeUrl = '';
  let runtime: SinkRuntime;
  let backend: WsBridgeBackend;
  let directory: NodeDirectory;
  const events: OutputSinkEvent[] = [];

  beforeAll(async () => {
    const bin = buildBinaries(HARDWARE_DIR!);
    const simPort = await freeUdpPort();
    const bridgePort = await freeTcpPort();
    bridgeUrl = `ws://127.0.0.1:${bridgePort}/`;
    sim = await startProcess('pmnet sim', bin.pmnet, ['sim', '--listen', `127.0.0.1:${simPort}`, '--tubes', '1'], /listening on/);
    relay = await startArtDmxRelay(simPort);
    bridge = await startProcess('pmnet-bridge', bin.bridge, [
      'serve', '--port', String(bridgePort), '--bind', '127.0.0.1', '--udp-port', '0',
      '--broadcast', `127.0.0.1:${relay.port}`, '--node-port', String(relay.port),
    ], /listening on ws:\/\/127\.0\.0\.1/);

    // Worker side (in-process here) and the main-thread relay into it.
    runtime = new SinkRuntime({ emit: e => events.push(e), WebSocketImpl: OriginWebSocket as unknown as WebSocketFactory });
    const relays = new SinkSocketRelays((url, port) => runtime.openSocket(url, port as never));
    backend = new WsBridgeBackend({
      url: () => bridgeUrl,
      clientVersion: '0.0.0-e2e',
      transport: createWorkerRelayTransport((url, handlers) => relays.openSocket(url, handlers)),
    });
    directory = new NodeDirectory(backend);
    backend.start();
  });

  afterAll(async () => {
    directory?.dispose();
    backend?.stop();
    runtime?.dispose();
    await bridge?.kill();
    await relay?.close();
    await sim?.kill();
  });

  it('handshakes and discovers through the worker relay', async () => {
    await waitFor('the relayed connection', () => backend.state.value.kind === 'connected');
    const node = await waitFor('the simulated node', () => directory.getNode(SIM_NODE));
    expect(node.ports.length).toBeGreaterThan(0);
  });

  it('sends the connector\'s sink from the runtime at the node refresh rate', async () => {
    const node = directory.getNode(SIM_NODE)!;
    const c = ArtNetNodeConnector.fromConfig('e2e-worker', ArtNetNodeConnector.configForNode(node), { backend, directory });
    await c.connect();
    try {
      const spec = c.outputSink();
      expect(spec?.kind).toBe('artnet');
      if (spec?.kind !== 'artnet') return;
      expect(spec.routes.length).toBeGreaterThan(0);
      // The connector reads the URL setting (default port); this bridge runs elsewhere.
      runtime.setSinks([{ connectorId: c.id, spec: { ...spec, bridge: { transport: 'websocket', url: bridgeUrl } } }]);
      const p1 = portAddressOf(node.ports[0]!);
      expect(spec.routes[0]!.target).toEqual({ nodeId: SIM_NODE, portAddress: p1 });

      // The main-thread backend sends no DMX on the relayed connection.
      backend.sendDmx({ nodeId: SIM_NODE, portAddress: p1 }, new Uint8Array(512).fill(1));

      // Tick like the worker for 3 s, value 0x5a in slot 1 of universe 1.
      const dmx = new Uint8Array(512 * 2);
      dmx[(spec.routes[0]!.universe - 1) * 512] = 0x5a;
      const started = performance.now();
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          runtime.frame(dmx, Date.now());
          if (performance.now() - started > 3000) { clearInterval(timer); resolve(); }
        }, TICK_MS);
      });
      const end = performance.now();
      const rate = relay!.rate(end - 2000, end, p1);
      console.info(`[e2e] worker path: ${rate.toFixed(1)} ArtDmx/s at Port-Address ${p1}; stats`, events.filter(e => e.type === 'sink.stats').map(e => (e as { fps: number }).fps));
      // The bridge limits to the node's refresh rate (44 Hz).
      expect(rate).toBeGreaterThan(38);
      expect(rate).toBeLessThan(50);
      const ours = relay!.dmx.filter(d => d.portAddress === p1 && d.at > started);
      expect(ours.every(d => d.first === 0x5a)).toBe(true);
      expect(events.filter(e => e.type === 'sink.error')).toEqual([]);
      expect(events.some(e => e.type === 'sink.stats' && e.connectorId === c.id && e.fps >= 50 && e.lastSendAt > 0)).toBe(true);
      expect(backend.dmxError.value).toBeNull();
    }
    finally {
      await c.disconnect();
    }
  });
});
