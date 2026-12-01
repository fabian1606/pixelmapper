// ── Parallel plugin render ───────────────────────
//
// One modifier instance's frame on the engine's thread pool. The serial
// render calls `pm_render` on consecutive chunks of ≤ `chunk_samples`
// samples on one plugin instance; here the chunks are claimed in order by a
// few members — the instance itself plus helpers, extra instances of the
// same module prepared with the same params — that run them at the same
// time, each in its own store (own memory and memory cap, own runaway
// deadline per call).
//
// Contract (the one chunking already relies on, ADR §6.6, and the SDK's
// `pm_render`): `render` is a pure function of (params, ctx, sample) that
// writes every output value. State a plugin derives in `pm_prepare` from
// its params (lookup tables, decoded params) is the same in every member;
// state it keeps or accumulates across `pm_render` calls, or outputs it
// leaves unwritten, would differ between members (as it already differs
// with the chunk size). The six built-ins and the SDK keep it: they only
// cache prepare-time values and reuse scratch objects that are written
// before every read.
//
// Exactness for every outcome:
// - Budget: one frame budget (`budget_base + budget_per_sample × count`)
//   is shared; stores take it in batches from an atomic pool. Each chunk
//   records the units it used and the logs with the units used when they
//   were written. Walking the chunks in order with the serial call's
//   remaining budget gives the serial outcome: the first chunk that failed,
//   or whose units exceed the rest, decides (budget overrun / its own trap,
//   abort or runaway), and only logs a serial call would have reached are
//   kept. A chunk stopped because the shared pool ran dry while the serial
//   call would still have had budget (batches held by other members) is
//   completed serially from that chunk on with the exact remaining budget.
// - Failure: one `PluginError` with the serial call's reason and message
//   (the caller drops the instance as before); outputs are not blended.
// - Members that failed are dropped (their state is unknown); a helper is
//   created and prepared lazily, re-prepared after every `prepare`, and its
//   own start / prepare logs are discarded (the serial path has none).

use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use rayon::prelude::*;
use wasmtime::Module;

use crate::runtime::{SampleFill, CTX_FIELDS};
use super::instance::{js_arity, PluginInstance, PluginTrap, TrapReason};
use super::{Bound, RuntimeConfig};

/// An extra instance of a bound modifier instance (parallel chunks).
pub(super) struct Helper {
    plugin: PluginInstance,
    /// `Bound::generation` it was last prepared under.
    generation: u64,
}

/// What one chunk did.
enum Record {
    /// Rendered with `used` budget units.
    Done { used: i64, logs: Vec<(i64, String)> },
    /// Failed after `used` units (`reason` budget: the shared budget was empty).
    Failed { trap: PluginTrap, used: i64, logs: Vec<(i64, String)> },
}

/// A member of the render: the instance itself or a helper slot.
enum Member<'a> {
    Primary(&'a mut PluginInstance),
    Helper(&'a mut Option<Helper>),
}

/// State of one parallel frame shared by the members.
struct Frame<'a> {
    ctx: &'a [f32],
    fill: &'a dyn SampleFill,
    count: usize,
    /// Samples per chunk (the last one may be shorter).
    chunk: usize,
    /// Shared frame budget.
    pool: Arc<AtomicI64>,
    /// Next chunk to claim.
    next: AtomicUsize,
    /// Chunks from this index on are not started (lowered by a failure).
    limit: AtomicUsize,
    records: Vec<Mutex<Option<Record>>>,
    /// Output slice of every chunk.
    outs: Vec<Mutex<Option<&'a mut [f32]>>>,
}

/// Locks ignoring poisoning (a panicking member is a bug either way).
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Renders the frame of `fill` with up to `threads` members (`threads` ≥ 2,
/// `out` holds at least count × arity values). Returns the outcome and the
/// `pm.log` messages a serial render would have produced, in its order.
pub(super) fn render(b: &mut Bound, cfg: &RuntimeConfig, ctx: &[f32], fill: &dyn SampleFill, out: &mut [f32], threads: usize) -> (Result<(), PluginTrap>, Vec<String>) {
    let count = fill.count();
    let arity = js_arity(ctx.get(crate::runtime::ctx::ARITY).copied());
    let ctx = &ctx[..CTX_FIELDS.min(ctx.len())];
    // About four chunks per member (load balance), within the chunk bounds.
    let chunk = count.div_ceil(threads * 4).max(cfg.parallel_min_chunk.max(1)).min(cfg.chunk_samples.max(1));
    let chunks = count.div_ceil(chunk);
    let members = threads.min(chunks).max(1);
    let budget = cfg.budget_base + cfg.budget_per_sample * count as i64;
    if b.helpers.len() < members - 1 {
        b.helpers.resize_with(members - 1, || None);
    }
    #[cfg(test)]
    {
        b.stats.0 += 1;
    }

    // ── Parallel phase ──
    let (poisoned, records) = {
        let frame = Frame {
            ctx,
            fill,
            count,
            chunk,
            pool: Arc::new(AtomicI64::new(budget)),
            next: AtomicUsize::new(0),
            limit: AtomicUsize::new(chunks),
            records: (0..chunks).map(|_| Mutex::new(None)).collect(),
            outs: out[..count * arity].chunks_mut(chunk * arity).map(|s| Mutex::new(Some(s))).collect(),
        };
        let (modules, params, generation) = ((&b.module, &b.counter), &b.params, b.generation);
        let mut list: Vec<Member> = std::iter::once(Member::Primary(&mut b.plugin))
            .chain(b.helpers.iter_mut().take(members - 1).map(Member::Helper))
            .collect();
        let poisoned: Vec<bool> = list
            .par_iter_mut()
            .map(|m| {
                let plugin = match m {
                    Member::Primary(p) => &mut **p,
                    Member::Helper(slot) => match ready(slot, modules, cfg, params, generation) {
                        Some(p) => p,
                        None => return false,
                    },
                };
                run(plugin, &frame)
            })
            .collect();
        drop(list);
        let Frame { records, .. } = frame;
        (poisoned, records.into_iter().map(|m| m.into_inner().unwrap_or_else(|e| e.into_inner())).collect::<Vec<_>>())
    };
    finish(b, cfg, ctx, fill, out, chunk, budget, poisoned, records)
}

/// Applies the serial outcome of the chunk records (`resolve`), completing
/// the frame serially when the records cannot tell.
#[allow(clippy::too_many_arguments)]
fn finish(b: &mut Bound, cfg: &RuntimeConfig, ctx: &[f32], fill: &dyn SampleFill, out: &mut [f32], chunk: usize, budget: i64, poisoned: Vec<bool>, records: Vec<Option<Record>>) -> (Result<(), PluginTrap>, Vec<String>) {
    // Failed helpers are dropped (recreated on demand).
    for (i, &p) in poisoned.iter().enumerate().skip(1) {
        if p {
            b.helpers[i - 1] = None;
        }
    }
    let (outcome, logs) = resolve(records, budget);
    match outcome {
        Outcome::Done => (Ok(()), logs),
        Outcome::Failed(trap) => (Err(trap), logs),
        Outcome::Resume { chunk: c, remaining } => resume(b, cfg, ctx, fill, out, c, chunk, remaining, poisoned[0], logs),
    }
}

/// What the serial render would have done (`resolve`).
#[derive(Debug, PartialEq)]
enum Outcome {
    /// Every chunk rendered within the budget.
    Done,
    /// Failed with this trap.
    Failed(PluginTrap),
    /// Undecided from chunk `chunk` on (its member ran dry or never ran it):
    /// render it and the rest serially with `remaining` units.
    Resume { chunk: usize, remaining: i64 },
}

/// Walks the chunk records in order with the serial call's remaining budget
/// (module header). Returns the outcome and the logs a serial call would
/// have written up to it.
fn resolve(records: Vec<Option<Record>>, budget: i64) -> (Outcome, Vec<String>) {
    let mut logs = Vec::new();
    // Logs written with at most `upto` budget units used.
    let keep = |chunk_logs: Vec<(i64, String)>, upto: i64, logs: &mut Vec<String>| {
        logs.extend(chunk_logs.into_iter().filter(|(mark, _)| *mark <= upto).map(|(_, m)| m));
    };
    let mut remaining = budget;
    for (c, record) in records.into_iter().enumerate() {
        match record {
            Some(Record::Done { used, logs: l }) if used <= remaining => {
                remaining -= used;
                keep(l, i64::MAX, &mut logs);
            }
            // (Cannot happen: the chunks together never use more than the budget.)
            Some(Record::Done { logs: l, .. }) => {
                keep(l, remaining, &mut logs);
                return (Outcome::Failed(PluginTrap::budget()), logs);
            }
            // The shared pool ran dry: a serial call fails here only when
            // this chunk alone needs more than what is left.
            Some(Record::Failed { trap, used, logs: l }) if trap.reason == TrapReason::Budget => {
                if used >= remaining {
                    keep(l, remaining, &mut logs);
                    return (Outcome::Failed(PluginTrap::budget()), logs);
                }
                return (Outcome::Resume { chunk: c, remaining }, logs);
            }
            // Its own trap / abort / runaway, unless the budget ends first.
            Some(Record::Failed { trap, used, logs: l }) => {
                if used > remaining {
                    keep(l, remaining, &mut logs);
                    return (Outcome::Failed(PluginTrap::budget()), logs);
                }
                keep(l, i64::MAX, &mut logs);
                return (Outcome::Failed(trap), logs);
            }
            // Never started (no member could run it).
            None => return (Outcome::Resume { chunk: c, remaining }, logs),
        }
    }
    (Outcome::Done, logs)
}

/// Renders chunks `c..` serially with the `remaining` budget on a clean
/// instance (the primary, a helper that did not fail, or a new one), which
/// becomes the primary.
#[allow(clippy::too_many_arguments)]
fn resume(b: &mut Bound, cfg: &RuntimeConfig, ctx: &[f32], fill: &dyn SampleFill, out: &mut [f32], c: usize, chunk: usize, remaining: i64, primary_failed: bool, mut logs: Vec<String>) -> (Result<(), PluginTrap>, Vec<String>) {
    #[cfg(test)]
    {
        b.stats.1 += 1;
    }
    if primary_failed {
        let helper = b.helpers.iter_mut().find_map(|h| h.take_if(|h| h.generation == b.generation));
        match helper {
            Some(h) => b.plugin = h.plugin,
            None => match fresh(&b.module, &b.counter, cfg, &b.params) {
                Ok(p) => b.plugin = p,
                Err(trap) => return (Err(trap), logs),
            },
        }
    }
    let result = b.plugin.render_from(ctx, fill, c * chunk, chunk, remaining, out);
    logs.extend(b.plugin.take_logs().into_iter().map(|(_, m)| m));
    (result, logs)
}

/// A new instance of `module` prepared with `params` (its start and prepare
/// logs dropped: a serial render does not produce them).
fn fresh(module: &Module, counter: &Module, cfg: &RuntimeConfig, params: &[f32]) -> Result<PluginInstance, PluginTrap> {
    let mut plugin = PluginInstance::create(module, counter, cfg)?;
    plugin.prepare(params)?;
    plugin.take_logs();
    Ok(plugin)
}

/// The helper of `slot`, created and / or prepared under `generation` when
/// needed; `None` (slot emptied) when that fails — the other members take
/// its chunks.
fn ready<'a>(slot: &'a mut Option<Helper>, (module, counter): (&Module, &Module), cfg: &RuntimeConfig, params: &[f32], generation: u64) -> Option<&'a mut PluginInstance> {
    if !slot.as_ref().is_some_and(|h| h.generation == generation) {
        let plugin = match slot.take() {
            Some(mut h) => {
                h.plugin.prepare(params).ok()?;
                h.plugin.take_logs();
                h.plugin
            }
            None => fresh(module, counter, cfg, params).ok()?,
        };
        *slot = Some(Helper { plugin, generation });
    }
    slot.as_mut().map(|h| &mut h.plugin)
}

/// One member: claims chunks in order until none is left or one fails.
/// Returns true when the member failed (its instance state is unknown).
fn run(plugin: &mut PluginInstance, frame: &Frame) -> bool {
    let regions = match plugin.regions(frame.ctx, frame.chunk) {
        Ok(r) => r,
        Err(_) => {
            plugin.take_logs();
            return true;
        }
    };
    plugin.set_pool(frame.pool.clone());
    let mut failed = false;
    loop {
        let c = frame.next.fetch_add(1, Ordering::Relaxed);
        if c >= frame.limit.load(Ordering::Relaxed) {
            break;
        }
        let start = c * frame.chunk;
        let n = frame.chunk.min(frame.count - start);
        let used0 = plugin.used();
        let mut result = plugin.call(&regions, frame.ctx, frame.fill, start, n);
        if result.is_ok() {
            if let Some(o) = lock(&frame.outs[c]).as_deref_mut() {
                result = plugin.read_out(&regions, o);
            }
        }
        let used = plugin.used() - used0;
        let logs = plugin.take_logs().into_iter().map(|(mark, m)| (mark - used0, m)).collect();
        let record = match result {
            Ok(()) => Record::Done { used, logs },
            Err(trap) => {
                failed = true;
                frame.limit.fetch_min(c + 1, Ordering::Relaxed);
                Record::Failed { trap, used, logs }
            }
        };
        *lock(&frame.records[c]) = Some(record);
        if failed {
            break;
        }
    }
    plugin.release_pool();
    failed
}

// ── Tests ────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// A finished chunk with `used` units and logs at the given marks.
    fn done(used: i64, marks: &[i64]) -> Option<Record> {
        Some(Record::Done { used, logs: marks.iter().map(|&m| (m, format!("{m}"))).collect() })
    }

    /// A failed chunk.
    fn failed(reason: TrapReason, used: i64, marks: &[i64]) -> Option<Record> {
        let trap = if reason == TrapReason::Budget { PluginTrap::budget() } else { PluginTrap { reason, message: "abort: x".into() } };
        Some(Record::Failed { trap, used, logs: marks.iter().map(|&m| (m, format!("{m}"))).collect() })
    }

    #[test]
    fn records_resolve_to_the_serial_outcome() {
        // All done within the budget.
        assert_eq!(resolve(vec![done(5, &[0, 5]), done(5, &[1])], 10), (Outcome::Done, vec!["0".into(), "5".into(), "1".into()]));
        // An own failure within the budget wins; later chunks do not count.
        let (o, logs) = resolve(vec![done(4, &[]), failed(TrapReason::Abort, 6, &[6]), failed(TrapReason::Trap, 0, &[0])], 10);
        assert_eq!((o, logs), (Outcome::Failed(PluginTrap { reason: TrapReason::Abort, message: "abort: x".into() }), vec!["6".to_string()]));
        // An own failure after more units than are left: the budget ends first
        // (logs only up to the remaining units).
        let (o, logs) = resolve(vec![done(4, &[]), failed(TrapReason::Abort, 7, &[6, 7])], 10);
        assert_eq!((o, logs), (Outcome::Failed(PluginTrap::budget()), vec!["6".to_string()]));
        // Ran dry needing more than is left: a budget overrun.
        let (o, logs) = resolve(vec![done(4, &[]), failed(TrapReason::Budget, 6, &[3, 6])], 10);
        assert_eq!((o, logs), (Outcome::Failed(PluginTrap::budget()), vec!["3".to_string(), "6".to_string()]));
        // Ran dry with budget left (others held batches): completed serially.
        let (o, logs) = resolve(vec![done(4, &[1]), failed(TrapReason::Budget, 2, &[1]), done(1, &[])], 10);
        assert_eq!((o, logs), (Outcome::Resume { chunk: 1, remaining: 6 }, vec!["1".to_string()]));
        // A chunk no member started.
        assert_eq!(resolve(vec![done(4, &[]), None], 10).0, Outcome::Resume { chunk: 1, remaining: 6 });
    }
}
