/**
 * USB DMX interface on a platform serial port (ADR 0003): Enttec DMX USB Pro
 * (and compatibles) or Enttec Open DMX USB (and other FTDI converters).
 * One output, one universe.
 *
 * The interface type is a setting. `auto` asks the port for the widget
 * parameters of a DMX USB Pro: an answer means Pro, silence means Open DMX.
 *
 * The connector remembers its interface (`port-identity.ts`): with a stored
 * identity it connects on app start without a port chooser and waits for the
 * interface while it is unplugged. Without one, the first connect asks the
 * user for the port.
 *
 * Output runs on the legacy path (`sendFrame` once per preview): no engine
 * host has a sink for these interfaces yet. A Pro repeats the last frame by
 * itself and the Open DMX loop repeats it here, so the line keeps its signal
 * while no previews arrive.
 */
import { ref, shallowRef } from 'vue';
import {
  ConnectorBase, connectors, getPlatform,
  type SerialApi, type SerialConnection, type SerialOpenOptions, type SerialPortHandle,
} from '@pixelmapper/extension-api';
import {
  claimPort, describeIdentity, findPort, identityKey, identityOf, releasePort, toPortIdentity, type PortIdentity,
} from './port-identity';
import { EnttecProOutput, OpenDmxOutput, type DmxUsbOutput } from './dmx-usb-output';
import {
  PRO_LABEL_GET_PARAMETERS, PRO_LABEL_GET_SERIAL, ProMessageParser,
  parseFirmwareVersion, parseSerialNumber, proGetParameters, proGetSerial,
} from './enttec-pro-protocol';

/** Interface types. */
export type DmxUsbProtocol = 'enttec-pro' | 'open-dmx';
/** The setting: a fixed type or detection. */
export type DmxUsbProtocolSetting = 'auto' | DmxUsbProtocol;

/** What a DMX USB Pro told about itself. */
export interface DmxUsbDeviceInfo {
  firmware: string | null;
  serialNumber: string | null;
}

/** Display names of the interface types. */
export const PROTOCOL_LABELS: Record<DmxUsbProtocol, string> = {
  'enttec-pro': 'DMX USB Pro',
  'open-dmx': 'Open DMX',
};

/** DMX512 line format; the Open DMX needs it, a Pro ignores the port settings. */
const DMX_LINE: SerialOpenOptions = { baudRate: 250000, stopBits: 2 };
/** Customary settings for a DMX USB Pro (also right for compatibles with a real UART). */
const PRO_LINE: SerialOpenOptions = { baudRate: 57600 };
/** Retry interval after a drop. */
const RETRY_INTERVAL_MS = 2000;
/** Log tag. */
const TAG = '[dmx-usb]';

/** Narrows a stored value to a protocol setting. */
function toProtocolSetting(value: unknown): DmxUsbProtocolSetting | null {
  return value === 'auto' || value === 'enttec-pro' || value === 'open-dmx' ? value : null;
}

export class DmxUsbConnector extends ConnectorBase {
  readonly meta = { type: 'dmx-usb', label: 'USB DMX interface', icon: 'usb' };

  /** Chosen interface type. */
  protocol = ref<DmxUsbProtocolSetting>('auto');
  /** Type in use while connected. */
  activeProtocol = ref<DmxUsbProtocol | null>(null);
  /** Answers of a DMX USB Pro (null for an Open DMX). */
  deviceInfo = shallowRef<DmxUsbDeviceInfo | null>(null);
  /** The interface this connector belongs to; null until a port was chosen. */
  portIdentity = shallowRef<PortIdentity | null>(null);
  /** How long detection waits for a Pro's answer. */
  detectTimeoutMs = 400;

  private port: SerialPortHandle | null = null;
  private connection: SerialConnection | null = null;
  private output: DmxUsbOutput | null = null;
  private parser = new ProMessageParser();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** Counts connect attempts and disconnects; an attempt that is no longer current stops quietly. */
  private attempt = 0;
  /** Resolves the detection wait when the widget parameters arrive. */
  private parametersWaiter: (() => void) | null = null;

  constructor(id: string) {
    super(id);
    this.initOutputs(1);
  }

  /** Restores an instance from a stored config. */
  static fromConfig(id: string, config: Record<string, unknown>): DmxUsbConnector {
    const c = new DmxUsbConnector(id);
    c.applyConfig(config);
    return c;
  }

  /** Opens the port (asking for it on first use), finds the interface type and starts the output. */
  async connect(): Promise<void> {
    this.clearRetryTimer();
    const attempt = ++this.attempt;
    this.status.value = 'connecting';
    this.errorMessage.value = null;
    try {
      const serial = getPlatform().serial;
      if (!serial) throw new Error('USB DMX interfaces need Chrome/Edge or the desktop app');
      if (!this.port) this.port = await this.findOrRequestPort(serial);
      if (attempt !== this.attempt) return;
      if (!this.port) {
        this.waitForInterface();
        return;
      }

      const setting = this.protocol.value;
      this.parser = new ProMessageParser();
      this.deviceInfo.value = null;
      const connection = await this.port.open(setting === 'enttec-pro' ? PRO_LINE : DMX_LINE, {
        onData: chunk => this.handleData(chunk),
        onDrop: error => this.handleDrop(error),
      });
      if (attempt !== this.attempt) {
        await connection.close().catch(() => {});
        return;
      }
      this.connection = connection;

      const protocol = setting === 'auto' ? await this.detect(connection) : setting;
      if (attempt !== this.attempt) return;
      // A fixed Pro is asked too, only for the firmware and serial number on the card.
      if (setting === 'enttec-pro') this.askForDeviceInfo(connection);

      this.startOutput(connection, protocol);
      this.activeProtocol.value = protocol;
      this.status.value = 'connected';
      this.autoReconnect.value = true;
      this.pushLog(`${TAG} ready (${PROTOCOL_LABELS[protocol]})`);
    }
    catch (e) {
      if (attempt === this.attempt) this.handleFailure(e as Error);
    }
  }

  /** Closes the port and stops retrying. */
  async disconnect(): Promise<void> {
    this.attempt++;
    this.autoReconnect.value = false;
    this.clearRetryTimer();
    await this.teardown();
    this.forgetPort();
    this.status.value = 'disconnected';
    this.errorMessage.value = null;
  }

  /** With a known interface and a platform that lists ports, no user gesture is needed. */
  override canAutoConnect(): boolean {
    return !!this.portIdentity.value && !!getPlatform().serial?.listPorts;
  }

  /** Lets the user pick another port for this connector, then connects to it. */
  async choosePort(): Promise<void> {
    const serial = getPlatform().serial;
    if (!serial) return;
    let port: SerialPortHandle;
    try {
      port = await serial.requestPort();
    }
    catch {
      // Chooser cancelled: everything stays as it is.
      return;
    }
    this.attempt++;
    this.clearRetryTimer();
    await this.teardown();
    this.adoptPort(port);
    await this.connect();
  }

  /** The universe of the one output. */
  override sendFrame(dmxBuffer: Uint8Array): void {
    if (this.status.value !== 'connected') return;
    this.output?.setFrame(dmxBuffer);
  }

  override getConfig(): Record<string, unknown> {
    return { ...super.getConfig(), protocol: this.protocol.value, port: this.portIdentity.value };
  }

  /** A changed interface type reopens the port (other line settings, other output). */
  override applyConfig(config: Record<string, unknown>): void {
    super.applyConfig(config);
    if ('port' in config) this.portIdentity.value = toPortIdentity(config.port);
    const protocol = toProtocolSetting(config.protocol);
    if (!protocol || protocol === this.protocol.value) return;
    this.protocol.value = protocol;
    if (this.connection) void this.reopen();
  }

  // ── Port ───────────────────────────────────────

  /**
   * The port to open: the stored interface when it is present (no chooser),
   * `null` when it is stored but not present, else the port the user picks.
   */
  private async findOrRequestPort(serial: SerialApi): Promise<SerialPortHandle | null> {
    const identity = this.portIdentity.value;
    if (identity && serial.listPorts) {
      const port = findPort(await serial.listPorts(), identity, this.id);
      if (port?.info) claimPort(port.info.id, this.id);
      return port;
    }
    const port = await serial.requestPort();
    this.adoptPort(port);
    return port;
  }

  /** Takes a port the user picked: remembers its interface and saves the config. */
  private adoptPort(port: SerialPortHandle): void {
    this.port = port;
    if (!port.info) return;
    claimPort(port.info.id, this.id);
    const identity = identityOf(port.info);
    const changed = !this.portIdentity.value || identityKey(this.portIdentity.value) !== identityKey(identity);
    this.portIdentity.value = identity;
    if (!changed) return;
    try {
      connectors.persist(this.id);
    }
    catch { /* not in the user's connector set (yet): the host saves on add */ }
  }

  /** The stored interface is not plugged in: look again later. */
  private waitForInterface(): void {
    const name = this.portIdentity.value ? describeIdentity(this.portIdentity.value) : 'the interface';
    this.status.value = 'connecting';
    this.errorMessage.value = `Waiting for ${name} — plug it in or choose a port`;
    this.retryTimer = setTimeout(() => this.connect(), RETRY_INTERVAL_MS);
  }

  /** Drops the port handle and its claim (the stored identity stays). */
  private forgetPort(): void {
    this.port = null;
    releasePort(this.id);
  }

  // ── Detection ──────────────────────────────────

  /** Asks for the widget parameters; an answer within the timeout means DMX USB Pro. */
  private async detect(connection: SerialConnection): Promise<DmxUsbProtocol> {
    const answered = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.parametersWaiter = null;
        resolve(false);
      }, this.detectTimeoutMs);
      this.parametersWaiter = () => {
        clearTimeout(timer);
        this.parametersWaiter = null;
        resolve(true);
      };
    });
    this.askForDeviceInfo(connection);
    if (await answered) return 'enttec-pro';
    this.pushLog(`${TAG} no DMX USB Pro answered — using Open DMX`);
    return 'open-dmx';
  }

  /** Sends the two questions of a DMX USB Pro (an Open DMX puts them on the line as bytes without a break, which fixtures ignore). */
  private askForDeviceInfo(connection: SerialConnection): void {
    connection.write(proGetParameters()).catch(() => {});
    connection.write(proGetSerial()).catch(() => {});
  }

  /** Received bytes: answers of a DMX USB Pro. */
  private handleData(chunk: Uint8Array): void {
    for (const message of this.parser.push(chunk)) {
      const info = this.deviceInfo.value ?? { firmware: null, serialNumber: null };
      if (message.label === PRO_LABEL_GET_PARAMETERS) {
        this.deviceInfo.value = { ...info, firmware: parseFirmwareVersion(message.data) };
        this.parametersWaiter?.();
      }
      else if (message.label === PRO_LABEL_GET_SERIAL) {
        this.deviceInfo.value = { ...info, serialNumber: parseSerialNumber(message.data) };
      }
    }
  }

  // ── Output ─────────────────────────────────────

  /** Creates and starts the output of the interface type. */
  private startOutput(connection: SerialConnection, protocol: DmxUsbProtocol): void {
    if (protocol === 'open-dmx' && !connection.setSignals) {
      throw new Error('Open DMX needs a serial break, which this app version cannot send');
    }
    const onError = (error: Error) => {
      if (this.connection === connection) this.handleFailure(error);
    };
    this.output = protocol === 'enttec-pro' ? new EnttecProOutput(connection, onError) : new OpenDmxOutput(connection, onError);
    this.output.start();
  }

  // ── Internals ──────────────────────────────────

  /** Closes and opens the same port again (no new user gesture needed). */
  private async reopen(): Promise<void> {
    this.attempt++;
    await this.teardown();
    await this.connect();
  }

  /** Drop or failed attempt: retry when armed, else settle in error. */
  private handleFailure(e: Error): void {
    const msg = e?.message ?? 'Connection failed';
    this.pushLog(`${TAG} connect failed: ${msg}`);
    this.errorMessage.value = msg;
    void this.teardown();
    // The device went away: the port handle is dead. A known interface is
    // looked up again in the port list; otherwise a new gesture is needed.
    if (e?.name === 'NotFoundError' || /no longer|not found|invalid state/i.test(msg)) {
      this.forgetPort();
      this.autoReconnect.value = this.canAutoConnect();
    }
    if (this.autoReconnect.value) {
      this.status.value = 'connecting';
      this.retryTimer = setTimeout(() => this.connect(), RETRY_INTERVAL_MS);
      this.pushLog(`${TAG} retry in ${RETRY_INTERVAL_MS}ms`);
    }
    else {
      this.status.value = 'error';
    }
  }

  /** The port went away while open: retry (only once connected). */
  private handleDrop(error: Error): void {
    if (this.status.value === 'connected') this.handleFailure(error);
  }

  /** Stops the output, then closes the connection. */
  private async teardown(): Promise<void> {
    const { output, connection } = this;
    this.output = null;
    this.connection = null;
    this.activeProtocol.value = null;
    this.parametersWaiter = null;
    try { await output?.stop(); } catch { /* already stopped */ }
    try { await connection?.close(); } catch { /* already closed */ }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
  }
}
