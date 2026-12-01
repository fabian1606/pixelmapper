// ── Inline budget counter ────────────────────────
//
// The toolchain instruments every function entry and loop iteration of a
// plugin with `call $pm.budget` (packages/plugin-toolchain/src/instrument.ts),
// so a plugin makes several budget calls per sample. As a call into another
// instance or the host, each one cost about as much as the plugin's own work
// in a cheap plugin (a third of a waveform frame).
//
// Before compiling, the native runtime rewrites the module so the counter
// runs inline: the budget global `left` becomes an import of the plugin
// (`pm.__budget_left`, a mutable i64 the store owns), and every direct
// `call $pm.budget` becomes
//
//     global.get $left  i64.const 0  i64.gt_s
//     if  global.get $left  i64.const 1  i64.sub  global.set $left
//     else  call $pm.budget  end
//
// which is the body of the counter itself: a unit is taken while one is
// left, otherwise the import (now the host's slow path, `host_budget`) takes
// the next batch of a shared frame budget or fails the call with the budget
// trap. Units, failures and log marks are therefore exactly the ones of the
// uninstrumented-call version, and so the ones of the JS runtime. Other uses
// of the import (indirect calls, `return_call`) keep calling it; the host
// function implements the same counter.
//
// Only modules the runtime would load anyway are rewritten: every import in
// `ALLOWED_IMPORTS`, a `pm.budget` of type `[] -> []`. Anything else (or a
// rewrite the encoder cannot express) is compiled unchanged, with the same
// behaviour and the slow per-call counter.

use wasm_encoder::reencode::{utils, Error as ReencodeError, Reencode};
use wasm_encoder::{BlockType, CodeSection, EntityType, Function, GlobalType, ImportSection, Instruction, Module, ValType};
use wasmparser::{CompositeInnerType, Operator, Parser, Payload, TypeRef};

use super::instance::ALLOWED_IMPORTS;

/// Module and name of the budget global a rewritten plugin imports.
pub(super) const LEFT_IMPORT: (&str, &str) = ("pm", "__budget_left");

/// What the first pass found out about a module.
struct Scan {
    /// Function index of the `pm.budget` import.
    budget: u32,
    /// Number of imported globals (the new import comes after them).
    imported_globals: u32,
}

/// Rewrites `wasm` with the inline budget counter (module header); `None`
/// when the module does not qualify or cannot be rewritten.
pub(super) fn inline_budget(wasm: &[u8]) -> Option<Vec<u8>> {
    let scan = scan(wasm)?;
    let mut module = Module::new();
    let mut r = Rewriter { scan };
    r.parse_core_module(&mut module, Parser::new(0), wasm).ok()?;
    Some(module.finish())
}

/// First pass: the budget import's function index, the imported global
/// count; `None` when an import is not allowed, there is no `pm.budget`, or
/// its type is not `[] -> []`.
fn scan(wasm: &[u8]) -> Option<Scan> {
    // Function types by type index: true = `[] -> []`.
    let mut empty_fn: Vec<bool> = Vec::new();
    let (mut funcs, mut globals) = (0u32, 0u32);
    let mut budget = None;
    for payload in Parser::new(0).parse_all(wasm) {
        match payload.ok()? {
            Payload::TypeSection(reader) => {
                for rec in reader {
                    for sub in rec.ok()?.types() {
                        let empty = matches!(&sub.composite_type.inner, CompositeInnerType::Func(f) if f.params().is_empty() && f.results().is_empty());
                        empty_fn.push(empty);
                    }
                }
            }
            Payload::ImportSection(reader) => {
                for import in reader.into_imports() {
                    let import = import.ok()?;
                    let name = format!("{}.{}", import.module, import.name);
                    if !ALLOWED_IMPORTS.contains(&name.as_str()) {
                        return None;
                    }
                    match import.ty {
                        TypeRef::Func(ty) => {
                            if name == "pm.budget" {
                                if !empty_fn.get(ty as usize).copied().unwrap_or(false) || budget.is_some() {
                                    return None;
                                }
                                budget = Some(funcs);
                            }
                            funcs += 1;
                        }
                        TypeRef::Global(_) => globals += 1,
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    Some(Scan { budget: budget?, imported_globals: globals })
}

/// Second pass (`Reencode`): appends the global import, shifts the defined
/// globals by one and inlines the counter at every `call $pm.budget`.
struct Rewriter {
    scan: Scan,
}

impl Rewriter {
    /// Index of the imported budget global.
    fn left(&self) -> u32 {
        self.scan.imported_globals
    }
}

impl Reencode for Rewriter {
    type Error = std::convert::Infallible;

    /// Defined globals move up by one behind the new import.
    fn global_index(&mut self, global: u32) -> Result<u32, ReencodeError<Self::Error>> {
        Ok(if global >= self.scan.imported_globals { global + 1 } else { global })
    }

    /// The module's imports, then the budget global.
    fn parse_import_section(&mut self, imports: &mut ImportSection, section: wasmparser::ImportSectionReader<'_>) -> Result<(), ReencodeError<Self::Error>> {
        utils::parse_import_section(self, imports, section)?;
        imports.import(LEFT_IMPORT.0, LEFT_IMPORT.1, EntityType::Global(GlobalType { val_type: ValType::I64, mutable: true, shared: false }));
        Ok(())
    }

    /// Copies a body, replacing each direct budget call by the inline counter.
    fn parse_function_body(&mut self, code: &mut CodeSection, func: wasmparser::FunctionBody<'_>) -> Result<(), ReencodeError<Self::Error>> {
        let mut f: Function = self.new_function_with_parsed_locals(&func)?;
        let mut reader = func.get_operators_reader()?;
        let (budget, left) = (self.scan.budget, self.left());
        while !reader.eof() {
            let op = reader.read()?;
            if let Operator::Call { function_index } = op {
                if function_index == budget {
                    for i in [
                        Instruction::GlobalGet(left),
                        Instruction::I64Const(0),
                        Instruction::I64GtS,
                        Instruction::If(BlockType::Empty),
                        Instruction::GlobalGet(left),
                        Instruction::I64Const(1),
                        Instruction::I64Sub,
                        Instruction::GlobalSet(left),
                        Instruction::Else,
                        Instruction::Call(budget),
                        Instruction::End,
                    ] {
                        f.instruction(&i);
                    }
                    continue;
                }
            }
            f.instruction(&self.instruction(op)?);
        }
        code.function(&f);
        Ok(())
    }
}

// ── Tests ────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// A module the rewrite applies to: budget calls at entry and in a loop,
    /// a defined global that moves behind the import.
    const LOOP_WAT: &str = r#"(module
      (import "env" "memory" (memory 1 256))
      (import "pm" "budget" (func $budget))
      (global $g (mut i32) (i32.const 7))
      (func (export "pm_render") (param i32 i32 i32 i32)
        call $budget
        (loop $l
          call $budget
          (global.set $g (i32.add (global.get $g) (i32.const 1)))
          (br_if $l (i32.lt_s (global.get $g) (i32.const 10)))))
      (export "g" (global $g)))"#;

    #[test]
    fn rewrites_budget_calls_and_shifts_globals() {
        let wasm = wat::parse_str(LOOP_WAT).unwrap();
        let out = inline_budget(&wasm).expect("rewritten");
        wasmparser::validate(&out).expect("valid module");
        // The new import is the only imported global; the old one moved to 1.
        let mut imports = Vec::new();
        let mut calls = 0;
        let mut export_g = None;
        for p in Parser::new(0).parse_all(&out) {
            match p.unwrap() {
                Payload::ImportSection(r) => imports.extend(r.into_imports().map(|i| i.unwrap()).map(|i| format!("{}.{}", i.module, i.name))),
                Payload::ExportSection(r) => {
                    for e in r {
                        let e = e.unwrap();
                        if e.name == "g" {
                            export_g = Some(e.index);
                        }
                    }
                }
                Payload::CodeSectionEntry(body) => {
                    let mut ops = body.get_operators_reader().unwrap();
                    while !ops.eof() {
                        if let Operator::Call { .. } = ops.read().unwrap() {
                            calls += 1;
                        }
                    }
                }
                _ => {}
            }
        }
        assert_eq!(imports, vec!["env.memory", "pm.budget", "pm.__budget_left"]);
        assert_eq!(export_g, Some(1));
        // Both calls remain, but only on the slow path inside an `else`.
        assert_eq!(calls, 2);
    }

    #[test]
    fn every_built_in_plugin_gets_the_inline_counter() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/golden/plugins");
        let mut n = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|e| e == "wasm") {
                let out = inline_budget(&std::fs::read(&path).unwrap()).unwrap_or_else(|| panic!("{} not rewritten", path.display()));
                wasmparser::validate(&out).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
                n += 1;
            }
        }
        assert!(n >= 6, "built-in copies missing");
    }

    #[test]
    fn leaves_unqualified_modules_alone() {
        // No budget import.
        let plain = wat::parse_str(r#"(module (func (export "pm_render") (param i32 i32 i32 i32)))"#).unwrap();
        assert!(inline_budget(&plain).is_none());
        // A forbidden import.
        let bad = wat::parse_str(r#"(module (import "pm" "budget" (func)) (import "x" "y" (func)))"#).unwrap();
        assert!(inline_budget(&bad).is_none());
        // A budget import of another type.
        let typed = wat::parse_str(r#"(module (import "pm" "budget" (func (param i32))))"#).unwrap();
        assert!(inline_budget(&typed).is_none());
        // Our own import name in the original is forbidden, so never rewritten.
        let sneaky = wat::parse_str(r#"(module (import "pm" "budget" (func)) (import "pm" "__budget_left" (global (mut i64))))"#).unwrap();
        assert!(inline_budget(&sneaky).is_none());
    }
}

