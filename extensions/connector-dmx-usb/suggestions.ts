/**
 * "USB DMX interface found" suggestions: present ports that can be a DMX
 * interface, have no connector yet and were not dismissed.
 *
 * Dismissals are kept per user and device in `localStorage`
 * (`pm:dmx-usb:dismissed:<user key>`), by identity key.
 */
import { ref, type Ref } from 'vue';
import { getUserKey, type SerialPortInfo } from '@pixelmapper/extension-api';
import { identityKey, identityOf, isDmxInterfaceCandidate, matchesIdentity, type PortIdentity } from './port-identity';

/** A port offered to the user. */
export interface PortSuggestion {
  info: SerialPortInfo;
  identity: PortIdentity;
  /** Identity key (dismissals, list key). */
  key: string;
}

/**
 * Candidate ports without a connector. A port counts as taken when a
 * connector's interface matches it; each connector takes one port, so the
 * second of two equal interfaces is still offered.
 */
export function unconnectedPorts(ports: SerialPortInfo[], taken: PortIdentity[]): PortSuggestion[] {
  const free = [...taken];
  const out: PortSuggestion[] = [];
  for (const info of ports) {
    if (!isDmxInterfaceCandidate(info)) continue;
    const used = free.findIndex(identity => matchesIdentity(info, identity));
    if (used !== -1) {
      free.splice(used, 1);
      continue;
    }
    const identity = identityOf(info);
    out.push({ info, identity, key: identityKey(identity) });
  }
  return out;
}

// ── Dismissals ──────────────────────────────────────

/** Storage key of the current user's dismissals. */
function storageKey(): string {
  return `pm:dmx-usb:dismissed:${getUserKey()}`;
}

/** Reads the dismissed keys (empty when unreadable). */
function load(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey()) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string') : []);
  }
  catch {
    return new Set();
  }
}

/** Dismissed suggestions of the current user. */
export function useDismissedPorts() {
  const dismissed: Ref<Set<string>> = ref(load());
  /** Stores and publishes a new set. */
  const save = (next: Set<string>) => {
    dismissed.value = next;
    try {
      localStorage.setItem(storageKey(), JSON.stringify([...next]));
    }
    catch (e) {
      console.warn('[dmx-usb] cannot store dismissed interfaces:', e);
    }
  };
  return {
    dismissed,
    /** Hides the suggestion for an interface. */
    dismiss: (key: string) => save(new Set([...dismissed.value, key])),
    /** Shows these suggestions again. */
    restore: (keys: Iterable<string>) => {
      const next = new Set(dismissed.value);
      for (const key of keys) next.delete(key);
      save(next);
    },
  };
}
