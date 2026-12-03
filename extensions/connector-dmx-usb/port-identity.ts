/**
 * Which serial port a USB DMX connector belongs to, across app starts.
 *
 * A connector stores the identity of its interface (USB serial number where
 * the platform reports one, else the USB vendor / product ids) and finds
 * the port again in `SerialApi.listPorts()` without a port chooser. The same
 * data decides which present ports are offered as "interface found".
 */
import type { SerialPortHandle, SerialPortInfo } from '@pixelmapper/extension-api';

/** Stored identity of an interface. */
export interface PortIdentity {
  /** USB serial number (desktop); null on the web. */
  serialNumber: string | null;
  usbVendorId: number | null;
  usbProductId: number | null;
  /** Product name for messages; not used for matching. */
  name: string | null;
}

/** FTDI's USB vendor id. */
const FTDI_VENDOR_ID = 0x0403;
/** FT232 / FT245 product id: Enttec Open DMX USB, DMX USB Pro and most compatibles. */
const DMX_INTERFACE_PRODUCT_IDS = [0x6001];

/** The identity to store for a port. */
export function identityOf(info: SerialPortInfo): PortIdentity {
  return { serialNumber: info.serialNumber, usbVendorId: info.usbVendorId, usbProductId: info.usbProductId, name: info.name };
}

/** Narrows a stored value to an identity (null when it describes no device). */
export function toPortIdentity(value: unknown): PortIdentity | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  const identity: PortIdentity = {
    serialNumber: typeof v.serialNumber === 'string' && v.serialNumber ? v.serialNumber : null,
    usbVendorId: typeof v.usbVendorId === 'number' ? v.usbVendorId : null,
    usbProductId: typeof v.usbProductId === 'number' ? v.usbProductId : null,
    name: typeof v.name === 'string' && v.name ? v.name : null,
  };
  return identity.serialNumber || identity.usbVendorId != null ? identity : null;
}

/** Key of an identity for comparisons and dismissals: the serial number, else `vid:pid`. */
export function identityKey(identity: PortIdentity): string {
  return identity.serialNumber ?? `${identity.usbVendorId ?? '?'}:${identity.usbProductId ?? '?'}`;
}

/** True when a present port is the stored interface. Serial numbers decide when both sides have one. */
export function matchesIdentity(info: SerialPortInfo, identity: PortIdentity): boolean {
  if (identity.serialNumber && info.serialNumber) return identity.serialNumber === info.serialNumber;
  return identity.usbVendorId != null && info.usbVendorId === identity.usbVendorId && info.usbProductId === identity.usbProductId;
}

/** True for ports that can be a USB DMX interface (FTDI converter). Other chips are added by hand. */
export function isDmxInterfaceCandidate(info: SerialPortInfo): boolean {
  return info.usbVendorId === FTDI_VENDOR_ID && info.usbProductId != null && DMX_INTERFACE_PRODUCT_IDS.includes(info.usbProductId);
}

/** Text for an interface, e.g. `FT232R USB UART · A6008XBO` or `USB serial 0403:6001`. */
export function describeIdentity(identity: PortIdentity): string {
  const hex = (n: number | null) => (n == null ? '????' : n.toString(16).padStart(4, '0'));
  const name = identity.name ?? `USB serial ${hex(identity.usbVendorId)}:${hex(identity.usbProductId)}`;
  return identity.serialNumber ? `${name} · ${identity.serialNumber}` : name;
}

// ── Claims ──────────────────────────────────────────

/** Port id → connector id of the connector using it (two equal interfaces must not pick the same port). */
const claims = new Map<string, string>();

/** Marks a port as used by a connector (replacing that connector's former claim). */
export function claimPort(portId: string, connectorId: string): void {
  releasePort(connectorId);
  claims.set(portId, connectorId);
}

/** Frees the port a connector used. */
export function releasePort(connectorId: string): void {
  for (const [portId, owner] of claims) {
    if (owner === connectorId) claims.delete(portId);
  }
}

/** True when another connector uses the port. */
export function isClaimedByOther(portId: string, connectorId: string | null): boolean {
  const owner = claims.get(portId);
  return owner != null && owner !== connectorId;
}

/** The first present port that is the stored interface and not in use by another connector. */
export function findPort(ports: SerialPortHandle[], identity: PortIdentity, connectorId: string): SerialPortHandle | null {
  return ports.find(p => p.info && matchesIdentity(p.info, identity) && !isClaimedByOther(p.info.id, connectorId)) ?? null;
}
