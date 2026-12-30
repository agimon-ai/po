// QuickJS for Node-hosted tests: quickjs-emscripten reads its own .wasm file. The Worker build
// replaces this file with quickjs.edge.ts, because workerd cannot compile wasm from bytes.
import { newQuickJSWASMModule, type QuickJSWASMModule } from 'quickjs-emscripten';

/** A fresh wasm instance per call; the isolate caches it and replaces it when a run poisons it. */
export function loadQuickJs(): Promise<QuickJSWASMModule> {
  return newQuickJSWASMModule();
}
