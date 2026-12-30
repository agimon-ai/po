// QuickJS on workerd: the .wasm arrives as a module import (wrangler's CompiledWasm rule), because
// workerd refuses to compile wasm from bytes at runtime. edgeBuild's wasmModules() copies the file
// next to the bundle so wrangler can pick it up.
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync';
import wasmModule from '@jitl/quickjs-wasmfile-release-sync/wasm';
import { newQuickJSWASMModuleFromVariant, newVariant, type QuickJSWASMModule } from 'quickjs-emscripten';

/** A fresh wasm instance per call; the isolate caches it and replaces it when a run poisons it. */
export function loadQuickJs(): Promise<QuickJSWASMModule> {
  return newQuickJSWASMModuleFromVariant(newVariant(RELEASE_SYNC, { wasmModule }));
}
