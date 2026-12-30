export async function createEmbedder() {
  return {
    embedOne() {
      return new Float32Array(384).fill(1);
    },
  };
}
