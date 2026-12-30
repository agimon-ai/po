import type { WebTemplateContribution } from '@agimon-ai/po-core/web';
import { Duration, Effect } from 'effect';

type Profile = NonNullable<WebTemplateContribution['graphics']>;
export type GraphicsResult = 'ready' | 'unsupported' | 'failed' | 'timeout';
let pending: Promise<GraphicsResult> | undefined;

/** Only in-flight work is shared. A save or a later launch gets fresh evidence. */
export function checkTemplateGraphics(profile: Profile): Promise<GraphicsResult> {
  if (profile !== 'webgl2-v1') return Promise.resolve('unsupported');
  return (pending ??= Promise.resolve()
    .then(probe)
    .catch((): GraphicsResult => 'failed')
    .finally(() => {
      pending = undefined;
    }));
}

async function probe(): Promise<GraphicsResult> {
  const deadline = performance.now() + 3000;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 512;
  const gl = canvas.getContext('webgl2', { antialias: true, preserveDrawingBuffer: true });
  if (!gl) return 'unsupported';
  const cleanup: (() => void)[] = [];
  try {
    const program = gl.createProgram();
    if (!program) return 'failed';
    cleanup.push(() => gl.deleteProgram(program));
    for (const [type, source] of [
      [gl.VERTEX_SHADER, 'in vec2 position; void main(){gl_Position=vec4(position,0.,1.);}'],
      [gl.FRAGMENT_SHADER, 'precision highp float; out vec4 color; void main(){color=vec4(1.,0.,0.,1.);}'],
    ] as const) {
      const shader = gl.createShader(type);
      if (!shader) return 'failed';
      cleanup.push(() => gl.deleteShader(shader));
      gl.shaderSource(shader, '#version 300 es\n' + source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.bindAttribLocation(program, 0, 'position');
    gl.linkProgram(program);
    const parallel = gl.getExtension('KHR_parallel_shader_compile');
    while (parallel && !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR)) {
      if (gl.isContextLost()) return 'failed';
      if (performance.now() >= deadline) return 'timeout';
      await Effect.runPromise(Effect.sleep(Duration.millis(16)));
    }
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return 'failed';
    gl.useProgram(program);
    const vertices = gl.createBuffer();
    if (!vertices) return 'failed';
    cleanup.push(() => gl.deleteBuffer(vertices));
    gl.bindBuffer(gl.ARRAY_BUFFER, vertices);
    gl.bufferData(gl.ARRAY_BUFFER, 1024 * 1024, gl.STATIC_DRAW);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array([-1, -1, 3, -1, -1, 3]));
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!fence) return 'failed';
    cleanup.push(() => gl.deleteSync(fence));
    gl.flush();
    let status = gl.clientWaitSync(fence, 0, 0);
    while (status === gl.TIMEOUT_EXPIRED) {
      if (gl.isContextLost()) return 'failed';
      if (performance.now() >= deadline) return 'timeout';
      await Effect.runPromise(Effect.sleep(Duration.millis(16)));
      status = gl.clientWaitSync(fence, 0, 0);
    }
    if (status === gl.WAIT_FAILED) return 'failed';
    const pixel = new Uint8Array(4);
    gl.readPixels(256, 256, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    if (performance.now() >= deadline) return 'timeout';
    return pixel[0] === 255 && gl.getError() === gl.NO_ERROR && !gl.isContextLost() ? 'ready' : 'failed';
  } finally {
    try {
      for (const dispose of cleanup.reverse()) dispose();
    } finally {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      canvas.width = canvas.height = 0;
    }
  }
}
