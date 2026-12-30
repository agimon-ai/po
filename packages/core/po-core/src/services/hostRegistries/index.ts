import {
  isRegistryRequest,
  type RegistryOperation,
  type RegistryRequest,
  type RegistryResponse,
} from '@agimon-ai/po-contract/registry';

import { sha256 } from '../runtimeIdentity';
import { conflict, fail, key, leaseOperations, matches, reference } from './leases';
import { projection } from './projection';
import type { HostRegistries, HostRegistriesOptions } from './type';

type Resource = RegistryRequest<'lease/lookup'>;
type Handlers = { [O in RegistryOperation]: (request: RegistryRequest<O>) => Promise<RegistryResponse<O>> };
const owner = ({ tool }: Resource) => ({ ownerId: tool, ownerKind: 'tool' });
const resource = ({ tool, resourceKey }: Resource) => key(tool, resourceKey);

/** For the local authenticated host router only. Packages receive only the admitted projection. */
export function createHostRegistries(options: HostRegistriesOptions): HostRegistries {
  const leases = leaseOperations(options);
  const { transaction, reconcile, now } = leases;
  const handlers: Handlers = {
    async 'browser/lookup'(input) {
      const row = await transaction((tx) => tx.getProcess({ resourceKey: resource(input) }));
      const browser = row?.metadata?.details as RegistryRequest<'process/register'>['browser'];
      if (!row || !browser || !(await reconcile(row))) return { browser: null };
      return { browser: { ...browser, pid: row.pid, leaseId: row.leaseId } };
    },
    async 'lease/lookup'(input) {
      const serviceKey = resource(input);
      const { port, row } = await transaction(async (tx) => ({
        port: await tx.getPort({ serviceKey }),
        row: await tx.getProcess({ resourceKey: serviceKey }),
      }));
      if (
        !port ||
        !row ||
        row.metadata?.provisional ||
        port.state !== 'confirmed' ||
        port.processLeaseId !== row.leaseId ||
        !(await reconcile(row))
      )
        return { lease: null };
      if (input.tool === 'po-logsink' && !(await options.os.health('http://127.0.0.1:' + port.port + '/health', 2000)))
        return { lease: null };
      if (input.tool !== 'po-logsink' && (await options.os.probePort(port.port))) return { lease: null };
      const valid = await transaction(async (tx) => {
        const current = await tx.getPort({ serviceKey });
        const process = await tx.getProcess({ resourceKey: serviceKey });
        return current && matches(current, port) && process && matches(process, row);
      });
      if (!valid) return { lease: null };
      return { lease: { port: port.port, pid: row.pid, processLeaseId: row.leaseId } };
    },
    'port/claim': (input) => leases.claim(owner(input), input.resourceKey, input.port, input.claimToken),
    async 'port/confirm'(input) {
      // A child may confirm before it registers. Keep its verified identity private until registration.
      await leases.register(owner(input), input.resourceKey, {
        pid: input.pid,
        token: crypto.randomUUID(),
        claim: input,
        provisional: true,
      });
      return { confirmed: true };
    },
    async 'port/release'(input) {
      return transaction(async (tx) => {
        const current = await tx.getPort({ serviceKey: resource(input) });
        if (!current) return { released: false };
        if (!matches(current, input) || current.claimTokenHash !== sha256(input.claimToken)) fail();
        if (current.processLeaseId) {
          const process = await tx.getProcess({ leaseId: current.processLeaseId });
          if (process?.metadata?.provisional) await tx.deleteProcess(process);
        }
        return { released: await tx.deletePort(current) };
      });
    },
    async 'process/register'(input) {
      if (input.browser && (input.tool !== 'browse-tool' || !input.resourceKey.startsWith('browser:')))
        fail('PO_REGISTRY_UNAUTHORIZED');
      return reference(
        await leases.register(owner(input), input.resourceKey, {
          pid: input.pid,
          token: input.leaseToken,
          claim: input.portClaim,
          metadata: input.browser,
        }),
      );
    },
    async 'process/status'(input) {
      if (
        input.tool === 'po-mcp-proxy' &&
        input.leaseId === 'bridgeCount' &&
        /^bridge:[0-9a-f]{64}$/.test(input.resourceKey)
      ) {
        const rows = await transaction((tx) => tx.listProcesses());
        for (const row of rows) {
          const name = row.metadata?.resource;
          if (
            row.ownerId === input.tool &&
            typeof name === 'string' &&
            name.startsWith(input.resourceKey + ':') &&
            (await reconcile(row))
          )
            return { alive: true };
        }
        return { alive: false };
      }
      const row = await transaction((tx) => tx.getProcess({ resourceKey: resource(input) }));
      return { alive: !!row && row.leaseId === input.leaseId && (await reconcile(row)) };
    },
    async 'process/release'(input) {
      return transaction(async (tx) => {
        const row = await tx.getProcess({ resourceKey: resource(input) });
        if (!row) return { released: false };
        if (!matches(row, input) || row.leaseTokenHash !== sha256(input.leaseToken)) fail();
        return { released: await tx.deleteProcess(row) };
      });
    },
    async 'lock/acquire'(input) {
      const lockKey = resource(input);
      const previous = await transaction((tx) => tx.getLock(lockKey));
      if (previous) await leases.reconcileBinding(previous);
      const lockTokenHash = sha256(input.lockToken);
      return transaction(async (tx) => {
        const current = await tx.getLock(lockKey);
        if (current) {
          if (current.lockTokenHash !== lockTokenHash || !current.expiresAt || current.expiresAt <= now()) conflict();
          return { fencingToken: current.fencingToken, expiresAt: current.expiresAt };
        }
        const fencingToken = await tx.nextFence(lockKey);
        const expiresAt = now() + 45000;
        if (
          !(await tx.putLock(
            {
              authorityScope: options.store.authorityScope,
              lockKey,
              ownerId: input.tool,
              fencingToken,
              lockTokenHash,
              state: 'starting',
              expiresAt,
              processLeaseId: null,
            },
            null,
          ))
        )
          conflict();
        return { fencingToken, expiresAt };
      });
    },
    async 'lock/confirm'(input) {
      const lockKey = resource(input);
      const row = await transaction((tx) => tx.getProcess({ resourceKey: lockKey }));
      if (
        !row ||
        row.leaseId !== input.processLeaseId ||
        row.leaseTokenHash !== sha256(input.leaseToken) ||
        !(await reconcile(row))
      )
        fail();
      await transaction(async (tx) => {
        const current = await tx.getLock(lockKey);
        const process = await tx.getProcess({ resourceKey: lockKey });
        if (
          !current ||
          current.fencingToken !== input.fencingToken ||
          current.lockTokenHash !== sha256(input.lockToken) ||
          !process ||
          !matches(process, row)
        )
          fail();
        if (current.state === 'confirmed') {
          if (current.processLeaseId !== row.leaseId) fail();
          return;
        }
        if (
          !current.expiresAt ||
          current.expiresAt <= now() ||
          !(await tx.putLock({ ...current, state: 'confirmed', processLeaseId: row.leaseId, expiresAt: null }, current))
        )
          fail();
      });
      return { confirmed: true };
    },
    async 'lock/release'(input) {
      return transaction(async (tx) => {
        const current = await tx.getLock(resource(input));
        if (!current) return { released: false };
        if (current.fencingToken !== input.fencingToken || current.lockTokenHash !== sha256(input.lockToken)) fail();
        return { released: await tx.deleteLock(current) };
      });
    },
    'session/get': (input) => options.sessions?.('session/get', input) ?? fail('PO_SERVER_UNAVAILABLE'),
    'session/list': (input) => options.sessions?.('session/list', input) ?? fail('PO_SERVER_UNAVAILABLE'),
    'session/close': (input) => options.sessions?.('session/close', input) ?? fail('PO_SERVER_UNAVAILABLE'),
  };
  return {
    ...projection(leases, options),
    async dispatch<O extends RegistryOperation>(op: O, input: RegistryRequest<O>) {
      if (!Object.hasOwn(handlers, op) || !isRegistryRequest(op, input)) fail('PO_REGISTRY_UNAUTHORIZED');
      return handlers[op](structuredClone(input));
    },
  };
}
