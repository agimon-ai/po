import type { PoServerGraph, PoServerGraphScopeDeclaration } from '@agimon-ai/po-core/serverPlugin';
type PoServerGraphScope = keyof PoServerGraph['scopes'];
type PoServerGraphModule = PoServerGraph['modules'][string];
const ALLOWED_SCOPES = new Set<string>(['host', 'workspace', 'session']);
const SHA256_HEX = /^[a-f0-9]{64}$/u;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPackageRelativePath(value: string): boolean {
  if (value === '' || value.startsWith('./') || value.startsWith('/') || value.startsWith('node_modules/')) {
    return false;
  }
  if (/[\\\0?#%]/u.test(value)) return false;
  const segments = value.split('/');
  return segments.every(
    (segment) => segment !== '' && segment !== '.' && segment !== '..' && segment !== 'node_modules',
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isSpecifierArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item !== '' && !item.includes('\0'));
}

function parseScopeDeclaration(scope: string, value: unknown): PoServerGraphScopeDeclaration {
  if (!isPlainRecord(value)) throw new Error(`Invalid server graph scope '${scope}': expected object`);
  const { provides, injects, follows, hooks } = value;
  if (!isStringArray(provides)) throw new Error(`Invalid server graph scope '${scope}.provides': expected string[]`);
  if (!isStringArray(injects)) throw new Error(`Invalid server graph scope '${scope}.injects': expected string[]`);
  if (!isStringArray(follows)) throw new Error(`Invalid server graph scope '${scope}.follows': expected string[]`);
  if (!isStringArray(hooks)) throw new Error(`Invalid server graph scope '${scope}.hooks': expected string[]`);
  return Object.freeze({
    provides: Object.freeze([...provides]),
    injects: Object.freeze([...injects]),
    follows: Object.freeze([...follows]),
    hooks: Object.freeze([...hooks]),
  });
}

/** Validate the `dist/po-server-graph.json` schema and normalize into a frozen object. */
export function parseServerGraph(
  raw: unknown,
  expected?: { readonly packageName?: string; readonly entry?: string },
): PoServerGraph {
  if (!isPlainRecord(raw)) throw new Error('Invalid server graph: expected JSON object');
  if (raw.version !== 1) throw new Error(`Unsupported server graph version: ${String(raw.version)}`);
  if (typeof raw.packageName !== 'string' || raw.packageName === '') {
    throw new Error('Invalid server graph packageName: expected non-empty string');
  }
  if (expected?.packageName !== undefined && raw.packageName !== expected.packageName) {
    throw new Error(`Server graph packageName mismatch: expected '${expected.packageName}', got '${raw.packageName}'`);
  }
  if (typeof raw.entry !== 'string' || !isPackageRelativePath(raw.entry)) {
    throw new Error('Invalid server graph entry: expected package-relative path without leading ./');
  }
  if (expected?.entry !== undefined && raw.entry !== expected.entry) {
    throw new Error(`Server graph entry mismatch: expected '${expected.entry}', got '${raw.entry}'`);
  }
  if (!isPlainRecord(raw.modules)) throw new Error('Invalid server graph modules: expected object');
  if (!Object.hasOwn(raw.modules, raw.entry)) {
    throw new Error(`Invalid server graph: entry '${raw.entry}' is missing from modules`);
  }
  const modules: Record<string, PoServerGraphModule> = Object.create(null);
  for (const [key, value] of Object.entries(raw.modules)) {
    if (!isPackageRelativePath(key)) {
      throw new Error(`Invalid server graph module path '${key}': expected package-relative path without leading ./`);
    }
    if (!isPlainRecord(value)) {
      throw new Error(`Invalid server graph module '${key}': expected object`);
    }
    if (typeof value.sha256 !== 'string' || !SHA256_HEX.test(value.sha256)) {
      throw new Error(`Invalid server graph module '${key}.sha256': expected 64-char lowercase hex`);
    }
    if (!isSpecifierArray(value.imports)) {
      throw new Error(`Invalid server graph module '${key}.imports': expected string[]`);
    }
    modules[key] = Object.freeze({
      sha256: value.sha256,
      imports: Object.freeze([...value.imports]),
    });
  }
  if (!isPlainRecord(raw.scopes)) throw new Error('Invalid server graph scopes: expected object');
  const scopes: Partial<Record<PoServerGraphScope, PoServerGraphScopeDeclaration>> = {};
  for (const [scope, value] of Object.entries(raw.scopes)) {
    if (!ALLOWED_SCOPES.has(scope)) {
      throw new Error(`Invalid server graph scope '${scope}': expected host, workspace, or session`);
    }
    scopes[scope as PoServerGraphScope] = parseScopeDeclaration(scope, value);
  }
  return Object.freeze({
    version: 1,
    packageName: raw.packageName,
    entry: raw.entry,
    modules: Object.freeze(modules),
    scopes: Object.freeze(scopes),
  });
}
