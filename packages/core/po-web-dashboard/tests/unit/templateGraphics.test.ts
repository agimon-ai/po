import { afterEach, expect, it, vi } from 'vitest';

import { checkTemplateGraphics } from '../../src/web/lib/templateGraphics';

function browser() {
  const loseContext = vi.fn();
  const gl = {
    NO_ERROR: 0,
    TIMEOUT_EXPIRED: 1,
    WAIT_FAILED: 2,
    createProgram: () => ({}),
    createShader: () => ({}),
    createBuffer: () => ({}),
    fenceSync: () => ({}),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    attachShader: vi.fn(),
    bindAttribLocation: vi.fn(),
    linkProgram: vi.fn(),
    getExtension: (name: string) => (name === 'WEBGL_lose_context' ? { loseContext } : null),
    getProgramParameter: () => true,
    useProgram: vi.fn(),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    bufferSubData: vi.fn(),
    enableVertexAttribArray: vi.fn(),
    vertexAttribPointer: vi.fn(),
    enable: vi.fn(),
    clear: vi.fn(),
    drawArrays: vi.fn(),
    flush: vi.fn(),
    clientWaitSync: () => 0,
    readPixels: (...args: unknown[]) => {
      (args.at(-1) as Uint8Array)[0] = 255;
    },
    getError: () => 0,
    isContextLost: () => false,
    deleteProgram: vi.fn(),
    deleteShader: vi.fn(),
    deleteBuffer: vi.fn(),
    deleteSync: vi.fn(),
  };
  const getContext = vi.fn(() => gl);
  vi.stubGlobal('document', { createElement: () => ({ getContext }) });
  return { gl, getContext, loseContext };
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it('shares the in-flight draw only and releases the context on success and failure', async () => {
  const { gl, getContext, loseContext } = browser();
  const check = checkTemplateGraphics('webgl2-v1');
  expect(checkTemplateGraphics('webgl2-v1')).toBe(check);
  expect(await check).toBe('ready');
  expect(getContext).toHaveBeenCalledOnce();
  expect(gl.drawArrays).toHaveBeenCalledOnce();
  expect(gl.deleteShader).toHaveBeenCalledTimes(2);
  expect(gl.deleteBuffer).toHaveBeenCalledOnce();
  expect(gl.deleteSync).toHaveBeenCalledOnce();
  gl.getProgramParameter = () => false;
  expect(await checkTemplateGraphics('webgl2-v1')).toBe('failed');
  expect(gl.deleteProgram).toHaveBeenCalledTimes(2);
  expect(loseContext).toHaveBeenCalledTimes(2);
});
it('rejects a failed GPU fence even when pixel readback would succeed', async () => {
  const { gl, loseContext } = browser();
  gl.clientWaitSync = () => gl.WAIT_FAILED;
  expect(await checkTemplateGraphics('webgl2-v1')).toBe('failed');
  expect(gl.deleteSync).toHaveBeenCalledOnce();
  expect(loseContext).toHaveBeenCalledOnce();
});
it('times out a stalled GPU and releases resources', async () => {
  vi.useFakeTimers();
  const { gl, loseContext } = browser();
  gl.clientWaitSync = () => gl.TIMEOUT_EXPIRED;
  const check = checkTemplateGraphics('webgl2-v1');
  await vi.advanceTimersByTimeAsync(3100);
  expect(await check).toBe('timeout');
  expect(loseContext).toHaveBeenCalledOnce();
  expect(gl.deleteSync).toHaveBeenCalledOnce();
});
it('fails closed without WebGL2 or after context loss', async () => {
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
  expect(await checkTemplateGraphics('webgl2-v1')).toBe('unsupported');
  const { gl, loseContext } = browser();
  gl.isContextLost = () => true;
  expect(await checkTemplateGraphics('webgl2-v1')).toBe('failed');
  expect(loseContext).toHaveBeenCalledOnce();
});
