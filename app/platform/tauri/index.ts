/**
 * Tauri platform (ADR 0003 D4): every capability is native — the in-process
 * Art-Net bridge (`artnetBridge`), `http` and `resources` (ADR 0004 D19),
 * `midi` and `serial` (step 3; ports are chosen in the in-app
 * `SerialPortPickerHost`) and the native engine host (`createEngineHost`,
 * ADR 0005 P5).
 *
 * Nothing is imported from `../web`: that module re-exports the worker engine
 * host, and importing it would emit the WASM engine worker chunk into the
 * desktop bundle although it never starts there.
 */
import type { Platform } from '@pixelmapper/extension-api';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { invoke } from '@tauri-apps/api/core';
import { createTauriArtNetBridge } from './artnet-bridge';
import { createTauriMidi } from './midi';
import { createTauriSerial } from './serial';
import { requestSerialPortPick } from '../../composables/use-serial-port-picker';
import { createTauriHttp, createTauriResources } from './native-files';
import { NO_WINDOW_CHROME, type WindowChrome } from '../window-chrome';
import { DESKTOP_ACCOUNT_POLICY, type AccountPolicy } from '../account-policy';
import { getSharedAgentBridge, type AgentBridge } from '../../utils/agents/agent-bridge';
import { UNKNOWN_MCP_SETUP, type McpSetupInfo } from '../../utils/agents/mcp-setup';

/**
 * Width reserved for the macOS traffic lights (positioned in tauri.conf.json):
 * buttons end at ~74 px, plus a gap before the first header button.
 */
const TRAFFIC_LIGHT_INSET = 92;

/** Entry point resolved by the `#platform` alias in Tauri builds. */
export function createPlatform(): Platform {
  return {
    kind: 'tauri',
    artnetBridge: createTauriArtNetBridge(),
    midi: createTauriMidi(),
    serial: createTauriSerial(requestSerialPortPick),
    http: createTauriHttp(),
    resources: createTauriResources(),
  };
}

/**
 * macOS windows use an overlay title bar (`titleBarStyle: Overlay` in
 * tauri.conf.json); other systems keep their native title bar.
 */
export function getWindowChrome(): WindowChrome {
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent);
  if (!isMac) return NO_WINDOW_CHROME;
  return { overlayTitleBar: true, trafficLightInset: TRAFFIC_LIGHT_INSET, onFullscreenChange: watchFullscreen };
}

/**
 * Reports the window's fullscreen state now and after every resize
 * (entering/leaving macOS fullscreen always resizes the window).
 */
function watchFullscreen(callback: (fullscreen: boolean) => void): () => void {
  const win = getCurrentWindow();
  let disposed = false;
  let unlisten: (() => void) | undefined;

  /** Reads the current state; ignores answers arriving after unsubscribe. */
  const report = () => {
    win.isFullscreen()
      .then((fullscreen) => { if (!disposed) callback(fullscreen); })
      .catch((err) => console.warn('[window-chrome] isFullscreen failed', err));
  };

  report();
  win.onResized(report)
    .then((fn) => { if (disposed) fn(); else unlisten = fn; })
    .catch((err) => console.warn('[window-chrome] onResized failed', err));

  return () => {
    disposed = true;
    unlisten?.();
  };
}

/** Account optional, cloud projects mirrored (ADR 0004 D3, D13–D15). */
export function getAccountPolicy(): AccountPolicy {
  return DESKTOP_ACCOUNT_POLICY;
}

/**
 * Engine host (ADR 0005 D4, P5): the native engine in `src-tauri` behind the
 * `EngineHost` contract; the WASM engine worker is never started here.
 */
export { createTauriEngineHost as createEngineHost } from './engine';

/** Native menu bar and file dialogs. */
export { createTauriAppShell as getAppShell } from './app-shell';

/** OFL library bundled into the app, works offline (ADR 0004 D18). */
export { createBundledFixtureLibrary as getFixtureLibrary } from './fixture-library';

/**
 * MCP bridge to `pixelmapper-mcp` (ADR 0002 B8). Until the in-process MCP
 * server lands, the webview uses the same WebSocket bridge as the browser.
 */
export function getAgentBridge(): AgentBridge {
  return getSharedAgentBridge('tauri');
}

/**
 * Token file, token and CLI path from the native side (`src-tauri/src/mcp.rs`):
 * the desktop app can pair itself without copy/paste.
 */
export async function getMcpSetupInfo(): Promise<McpSetupInfo> {
  try {
    return await invoke<McpSetupInfo>('mcp_setup_info');
  } catch (error) {
    console.warn('[mcp] setup info unavailable', error);
    return { ...UNKNOWN_MCP_SETUP };
  }
}
