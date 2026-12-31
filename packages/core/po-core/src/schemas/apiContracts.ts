import { RecordFromPattern, StringKey, type Static, Type } from 'typebox';
import { Check } from 'typebox/value';

import { requireCurrentScope } from '../services/scopeInput';
import type { PoApiScope } from './packageApi';
import type { PoServerBundleOwner } from './serverBundle';

export const PO_API_CONTRACT_VERSION = 1;
export const PO_API_CONTRACT_FILE = 'contracts.json';
const Schema = Type.Unsafe<object | boolean>(
  Type.Union([Type.Boolean(), RecordFromPattern(StringKey, Type.Unknown())]),
);
const Scope = Type.Union([Type.Literal('host'), Type.Literal('workspace'), Type.Literal('session')]);
const Named = Type.String({ minLength: 1 });
const responseKeyPattern: string = '^(?:[1-5][0-9]{2}|default)$';
const ResponseSchema = Type.Object({
  description: Named,
  contentType: Type.Optional(Named),
  schema: Type.Optional(Schema),
  events: Type.Optional(RecordFromPattern(StringKey, Schema)),
});

/** Data-only package entry. Schemas use JSON Schema draft-07, including TypeBox output; OpenAPI export translates tuple keywords. */
export const PoApiContractSchema = Type.Object({
  version: Type.Literal(PO_API_CONTRACT_VERSION),
  protocols: Type.Optional(RecordFromPattern(StringKey, Named)),
  schemas: Type.Optional(RecordFromPattern(StringKey, Schema)),
  http: Type.Array(
    Type.Object({
      id: Named,
      scope: Scope,
      /** Omit for host-owned absolute routes. */
      basePath: Type.Optional(Type.String({ pattern: '^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$' })),
      path: Type.String({ pattern: '^/' }),
      method: Type.Union([
        Type.Literal('GET'),
        Type.Literal('POST'),
        Type.Literal('PUT'),
        Type.Literal('PATCH'),
        Type.Literal('DELETE'),
        Type.Literal('HEAD'),
        Type.Literal('OPTIONS'),
      ]),
      description: Named,
      availability: Type.Optional(Named),
      authentication: Type.Union([Type.Literal('none'), Type.Literal('owner'), Type.Literal('device')]),
      parameters: Type.Optional(
        Type.Array(
          Type.Object({
            name: Named,
            in: Type.Union([Type.Literal('path'), Type.Literal('query'), Type.Literal('header')]),
            required: Type.Boolean(),
            schema: Schema,
          }),
        ),
      ),
      body: Type.Optional(
        Type.Object({
          contentType: Named,
          contentTypes: Type.Optional(Type.Array(Named, { minItems: 1 })),
          required: Type.Boolean(),
          schema: Schema,
        }),
      ),
      responses: Object.assign(RecordFromPattern(responseKeyPattern, ResponseSchema), {
        minProperties: 1,
      }),
    }),
  ),
  sockets: Type.Array(
    Type.Object({
      id: Named,
      scope: Scope,
      description: Named,
      availability: Type.Optional(Named),
      service: Named,
      member: Named,
      direction: Type.Union([Type.Literal('client-to-server'), Type.Literal('server-to-client')]),
      kind: Type.Union([Type.Literal('method'), Type.Literal('state'), Type.Literal('channel')]),
      input: Schema,
      output: Type.Optional(Schema),
      errors: Type.Optional(Schema),
    }),
  ),
  /** Explicitly enumerate dynamic values whose shape is supplied at runtime. */
  dynamic: Type.Array(Type.String({ minLength: 1 })),
  gaps: Type.Optional(Type.Array(Named)),
});

export type PoApiContract = Static<typeof PoApiContractSchema>;
export type PoHttpContract = PoApiContract['http'][number];
export type PoSocketContract = PoApiContract['sockets'][number];

export function defineApiContract(contract: PoApiContract): PoApiContract {
  return contract;
}

/** Each `{ scope }` entry of `list` with the retired `global` refused; anything else as is. */
function hostScoped(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return list.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || !('scope' in entry)) return entry;
    const scope = requireCurrentScope(entry.scope);
    return scope === entry.scope ? entry : { ...entry, scope };
  });
}

/** A contract built before the rename, with its operations' `global` scope refused. */
function withHostContract(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
  const record = value as { http?: unknown; sockets?: unknown };
  return { ...value, http: hostScoped(record.http), sockets: hostScoped(record.sockets) };
}

export function parseApiContract(value: unknown): PoApiContract {
  const normalized = withHostContract(value);
  if (!Check(PoApiContractSchema, normalized)) throw new Error('Invalid Po API contract');
  const contract = normalized as PoApiContract;
  const ids = new Set<string>();
  for (const entry of [...contract.http, ...contract.sockets]) {
    const key = `${entry.scope}:${entry.id}`;
    if (ids.has(key)) throw new Error(`Duplicate API contract operation: ${key}`);
    ids.add(key);
  }
  // Reject non-JSON data rather than silently losing it during export.
  const visit = (item: unknown, ancestors: Set<object>): void => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item === 'number' && Number.isFinite(item)) return;
    if (typeof item !== 'object' || ancestors.has(item)) throw new Error('API contracts must contain finite JSON data');
    ancestors.add(item);
    for (const child of Object.values(item)) visit(child, ancestors);
    ancestors.delete(item);
  };
  visit(contract, new Set());
  return contract;
}

export interface PoPackageContract {
  packageName: string;
  packageVersion: string;
  scopes: readonly PoApiScope[];
  owners: readonly PoServerBundleOwner[];
  contract?: PoApiContract;
  problem?: string;
  /** Generation-relative compiler output, never imported by the export command. */
  module?: string;
}

export interface PoCompiledContracts {
  version: typeof PO_API_CONTRACT_VERSION;
  generation: string;
  fingerprint: string;
  packages: PoPackageContract[];
}

export function parseCompiledContracts(value: unknown): PoCompiledContracts {
  const PackageSchema = Type.Object({
    packageName: Named,
    packageVersion: Named,
    scopes: Type.Array(Scope, { uniqueItems: true }),
    owners: Type.Array(Type.Object({ preset: Named, layer: Named }), { minItems: 1 }),
    contract: Type.Optional(PoApiContractSchema),
    problem: Type.Optional(Named),
    module: Type.Optional(Type.String({ pattern: '^\\./[^\\\\%?#]+$' })),
  });
  const CompiledSchema = Type.Object({
    version: Type.Literal(PO_API_CONTRACT_VERSION),
    generation: Named,
    fingerprint: Type.String({ pattern: '^[a-f0-9]{64}$' }),
    packages: Type.Array(PackageSchema),
  });
  const normalized = withHostCompiled(value);
  if (!Check(CompiledSchema, normalized)) throw new Error('Invalid compiled API contracts');
  const data = normalized as PoCompiledContracts;
  const names = new Set<string>();
  for (const entry of data.packages) {
    if (names.has(entry.packageName) || entry.module?.split('/').includes('..'))
      throw new Error('Invalid compiled package contract');
    names.add(entry.packageName);
    if (entry.contract !== undefined) parseApiContract(entry.contract);
  }
  return data;
}

/** Compiled contracts written before the rename, with `global` package scopes and contract scopes refused. */
function withHostCompiled(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !Array.isArray((value as { packages?: unknown }).packages))
    return value;
  const packages = (value as { packages: unknown[] }).packages.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return entry;
    const record = entry as { scopes?: unknown; contract?: unknown };
    return {
      ...entry,
      ...(Array.isArray(record.scopes)
        ? { scopes: record.scopes.map((scope: unknown) => requireCurrentScope(scope)) }
        : {}),
      ...(record.contract === undefined ? {} : { contract: withHostContract(record.contract) }),
    };
  });
  return { ...value, packages };
}

/** Owner routes negotiated alongside po.session.switch@1. Never serialize an admission's settlement promise. */
export const SessionPickRequestId = Type.String({ minLength: 1, maxLength: 128, pattern: '^[!-~]+$' });
export const SessionPickResponse = Type.Object({
  id: Type.String(),
  status: Type.Union([Type.Literal('accepted'), Type.Literal('unchanged')]),
  disposition: Type.Union([
    Type.Literal('started'),
    Type.Literal('joined'),
    Type.Literal('queued'),
    Type.Literal('unchanged'),
  ]),
  winners: Type.Optional(
    RecordFromPattern(StringKey, Type.Object({ requestId: Type.String(), revision: Type.Integer() })),
  ),
});
export const SessionPickOptions = Type.Object({
  options: Type.Array(Type.Object({ id: Named, label: Named, description: Type.Optional(Type.String()) })),
});
