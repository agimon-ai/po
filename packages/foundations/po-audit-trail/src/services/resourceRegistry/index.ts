import type {
  AuditResourceInput,
  AuditResourceProvider,
  AuditResourceRef,
  AuditResourceRegistry,
} from '@agimon-ai/po-core/serverPlugin';

const fileKinds = ['artifact.file', 'space.file', 'host.artifact', 'workspace.file'];

function valid(ref: AuditResourceRef) {
  return (
    [ref.kind, ref.scope, ref.id].every(
      (value) => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !/\p{Cc}/u.test(value),
    ) &&
    !/^(?:[\\/]|[a-z]:[\\/]|temporary:)/i.test(ref.id) &&
    !ref.id.split(/[\\/]/).some((part) => part === '..' || part === '.')
  );
}

/** Providers alone decide canonical identity and admission. Never accept an input scope as evidence. */
export function createResourceRegistry() {
  const providers = new Map<string, AuditResourceProvider>();
  const registry: AuditResourceRegistry = {
    register(provider) {
      if (providers.has(provider.kind)) throw new Error('Duplicate audit provider');
      providers.set(provider.kind, provider);
      return () => {
        if (providers.get(provider.kind) === provider) providers.delete(provider.kind);
      };
    },
  };
  async function canonical(input: AuditResourceInput, requireRead = false): Promise<AuditResourceRef | undefined> {
    if (/^@?temporary:/i.test(input.path ?? input.id ?? '')) return;
    const personal =
      input.kind === 'host.artifact' || (input.kind === 'file' && /^@?artifact:host\//u.test(input.path ?? ''));
    if (personal && providers.has('space.file')) {
      const id = input.id ?? input.path?.replace(/^@?artifact:host\//u, '');
      const ref = await canonical({ kind: 'space.file', space: 'personal', id }, requireRead);
      return ref && (!input.scope || input.scope === ref.scope) ? ref : undefined;
    }
    const kinds = input.kind === 'file' || input.kind === 'workspace.file' ? fileKinds : [input.kind];
    for (const kind of kinds) {
      const provider = providers.get(kind);
      if (!provider) continue;
      const ref = await provider.canonicalize(
        kind !== input.kind && input.kind === 'workspace.file' ? { ...input, kind: 'file' } : input,
      );
      if (!ref) continue;
      if (
        providers.get(kind) !== provider ||
        (ref.kind !== kind && !(kind === 'space.file' && ref.kind === 'host.artifact')) ||
        !valid(ref)
      )
        return;
      const resource = { kind: ref.kind, scope: ref.scope, id: ref.id };
      // Only the workspace provider opts into combining containment and initial access.
      const checked =
        kind === 'workspace.file' &&
        'canonicalizationChecksRead' in provider &&
        provider.canonicalizationChecksRead === true;
      if (requireRead && !checked && !(await readable(resource))) return;
      return resource;
    }
    return;
  }
  async function readable(ref: AuditResourceRef) {
    const kind = ref.kind === 'host.artifact' && ref.scope.startsWith('personal:') ? 'space.file' : ref.kind;
    const provider = providers.get(kind);
    try {
      return !!provider && valid(ref) && (await provider.canRead(ref)) && provider === providers.get(kind);
    } catch {
      return false;
    }
  }
  return { registry, canonical, readable };
}
