import type { PoContract } from '../../schemas/protocolContracts';

const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const prop = (value as Record<string, unknown>)[key];
    if (prop !== undefined) out[key] = canonicalize(prop);
  }
  return out;
}

function fnv1a64Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let hash = FNV_OFFSET_BASIS_64;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i]!);
    hash = (hash * FNV_PRIME_64) & MASK_64;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Pure synchronous 64-bit FNV-1a fingerprint (16 lowercase hex chars) over canonical JSON
 * of `{ name, version, params, state, methods }`. Portable across Node, Workers, browser, and RN.
 */
export function contractFingerprint(contract: PoContract): string {
  const descriptor = canonicalize({
    name: contract.name,
    version: contract.spec.version,
    params: contract.spec.params,
    state: contract.spec.state,
    methods: contract.spec.methods,
  });
  return fnv1a64Hex(JSON.stringify(descriptor));
}
