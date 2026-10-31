// [DEBUG-flk1] Temporary flicker instrumentation — remove after diagnosis.
import { watch } from 'vue';
import { useEngineStore } from '~/stores/engine-store';
import { isOnline } from '~/utils/sync/connectivity';
import { syncStatus } from '~/utils/sync/project-sync-service';

export default defineNuxtPlugin((nuxtApp) => {
  const t0 = performance.now();
  const lines: string[] = [];
  const counts = new Map<string, number>();
  const log = (msg: string) => lines.push(`${new Date().toISOString().slice(11, 23)} +${Math.round(performance.now() - t0)}ms ${msg}`);
  const send = () => {
    if (counts.size) {
      log(`actions/s ${JSON.stringify(Object.fromEntries(counts))}`);
      counts.clear();
    }
    if (!lines.length) return;
    const body = lines.splice(0).join('\n');
    fetch('/__debug-flk1', { method: 'POST', body }).catch(() => {});
  };
  setInterval(send, 1000);

  log(`[DEBUG-flk1] plugin init (page load) url=${location.pathname}`);
  // [DEBUG-flk1] forward console warnings/errors.
  for (const level of ['warn', 'error'] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      try {
        log(`console.${level} ${args.map(a => a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'string' ? a : JSON.stringify(a)).join(' ').slice(0, 400)}`);
      }
      catch { /* ignore */ }
      orig(...args);
    };
  }
  document.addEventListener('visibilitychange', () => log(`visibility ${document.visibilityState}`));
  document.addEventListener('webglcontextlost', e => log(`webglcontextlost ${(e.target as Element)?.className}`), true);
  document.addEventListener('webglcontextrestored', () => log('webglcontextrestored'), true);
  window.addEventListener('error', e => log(`window.error ${e.message}`));
  window.addEventListener('unhandledrejection', e => log(`unhandledrejection ${String(e.reason?.message ?? e.reason)}`));
  nuxtApp.hook('page:start', () => log(`page:start ${location.pathname}`));
  nuxtApp.hook('page:finish', () => log(`page:finish ${location.pathname}`));

  // [DEBUG-flk1] DOM mutations per second, grouped by nearest element with a class/id.
  const muts = new Map<string, number>();
  const label = (n: Node | null): string => {
    let el = (n instanceof Element ? n : n?.parentElement) ?? null;
    for (let i = 0; el && i < 6; i++, el = el.parentElement) {
      if (el.id) return `#${el.id}`;
      const cls = typeof el.className === 'string' ? el.className.split(' ').filter(Boolean).slice(0, 2).join('.') : '';
      if (cls) return `${el.tagName.toLowerCase()}.${cls}`;
    }
    return el?.tagName?.toLowerCase() ?? '?';
  };
  new MutationObserver((list) => {
    for (const m of list) {
      const key = `${m.type}:${label(m.target)}${m.attributeName ? `[${m.attributeName}]` : ''}`;
      muts.set(key, (muts.get(key) ?? 0) + 1);
    }
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  setInterval(() => {
    if (!muts.size) return;
    const top = [...muts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    log(`mutations/s ${JSON.stringify(Object.fromEntries(top))}`);
    muts.clear();
  }, 1000);

  // [DEBUG-flk1] canvas size changes + animation-frame gaps.
  const ro = new ResizeObserver((entries) => {
    for (const e of entries) log(`canvas resize ${label(e.target)} ${Math.round(e.contentRect.width)}x${Math.round(e.contentRect.height)}`);
  });
  const seen = new WeakSet<Element>();
  setInterval(() => {
    document.querySelectorAll('canvas').forEach((c) => {
      if (!seen.has(c)) { seen.add(c); ro.observe(c); log(`canvas added ${label(c)} attr=${c.width}x${c.height}`); }
    });
  }, 500);
  let lastFrame = performance.now();
  const frame = (t: number) => {
    if (t - lastFrame > 100 && document.visibilityState === 'visible') log(`rAF gap ${Math.round(t - lastFrame)}ms`);
    lastFrame = t;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  const store = useEngineStore();
  store.$onAction(({ name, args }) => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
    if (['loadProject', 'closeSession', 'applyProjectSnapshot', 'resetForLoad'].includes(name)) {
      log(`action ${name} ${JSON.stringify(args).slice(0, 120)}`);
    }
  });
  watch(() => store.projectLoading, v => log(`projectLoading=${v}`));
  watch(() => store.projectError, v => log(`projectError=${v}`));
  watch(() => store.sceneNodes.length, (v, o) => log(`sceneNodes.length ${o} -> ${v}`));
  watch(isOnline, v => log(`isOnline=${v}`));
  watch(() => ({ ...syncStatus.value }), v => log(`syncStatus ${JSON.stringify(v)}`), { deep: true });
});
