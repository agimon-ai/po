export function isTruthyEnvValue(value: string | undefined): boolean {
  if (!value) {
    return false;
  }

  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

export function isEmbeddingsEnabled(env?: Readonly<Record<string, string | undefined>>): boolean {
  return isTruthyEnvValue(env?.LOG_SINK_ENABLE_EMBEDDINGS);
}

const NAMED_PO_ENVIRONMENTS = new Set(['dev', 'test', 'staging', 'local']);

export function isNamedPoEnvironment(env?: Readonly<Record<string, string | undefined>>): boolean {
  const value = env?.PO_ENVIRONMENT?.trim().toLowerCase();
  return value !== undefined && NAMED_PO_ENVIRONMENTS.has(value);
}
