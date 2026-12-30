declare module 'ruvector-onnx-embeddings-wasm/loader.js' {
  export interface Embedder {
    embedOne(text: string): Float32Array;
  }

  export interface LoaderModule {
    createEmbedder(modelName: string): Promise<Embedder>;
  }

  export function createEmbedder(modelName: string): Promise<Embedder>;
}
