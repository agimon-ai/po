import { NATIVE_COMPOSITION_MAX_BYTES } from '@agimon-ai/po-web-security/browser';

export type HostModules = Readonly<Record<string, unknown>>;

/** Compatibility boundary for trusted code, not a JavaScript sandbox. */
export function evaluateComposition(source: string, hostModules: HostModules): unknown {
  if (source.length === 0 || new TextEncoder().encode(source).byteLength > NATIVE_COMPOSITION_MAX_BYTES) {
    throw new Error('Composition source is empty or exceeds the native size limit.');
  }
  const module: { exports: unknown } = { exports: {} };
  const hostRequire = (id: string): unknown => {
    if (typeof id !== 'string' || !Object.hasOwn(hostModules, id)) {
      throw new Error(`Unsupported composition import: ${String(id)}`);
    }
    return hostModules[id];
  };
  // ponytail: trusted CJS only. Untrusted plugins need a separate isolation architecture.
  // oxlint-disable-next-line typescript/no-implied-eval -- Approved trusted CJS evaluation, not a sandbox.
  new Function('require', 'module', 'exports', `"use strict";\n${source}`)(hostRequire, module, module.exports);
  return module.exports;
}
