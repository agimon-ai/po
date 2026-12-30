import type { CampModel } from '../_domain/campPlacement';
import { campMesh } from './campMesh';
import { frag, vertex } from './campShaders';
import { crewMesh, type Actor } from './crewMesh';

export interface StudioCamera {
  angle: number;
  zoom: number;
}

// World X,Z for eight stable stations. The portrait composition stacks the rear pair.
const desktop = [
  [-2.65, 2.1],
  [2.8, 2.1],
  [0, 4.55],
  [-4, -2.35],
  [4, -2.35],
  [0, -3.1],
  [-4.25, 4.25],
  [4.25, 4.25],
];
const phone = [
  [-1.6, 1.4],
  [1.57, 1.4],
  [0, 6],
  [-1.55, -4],
  [1.58, -4],
  [0, -8],
  [-2.1, 7],
  [2.1, 7],
];

export function roomGeometry(
  width: number,
  height: number,
  camera: StudioCamera,
  focus: number | null,
  actors: readonly (string | null)[],
  night: boolean,
) {
  const small = width < 700;
  const crew = (small ? phone : desktop).map(([x, z], i) => ({ x, z, name: actors[i] ?? null }));
  const target = focus === null ? undefined : crew[focus];
  const close = target?.name ? target : undefined;
  const ratio = small ? Math.min(width / 390, height / 844) : Math.min(width / 1440, height / 900);
  const scale = ratio * camera.zoom * (close ? (small ? 122 : 187) : small ? 60 : 88);
  const { angle } = camera,
    cos = Math.cos(angle),
    sin = Math.sin(angle);
  // Mirror the vertex shader's orthographic projection in CSS pixels. A close-up
  // only shifts the view transform, never the user's orbit or zoom settings.
  const horizontal = ({ x, z }: { x: number; z: number }) => scale * (x * cos - z * sin);
  const depth = ({ x, z }: { x: number; z: number }) => x * sin + z * cos;
  const ox = close ? (small ? 0 : 220 * ratio) - horizontal(close) : 0;
  const oy = close ? (small ? -30 : 172) * ratio - depth(close) * scale * 0.5 : 24;
  return projectRoom({ width, height, cos, sin, angle, scale, ox, oy, crew, focus, night });
}

function projectRoom(view: {
  width: number;
  height: number;
  cos: number;
  sin: number;
  angle: number;
  scale: number;
  ox: number;
  oy: number;
  crew: Actor[];
  reducedMotion?: boolean;
  focus: number | null;
  night: boolean;
}) {
  const { width, height, cos, sin, scale, ox, oy, crew } = view;
  const horizontal = ({ x, z }: { x: number; z: number }) => scale * (x * cos - z * sin);
  const depth = ({ x, z }: { x: number; z: number }) => x * sin + z * cos;
  const hits = crew.map((actor) => {
    if (!actor.name) return null;
    const elevate = (actor.y ?? 0) * scale * 0.866;
    const labelY = height / 2 + oy + depth(actor) * scale * 0.5 - elevate;
    const size = Math.max(44, 2.02 * scale);
    return { x: width / 2 + ox + horizontal(actor), y: labelY - scale * 0.9, labelY, size, depth: depth(actor) };
  });
  return { ...view, hits };
}

export type Room = ReturnType<typeof roomGeometry> & {
  timeOfDay?: number;
  homeSite?: string;
  fires?: { model?: CampModel; site: string; name?: string; x: number; z: number; start: number }[];
};

// Keep the new session's identity throughout the move. Only the camera travels.
export function travelRoom(from: Room, to: Room, progress: number) {
  if (progress >= 1) return to;
  const ease = progress * progress * (3 - 2 * progress);
  const mix = (a: number, b: number) => a + (b - a) * ease;
  return projectRoom({ ...to, ox: mix(from.ox, to.ox), oy: mix(from.oy, to.oy), scale: mix(from.scale, to.scale) });
}
function sphereMesh() {
  const sphere: number[] = [];
  const segU = 24,
    segV = 16;
  function point(i: number, j: number) {
    const u = (i * 2 * Math.PI) / segU,
      v = (j * Math.PI) / segV;
    sphere.push(Math.cos(u) * Math.sin(v), Math.cos(v), Math.sin(u) * Math.sin(v));
  }
  for (let i = 0; i < segU; i++)
    for (let j = 0; j < segV; j++) {
      point(i, j);
      point(i + 1, j);
      point(i, j + 1);
      point(i, j + 1);
      point(i + 1, j);
      point(i + 1, j + 1);
    }
  return new Float32Array(sphere);
}

export function createStudioRenderer(gl: WebGL2RenderingContext) {
  const program = gl.createProgram();
  if (!program) throw new Error('Cannot allocate camp program');
  const arrays: WebGLVertexArrayObject[] = [];
  const buffers: WebGLBuffer[] = [];
  function dispose() {
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.useProgram(null);
    for (const vao of arrays) gl.deleteVertexArray(vao);
    for (const buffer of buffers) gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
  }
  function attach(type: number, source: string) {
    const shader = gl.createShader(type);
    if (!shader) throw new Error('Cannot allocate camp shader');
    try {
      gl.shaderSource(shader, '#version 300 es\n' + source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
        throw new Error(gl.getShaderInfoLog(shader) ?? 'Camp shader compilation failed');
      gl.attachShader(program!, shader);
    } finally {
      gl.deleteShader(shader);
    }
  }
  function array() {
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('Cannot allocate camp geometry');
    arrays.push(vao);
    gl.bindVertexArray(vao);
    return vao;
  }
  function bind(data?: Float32Array<ArrayBuffer>) {
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error('Cannot allocate camp buffer');
    buffers.push(buffer);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    if (data) gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return buffer;
  }
  function attr(i: number, n: number, stride: number, start: number, div = 0) {
    gl.enableVertexAttribArray(i);
    gl.vertexAttribPointer(i, n, gl.FLOAT, false, stride * 4, start * 4);
    gl.vertexAttribDivisor(i, div);
  }
  try {
    attach(gl.VERTEX_SHADER, vertex);
    attach(gl.FRAGMENT_SHADER, frag);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw new Error(gl.getProgramInfoLog(program) ?? 'Camp link failed');
    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    const world = array(),
      camp = campMesh();
    bind(camp);
    attr(0, 3, 6, 0);
    attr(1, 3, 6, 3);
    const parts = array(),
      sphere = sphereMesh();
    bind(sphere);
    attr(0, 3, 3, 0);
    const buffer = bind();
    for (let i = 0; i < 4; i++) attr(i + 2, i === 3 ? 2 : 3, 11, i * 3, 1);
    const uniform = (name: string) => gl.getUniformLocation(program, name);
    const view = uniform('view'),
      offset = uniform('offset'),
      size = uniform('size'),
      time = uniform('time'),
      dusk = uniform('dusk'),
      actor = uniform('actor');
    let firstFrame = true;
    function draw(scene: ReturnType<typeof roomGeometry>, seconds: number, customScenery = false, speaking = false) {
      const { width, height, cos, sin, scale, ox, oy, night, crew, angle, focus } = scene;
      const w = gl.drawingBufferWidth,
        h = gl.drawingBufferHeight;
      gl.viewport(0, 0, w, h);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniform4f(view, cos, sin, (scale * 2) / width, (scale * 2) / height);
      gl.uniform2f(offset, (ox * 2) / width, (-oy * 2) / height);
      gl.uniform2f(size, w, h);
      gl.uniform1f(time, seconds);
      gl.uniform1f(dusk, night ? 1 : 0);
      if (!customScenery) {
        gl.uniform1i(actor, 0);
        gl.bindVertexArray(world);
        gl.drawArrays(gl.TRIANGLES, 0, camp.length / 6);
      }
      const instances = crewMesh(crew, angle, focus, seconds, customScenery, speaking);
      gl.bindVertexArray(parts);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, instances, gl.DYNAMIC_DRAW);
      gl.uniform1i(actor, 1);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, sphere.length / 3, instances.length / 11);
      // WebGL reports allocation failures via getError, not exceptions. Check
      // after the first upload without synchronizing the GPU on every frame.
      if (firstFrame) {
        if (gl.getError() !== gl.NO_ERROR) throw new Error('Camp draw failed');
        firstFrame = false;
      }
    }
    return { draw, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
