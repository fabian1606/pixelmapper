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

/// Number of worker threads chunks are spread over (1 on wasm32).
pub fn threads() -> usize {
    #[cfg(not(target_arch = "wasm32"))]
    {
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
