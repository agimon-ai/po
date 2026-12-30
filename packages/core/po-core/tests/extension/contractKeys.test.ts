import { DbAdapter, type PoDbAdapterService } from '@agimon-ai/po-contract/db';
import { defineServiceContract as definePortableContract } from '@agimon-ai/po-contract/serverContract';
import { defineServiceContract as defineCoreContract } from '@agimon-ai/po-core/serverPlugin';
import { SessionStorage, type PoSessionStorageService } from '@agimon-ai/po-persist';
import { Protocol } from '@agimon-ai/po-transport';
import type { PoProtocolService } from '@agimon-ai/po-transport';
import { Context } from 'effect';
import { describe, expect, it } from 'vitest';

import {
  PO_DB_ADAPTER_CONTRACT,
  PO_PROTOCOL_CONTRACT,
  PO_SESSION_STORAGE_CONTRACT,
} from '../../src/schemas/hostServiceContracts';

// The split packages export plain Context.Service keys; po-core keeps its contract objects. Both must resolve one binding.
// The key types differ by design; only the runtime key identity is under test.
const get = Context.get as unknown as (context: Context.Context<never>, key: unknown) => unknown;
const make = Context.make as unknown as (key: unknown, service: unknown) => Context.Context<never>;

describe('split package keys resolve po-core contract bindings', () => {
  it('po/protocol in both directions', () => {
    const protocol = { createServer: () => undefined, createClient: () => undefined } as unknown as PoProtocolService;
    expect(get(make(Protocol, protocol), PO_PROTOCOL_CONTRACT)).toBe(protocol);
    expect(get(make(PO_PROTOCOL_CONTRACT, protocol), Protocol)).toBe(protocol);
  });

  it('po/session-storage in both directions', () => {
    const sessions = { abiVersion: 1 } as unknown as PoSessionStorageService;
    expect(get(make(SessionStorage, sessions), PO_SESSION_STORAGE_CONTRACT)).toBe(sessions);
    expect(get(make(PO_SESSION_STORAGE_CONTRACT, sessions), SessionStorage)).toBe(sessions);
  });

  it('po/db-adapter in both directions', () => {
    const adapter = { abiVersion: 1, dialect: 'sqlite' } as unknown as PoDbAdapterService;
    expect(get(make(DbAdapter, adapter), PO_DB_ADAPTER_CONTRACT)).toBe(adapter);
    expect(get(make(PO_DB_ADAPTER_CONTRACT, adapter), DbAdapter)).toBe(adapter);
  });

  it('resolves the portable contract through the core facade in both directions', () => {
    const metadata = { scope: 'host', description: 'Exercise contract interoperability.' } as const;
    const core = defineCoreContract<string>('po/test-contract', metadata);
    const portable = definePortableContract<string>()('po/test-contract', metadata);
    expect(get(make(core, 'core'), portable)).toBe('core');
    expect(get(make(portable, 'portable'), core)).toBe('portable');
    expect(structuredClone(portable)).toEqual(structuredClone(core));
  });
});
