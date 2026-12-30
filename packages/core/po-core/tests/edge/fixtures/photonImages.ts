// Stands in for @agimon-ai/po-agent/images/cloudflare under vitest: its `.wasm` import is a
// wrangler CompiledWasm module that Node cannot load. Edge tests that never fit an image import
// cleanly; po-cloudflare's tests/providerImagesWorkerd.test.ts runs the real Photon build in workerd.
export function createCloudflarePhotonImages(): never {
  throw new Error('Photon runs only in workerd; see po-cloudflare tests/providerImagesWorkerd.test.ts');
}
