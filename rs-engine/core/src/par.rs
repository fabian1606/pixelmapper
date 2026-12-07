// ── Parallel helpers ─────────────────────────────
//
// Chunked loops of the render pipeline. Native builds run the chunks on the
// rayon thread pool; the wasm32 build (one thread in a worker) and engines
// with `parallel = false` run the same closure once over the whole range.
//
// Determinism: every value the engine computes depends only on its own
// inputs (never on a running sum over a chunk), so the output is identical
// for any chunking and thread count. Callers that write to scattered buffer
// indices from several chunks use `Scatter`, which is only sound when the
// written index sets of the chunks are disjoint; the engine checks that at
// sync time (`layout.rs`) and falls back to one serial chunk otherwise.

use std::marker::PhantomData;
use std::ops::Range;

/// Smallest chunk worth a task (below it the loop runs in one piece).
pub const MIN_CHUNK: usize = 2048;

/// True when this build can run chunks on several threads.
pub const fn available() -> bool {
    cfg!(not(target_arch = "wasm32"))
}

/// Number of worker threads chunks are spread over (1 on wasm32): the
/// size of the pool the calling thread belongs to, or of the pool a frame
/// started on this thread would use (`render`: the real-time pool while it
/// is active, else the global one).
pub fn threads() -> usize {
    #[cfg(not(target_arch = "wasm32"))]
    {
        if rayon::current_thread_index().is_none() {
            if let Some(pool) = active_realtime_pool() {
                return pool.current_num_threads().max(1);
            }
        }
        rayon::current_num_threads().max(1)
    }
    #[cfg(target_arch = "wasm32")]
    {
        1
    }
}

/// Chunk length for `len` items: about four chunks per thread, at least
/// `min_chunk` items each (load balance vs. task overhead).
#[cfg(not(target_arch = "wasm32"))]
fn chunk_len(len: usize, min_chunk: usize) -> usize {
    (len / (threads() * 4)).max(min_chunk).max(1)
}

/// Runs `f` over `0..len`, split into chunks that run in parallel when
/// `parallel` is set (native only); otherwise `f(0..len)` once.
pub fn for_chunks<F>(len: usize, parallel: bool, min_chunk: usize, f: F)
where
    F: Fn(Range<usize>) + Sync + Send,
{
    if len == 0 {
        return;
    }
    #[cfg(not(target_arch = "wasm32"))]
    if parallel && len > min_chunk && threads() > 1 {
        use rayon::prelude::*;
        let chunk = chunk_len(len, min_chunk);
        let n = len.div_ceil(chunk);
        (0..n).into_par_iter().for_each(|c| f(c * chunk..((c + 1) * chunk).min(len)));
        return;
    }
    let _ = (parallel, min_chunk);
    f(0..len);
}

/// Runs `f(start, chunk)` over contiguous chunks of `out` (parallel like
/// `for_chunks`); `start` is the chunk's offset in `out`.
pub fn for_slices<T, F>(out: &mut [T], parallel: bool, min_chunk: usize, f: F)
where
    T: Send,
    F: Fn(usize, &mut [T]) + Sync + Send,
{
    if out.is_empty() {
        return;
    }
    #[cfg(not(target_arch = "wasm32"))]
    if parallel && out.len() > min_chunk && threads() > 1 {
        use rayon::prelude::*;
        let chunk = chunk_len(out.len(), min_chunk);
        out.par_chunks_mut(chunk).enumerate().for_each(|(c, s)| f(c * chunk, s));
        return;
    }
    let _ = (parallel, min_chunk);
    f(0, out);
}

/// Elements per chunk of the parallel buffer fills / copies below.
const FILL_CHUNK: usize = 1 << 16;

/// `out.fill(v)` in parallel chunks (`for_slices`): a frame's 1–4 MB
/// buffers are not cleared on one thread.
pub fn fill<T: Copy + Send + Sync>(out: &mut [T], v: T, parallel: bool) {
    for_slices(out, parallel, FILL_CHUNK, |_, s| s.fill(v));
}

/// `out.copy_from_slice(src)` in parallel chunks (equal lengths).
pub fn copy<T: Copy + Send + Sync>(out: &mut [T], src: &[T], parallel: bool) {
    assert_eq!(out.len(), src.len(), "par::copy: length mismatch");
    for_slices(out, parallel, FILL_CHUNK, |start, s| s.copy_from_slice(&src[start..start + s.len()]));
}

// ── Pools ────────────────────────────────────────
//
// Render loops run on rayon's global pool. A host may size it and set up its
// threads once, before the first render (`configure`); otherwise rayon's
// default applies (one thread per core). Expensive one-off work that must
// not compete with frames — a layout job (`EffectEngine::layout_job`) — runs
// on a separate background pool (`background`), created on first use.

/// Which pool a thread belongs to (for the host's thread setup).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PoolRole {
    /// Render loops of the frame (global pool).
    Render,
    /// One-off builds off the frame path (`background`).
    Background,
    /// Frames rendered while the real-time pool is active
    /// (`configure_realtime`, `render`).
    RealTime,
}

/// Thread setup hook: runs on every pool thread when it starts.
pub type ThreadSetup = std::sync::Arc<dyn Fn(PoolRole) + Send + Sync>;

/// Pool sizes and thread setup (`configure`).
#[derive(Clone)]
pub struct PoolConfig {
    /// Render worker threads (0 = rayon's default).
    pub render_threads: usize,
    /// Background threads (0 = default: half the cores, at least 1).
    pub background_threads: usize,
    /// Called on each new pool thread (e.g. scheduling class).
    pub setup: Option<ThreadSetup>,
}

#[cfg(not(target_arch = "wasm32"))]
static BACKGROUND: std::sync::OnceLock<rayon::ThreadPool> = std::sync::OnceLock::new();
#[cfg(not(target_arch = "wasm32"))]
static BACKGROUND_CONFIG: std::sync::Mutex<Option<PoolConfig>> = std::sync::Mutex::new(None);

/// Sizes the render pool and remembers the background settings. Takes effect
/// only before the global pool is first used (rayon builds it once): `Err`
/// when it already exists. No-op on wasm32.
pub fn configure(config: PoolConfig) -> Result<(), String> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        *BACKGROUND_CONFIG.lock().unwrap_or_else(|e| e.into_inner()) = Some(config.clone());
        let mut builder = rayon::ThreadPoolBuilder::new().thread_name(|i| format!("pm-render-{i}"));
        if config.render_threads > 0 {
            builder = builder.num_threads(config.render_threads);
        }
        if let Some(setup) = config.setup {
            builder = builder.start_handler(move |_| setup(PoolRole::Render));
        }
        builder.build_global().map_err(|e| e.to_string())
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = config;
        Ok(())
    }
}

// ── Real-time render pool ────────────────────────
//
// A host may add a second, smaller render pool whose threads it schedules
// with a real-time policy (`configure_realtime`). Frames go through
// `render`: while that pool is active (`set_realtime`) the whole frame runs
// on it (`install`: its serial parts on one of its workers, its chunked
// loops on its threads), otherwise on the calling thread with the global
// pool. The host switches per show (a show that does not fit the tick runs
// on the larger global pool at normal scheduling). Output is identical
// either way (see *Determinism* above).

#[cfg(not(target_arch = "wasm32"))]
static REALTIME: std::sync::OnceLock<rayon::ThreadPool> = std::sync::OnceLock::new();
#[cfg(not(target_arch = "wasm32"))]
static REALTIME_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The real-time pool while it is active.
#[cfg(not(target_arch = "wasm32"))]
fn active_realtime_pool() -> Option<&'static rayon::ThreadPool> {
    REALTIME.get().filter(|_| REALTIME_ACTIVE.load(std::sync::atomic::Ordering::Relaxed))
}

/// Builds the real-time render pool (`threads` workers, `setup` on each
/// with `PoolRole::RealTime`), active from now on. `Err` when it exists or
/// cannot be built. No-op on wasm32.
pub fn configure_realtime(threads: usize, setup: Option<ThreadSetup>) -> Result<(), String> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let mut builder = rayon::ThreadPoolBuilder::new().num_threads(threads.max(1)).thread_name(|i| format!("pm-render-rt-{i}"));
        if let Some(setup) = setup {
            builder = builder.start_handler(move |_| setup(PoolRole::RealTime));
        }
        let pool = builder.build().map_err(|e| e.to_string())?;
        REALTIME.set(pool).map_err(|_| "real-time pool already built".to_string())?;
        set_realtime(true);
        Ok(())
    }
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (threads, setup);
        Ok(())
    }
}

/// True when a real-time pool exists.
pub fn has_realtime_pool() -> bool {
    #[cfg(not(target_arch = "wasm32"))]
    {
        REALTIME.get().is_some()
    }
    #[cfg(target_arch = "wasm32")]
    {
        false
    }
}

/// Makes `render` use the real-time pool (`true`) or the global pool.
pub fn set_realtime(active: bool) {
    #[cfg(not(target_arch = "wasm32"))]
    REALTIME_ACTIVE.store(active, std::sync::atomic::Ordering::Relaxed);
    #[cfg(target_arch = "wasm32")]
    let _ = active;
}

/// Runs one frame `f`: on the real-time pool while it is active, else
/// inline (global pool for its loops; always inline on wasm32).
pub fn render<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    #[cfg(not(target_arch = "wasm32"))]
    if let Some(pool) = active_realtime_pool() {
        return pool.install(f);
    }
    f()
}

/// Runs `f` on the background pool (its chunked loops use that pool's
/// threads, never the render pool's); inline on wasm32.
pub fn background<R: Send>(f: impl FnOnce() -> R + Send) -> R {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let pool = BACKGROUND.get_or_init(|| {
            let config = BACKGROUND_CONFIG.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
            let threads = config.as_ref().map(|c| c.background_threads).filter(|&n| n > 0).unwrap_or((cores / 2).max(1));
            let mut builder = rayon::ThreadPoolBuilder::new().num_threads(threads).thread_name(|i| format!("pm-build-{i}"));
            if let Some(setup) = config.and_then(|c| c.setup) {
                builder = builder.start_handler(move |_| setup(PoolRole::Background));
            }
            builder.build().expect("background thread pool")
        });
        pool.install(f)
    }
    #[cfg(target_arch = "wasm32")]
    {
        f()
    }
}

// ── Scattered writes ─────────────────────────────

/// Shared view of a mutable slice for chunks that write disjoint index
/// sets (e.g. the DMX slots of different targets).
pub struct Scatter<'a, T> {
    ptr: *mut T,
    len: usize,
    _marker: PhantomData<&'a mut [T]>,
}

// SAFETY: `Scatter` only hands out element accesses through unsafe methods
// whose contract requires that no two threads touch the same index.
unsafe impl<T: Send> Send for Scatter<'_, T> {}
unsafe impl<T: Send> Sync for Scatter<'_, T> {}

impl<'a, T: Copy> Scatter<'a, T> {
    /// Wraps `slice` for the duration of the borrow.
    pub fn new(slice: &'a mut [T]) -> Self {
        Self { ptr: slice.as_mut_ptr(), len: slice.len(), _marker: PhantomData }
    }

    /// Length of the wrapped slice.
    pub fn len(&self) -> usize {
        self.len
    }

    /// True when the wrapped slice is empty.
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Reads element `i` (panics when out of bounds).
    ///
    /// # Safety
    /// No other chunk may write index `i` while this chunk runs.
    #[inline]
    pub unsafe fn get(&self, i: usize) -> T {
        assert!(i < self.len);
        unsafe { *self.ptr.add(i) }
    }

    /// Writes element `i` (panics when out of bounds).
    ///
    /// # Safety
    /// No other chunk may read or write index `i` while this chunk runs.
    #[inline]
    pub unsafe fn set(&self, i: usize, v: T) {
        assert!(i < self.len);
        unsafe { *self.ptr.add(i) = v }
    }
}

// ── Join / background drop ───────────────────────

/// Runs `a` and `b`, in parallel when `parallel` (native only).
pub fn join<A, B, RA, RB>(parallel: bool, a: A, b: B) -> (RA, RB)
where
    A: FnOnce() -> RA + Send,
    B: FnOnce() -> RB + Send,
    RA: Send,
    RB: Send,
{
    #[cfg(not(target_arch = "wasm32"))]
    if parallel && threads() > 1 {
        return rayon::join(a, b);
    }
    let _ = parallel;
    (a(), b())
}

/// Drops `value` (e.g. replaced engine tables of tens of MB) on a pool
/// thread on native builds, inline on wasm32.
pub fn drop_in_background<T: Send + 'static>(value: T) {
    #[cfg(not(target_arch = "wasm32"))]
    if threads() > 1 {
        rayon::spawn(move || drop(value));
        return;
    }
    drop(value);
}

/// Inputs with at least this many elements are freed off the calling thread.
#[cfg(not(target_arch = "wasm32"))]
const BACKGROUND_DROP_MIN: usize = 16_384;

/// Drops `items` (e.g. a sync packet's entries with their own heap
/// buffers) on a pool thread when large, so the caller does not wait for
/// thousands of frees; inline on wasm32 or when small.
pub fn drop_later<T: Send + 'static>(items: Vec<T>) {
    #[cfg(not(target_arch = "wasm32"))]
    if items.len() >= BACKGROUND_DROP_MIN && threads() > 1 {
        rayon::spawn(move || drop(items));
        return;
    }
    drop(items);
}
