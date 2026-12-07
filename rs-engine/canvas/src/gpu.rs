//! Instanced shape pass on the WebGL2 context femtovg draws into (wasm only).
//!
//! One program, one quad, one draw call per instance range: heads, emitters,
//! border rings and strip bodies of any number of fixtures. The instance
//! buffers (`instances.rs`) are uploaded only where they changed. femtovg
//! sets all GL state it needs at the start of every flush; this pass sets
//! its own state and unbinds its program and vertex array afterwards.

use glow::HasContext;
use crate::instances::FLOATS_PER_INSTANCE;
use crate::render::RenderState;
use crate::scene::Scene;

/// GL objects of the pass.
pub struct GpuPass {
    gl: glow::Context,
    program: glow::Program,
    vao: glow::VertexArray,
    geom: glow::Buffer,
    colors: glow::Buffer,
    loc_cam: Option<glow::UniformLocation>,
    loc_view: Option<glow::UniformLocation>,
    /// Allocated instance capacity of the GPU buffers.
    capacity: usize,
}

/// Bytes of an f32 slice.
fn f32_bytes(v: &[f32]) -> &[u8] {
    // SAFETY: f32 has no padding; the byte view covers exactly the slice.
    unsafe { std::slice::from_raw_parts(v.as_ptr() as *const u8, std::mem::size_of_val(v)) }
}

/// Compiles one shader stage.
fn compile(gl: &glow::Context, kind: u32, src: &str) -> Result<glow::Shader, String> {
    // SAFETY: plain GL calls on a live context with objects created here.
    unsafe {
        let shader = gl.create_shader(kind)?;
        gl.shader_source(shader, src);
        gl.compile_shader(shader);
        if !gl.get_shader_compile_status(shader) {
            return Err(gl.get_shader_info_log(shader));
        }
        Ok(shader)
    }
}

impl GpuPass {
    /// Creates the pass on a WebGL2 context (the one femtovg uses).
    pub fn new(ctx: web_sys::WebGl2RenderingContext) -> Result<GpuPass, String> {
        let gl = glow::Context::from_webgl2_context(ctx);
        unsafe {
            let vs = compile(&gl, glow::VERTEX_SHADER, &crate::shaders::vertex())?;
            let fs = compile(&gl, glow::FRAGMENT_SHADER, &crate::shaders::fragment())?;
            let program = gl.create_program()?;
            gl.attach_shader(program, vs);
            gl.attach_shader(program, fs);
            gl.link_program(program);
            if !gl.get_program_link_status(program) {
                return Err(gl.get_program_info_log(program));
            }
            gl.delete_shader(vs);
            gl.delete_shader(fs);
            let loc_cam = gl.get_uniform_location(program, "u_cam");
            let loc_view = gl.get_uniform_location(program, "u_view");

            let vao = gl.create_vertex_array()?;
            gl.bind_vertex_array(Some(vao));
            // Quad corners (triangle strip), per vertex.
            let quad = gl.create_buffer()?;
            gl.bind_buffer(glow::ARRAY_BUFFER, Some(quad));
            gl.buffer_data_u8_slice(glow::ARRAY_BUFFER, f32_bytes(&[-1.0, -1.0, 1.0, -1.0, -1.0, 1.0, 1.0, 1.0]), glow::STATIC_DRAW);
            gl.enable_vertex_attrib_array(0);
            gl.vertex_attrib_pointer_f32(0, 2, glow::FLOAT, false, 8, 0);
            // Instance attributes (pointers are set per drawn range).
            for loc in 1..=4 {
                gl.enable_vertex_attrib_array(loc);
                gl.vertex_attrib_divisor(loc, 1);
            }
            let geom = gl.create_buffer()?;
            let colors = gl.create_buffer()?;
            gl.bind_vertex_array(None);
            gl.bind_buffer(glow::ARRAY_BUFFER, None);
            Ok(GpuPass { gl, program, vao, geom, colors, loc_cam, loc_view, capacity: 0 })
        }
    }

    /// Uploads changed instance data (everything after a reallocation).
    pub fn upload(&mut self, scene: &mut Scene) {
        let n = scene.inst.len();
        let gl = &self.gl;
        unsafe {
            if scene.realloc || n > self.capacity {
                self.capacity = n.max(1);
                gl.bind_buffer(glow::ARRAY_BUFFER, Some(self.geom));
                gl.buffer_data_size(glow::ARRAY_BUFFER, (self.capacity * FLOATS_PER_INSTANCE * 4) as i32, glow::DYNAMIC_DRAW);
                gl.buffer_sub_data_u8_slice(glow::ARRAY_BUFFER, 0, f32_bytes(&scene.inst.geom));
                gl.bind_buffer(glow::ARRAY_BUFFER, Some(self.colors));
                gl.buffer_data_size(glow::ARRAY_BUFFER, (self.capacity * 4) as i32, glow::DYNAMIC_DRAW);
                gl.buffer_sub_data_u8_slice(glow::ARRAY_BUFFER, 0, &scene.inst.colors);
            } else {
                if let Some((lo, hi)) = scene.geom_dirty {
                    gl.bind_buffer(glow::ARRAY_BUFFER, Some(self.geom));
                    let v = &scene.inst.geom[lo * FLOATS_PER_INSTANCE..hi * FLOATS_PER_INSTANCE];
                    gl.buffer_sub_data_u8_slice(glow::ARRAY_BUFFER, (lo * FLOATS_PER_INSTANCE * 4) as i32, f32_bytes(v));
                }
                if let Some((lo, hi)) = scene.color_dirty {
                    gl.bind_buffer(glow::ARRAY_BUFFER, Some(self.colors));
                    gl.buffer_sub_data_u8_slice(glow::ARRAY_BUFFER, (lo * 4) as i32, &scene.inst.colors[lo * 4..hi * 4]);
                }
            }
            gl.bind_buffer(glow::ARRAY_BUFFER, None);
        }
        scene.realloc = false;
        scene.geom_dirty = None;
        scene.color_dirty = None;
    }

    /// Draws instance ranges [start, end) with the current camera.
    pub fn draw(&self, state: &RenderState, ranges: &[(u32, u32)]) {
        let gl = &self.gl;
        let stride = (FLOATS_PER_INSTANCE * 4) as i32;
        unsafe {
            gl.use_program(Some(self.program));
            gl.uniform_3_f32(self.loc_cam.as_ref(), state.cam_x, state.cam_y, state.scale);
            gl.uniform_2_f32(self.loc_view.as_ref(), state.viewport_w, state.viewport_h);
            gl.bind_vertex_array(Some(self.vao));
            gl.disable(glow::CULL_FACE);
            gl.disable(glow::STENCIL_TEST);
            gl.disable(glow::SCISSOR_TEST);
            gl.disable(glow::DEPTH_TEST);
            gl.enable(glow::BLEND);
            gl.blend_func(glow::ONE, glow::ONE_MINUS_SRC_ALPHA);
            gl.color_mask(true, true, true, true);
            for &(start, end) in ranges {
                if end <= start { continue; }
                let base = start as i32;
                gl.bind_buffer(glow::ARRAY_BUFFER, Some(self.geom));
                gl.vertex_attrib_pointer_f32(1, 2, glow::FLOAT, false, stride, base * stride);
                gl.vertex_attrib_pointer_f32(2, 4, glow::FLOAT, false, stride, base * stride + 8);
                gl.vertex_attrib_pointer_f32(3, 4, glow::FLOAT, false, stride, base * stride + 24);
                gl.bind_buffer(glow::ARRAY_BUFFER, Some(self.colors));
                gl.vertex_attrib_pointer_f32(4, 4, glow::UNSIGNED_BYTE, true, 4, base * 4);
                gl.draw_arrays_instanced(glow::TRIANGLE_STRIP, 0, 4, (end - start) as i32);
            }
            gl.bind_vertex_array(None);
            gl.bind_buffer(glow::ARRAY_BUFFER, None);
            gl.use_program(None);
        }
    }
}
