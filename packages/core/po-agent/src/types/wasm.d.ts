// Cloudflare workerd turns a .wasm import into a compiled WebAssembly.Module.
declare module '@silvia-odwyer/photon/photon_rs_bg.wasm' {
  const wasmModule: WebAssembly.Module;
  export default wasmModule;
}
