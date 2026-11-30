;; ── Golden probe plugin (ABI 1.3) ─────────────────────────────────────────
;;
;; A deterministic test-only modifier for the golden frames (README.md next to
;; this file). It works for every signature (it reads the arity from the frame
;; context) and folds almost every sample and context field into its output,
;; so any change in what the engine hands to a plugin (positions, bases,
;; distribution, ranks, seeds, room, phase) changes the recorded DMX.
;;
;; out[i][k] = frac(common_i + base_k * 0.5 + k * 0.29) * p1 + p2
;; common_i  = x*0.731 + y*0.413 + phase*0.23 + groupIndex*0.07
;;           + headIndex*0.05 + seed/2^24 + spatial*0.37 + rank*0.11
;;           + distGroup*0.13 + z*0.031 + u*0.17 + v*0.19
;;           + timePhase + rankCount*0.03 + distGroupCount*0.02
;;           + worldAspect*0.01 + p0
;; Params: p0 offset (default 0), p1 scale (default 1), p2 bias (default 0);
;; p1 = 2, p2 = -1 gives the bipolar range.
;;
;; Plain f32 add/mul/floor only, so the JS bridge (V8) and wasmtime produce
;; bit-identical results. `probe.wasm` is this file compiled with the `wat`
;; crate; `tests/golden.rs` checks that both stay in sync
;; (`PM_WRITE_GOLDEN=1 cargo test --test golden` rewrites the .wasm).
(module
  (import "env" "memory" (memory 1))
  (import "env" "abort" (func $abort (param i32 i32 i32 i32)))
  (import "pm" "budget" (func $budget))
  (import "pm" "log" (func $log (param i32 i32)))
  (global $heap (mut i32) (i32.const 1024))
  (global $p0 (mut f32) (f32.const 0))
  (global $p1 (mut f32) (f32.const 1))
  (global $p2 (mut f32) (f32.const 0))

  (func (export "pm_abi_version") (result i32) (i32.const 103))

  ;; Bump allocator that grows the memory on demand (host buffers only).
  (func (export "pm_alloc") (param $b i32) (result i32) (local $p i32) (local $end i32) (local $need i32)
    (local.set $p (i32.and (i32.add (global.get $heap) (i32.const 15)) (i32.const -16)))
    (local.set $end (i32.add (local.get $p) (local.get $b)))
    (local.set $need
      (i32.sub (i32.shr_u (i32.add (local.get $end) (i32.const 65535)) (i32.const 16)) (memory.size)))
    (if (i32.gt_s (local.get $need) (i32.const 0))
      (then (if (i32.lt_s (memory.grow (local.get $need)) (i32.const 0)) (then unreachable))))
    (global.set $heap (local.get $end))
    (local.get $p))

  ;; Params p0..p2 (missing ones keep their defaults).
  (func (export "pm_prepare") (param $ptr i32) (param $n i32)
    (global.set $p0 (f32.const 0))
    (global.set $p1 (f32.const 1))
    (global.set $p2 (f32.const 0))
    (if (i32.gt_s (local.get $n) (i32.const 0)) (then (global.set $p0 (f32.load offset=0 (local.get $ptr)))))
    (if (i32.gt_s (local.get $n) (i32.const 1)) (then (global.set $p1 (f32.load offset=4 (local.get $ptr)))))
    (if (i32.gt_s (local.get $n) (i32.const 2)) (then (global.set $p2 (f32.load offset=8 (local.get $ptr))))))

  (func (export "pm_render") (param $ctx i32) (param $s i32) (param $n i32) (param $out i32)
    (local $i i32) (local $k i32) (local $arity i32) (local $sp i32) (local $op i32)
    (local $frame f32) (local $common f32) (local $v f32)
    (local.set $arity (i32.trunc_f32_s (f32.load offset=16 (local.get $ctx))))
    ;; Frame part: timePhase + rankCount*0.03 + distGroupCount*0.02 + worldAspect*0.01 + p0.
    (local.set $frame
      (f32.add
        (f32.add
          (f32.add
            (f32.load offset=32 (local.get $ctx))
            (f32.mul (f32.load offset=36 (local.get $ctx)) (f32.const 0.03)))
          (f32.add
            (f32.mul (f32.load offset=40 (local.get $ctx)) (f32.const 0.02))
            (f32.mul (f32.load offset=64 (local.get $ctx)) (f32.const 0.01))))
        (global.get $p0)))
    (block $done (loop $samples
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $sp (i32.add (local.get $s) (i32.mul (local.get $i) (i32.const 80))))
      (local.set $common
        (f32.add (local.get $frame)
        (f32.add
          (f32.add
            (f32.add
              (f32.add (f32.mul (f32.load offset=0 (local.get $sp)) (f32.const 0.731))
                       (f32.mul (f32.load offset=4 (local.get $sp)) (f32.const 0.413)))
              (f32.add (f32.mul (f32.load offset=8 (local.get $sp)) (f32.const 0.23))
                       (f32.mul (f32.load offset=12 (local.get $sp)) (f32.const 0.07))))
            (f32.add
              (f32.add (f32.mul (f32.load offset=20 (local.get $sp)) (f32.const 0.05))
                       (f32.mul (f32.load offset=28 (local.get $sp)) (f32.const 5.9604645e-8)))
              (f32.add (f32.mul (f32.load offset=52 (local.get $sp)) (f32.const 0.37))
                       (f32.mul (f32.load offset=56 (local.get $sp)) (f32.const 0.11)))))
          (f32.add
            (f32.add (f32.mul (f32.load offset=60 (local.get $sp)) (f32.const 0.13))
                     (f32.mul (f32.load offset=64 (local.get $sp)) (f32.const 0.031)))
            (f32.add (f32.mul (f32.load offset=68 (local.get $sp)) (f32.const 0.17))
                     (f32.mul (f32.load offset=72 (local.get $sp)) (f32.const 0.19)))))))
      (local.set $k (i32.const 0))
      (block $kdone (loop $components
        (br_if $kdone (i32.ge_s (local.get $k) (local.get $arity)))
        (local.set $v
          (f32.add
            (f32.add (local.get $common)
              (f32.mul
                (f32.load offset=32 (i32.add (local.get $sp) (i32.shl (local.get $k) (i32.const 2))))
                (f32.const 0.5)))
            (f32.mul (f32.convert_i32_s (local.get $k)) (f32.const 0.29))))
        (local.set $v (f32.sub (local.get $v) (f32.floor (local.get $v))))
        (local.set $op
          (i32.add (local.get $out)
            (i32.shl (i32.add (i32.mul (local.get $i) (local.get $arity)) (local.get $k)) (i32.const 2))))
        (f32.store (local.get $op) (f32.add (f32.mul (local.get $v) (global.get $p1)) (global.get $p2)))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))
        (br $components)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $samples)))))
