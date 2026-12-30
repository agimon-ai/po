import type { FileSystem } from '@agimon-ai/po-core/platform';

/** Worker issuers must use durable bindings, never a generated per-isolate key. */
export async function readOrCreateFile(_fs: FileSystem, _file: string, _create: () => string): Promise<string> {
  throw new Error('Worker identity requires PO_IDENTITY_ISSUER and PO_IDENTITY_JWT_KEY_WRAP bindings.');
}
