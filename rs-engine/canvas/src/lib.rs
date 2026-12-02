pub mod affine;
pub mod femto_parts;
pub mod frame;
#[cfg(target_arch = "wasm32")]
pub mod gpu;
pub mod instances;
pub mod photometry;
pub mod render;
pub mod scene;
pub mod scene_codec;
pub mod shaders;
pub mod spatial;
pub mod style;
pub mod svg_render;
pub mod types;
pub mod wasm_bindings;

// Equivalence and scaling tests of the incremental scene paths.
#[cfg(test)]
mod patch_tests;

// Equivalence and scaling tests of the pointer queries (rotation corners, handles).
#[cfg(test)]
mod query_tests;
