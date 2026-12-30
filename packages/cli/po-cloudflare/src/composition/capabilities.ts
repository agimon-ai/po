import type { FederationCapabilities, FederationEnvelope } from '@agimon-ai/po-core';
import {
  createCapabilityDirectory,
  createCapabilityManifest,
  verifyCapabilityManifest,
  type NetworkRosterState,
} from '@agimon-ai/po-mesh';
import { federationDigest } from '@agimon-ai/po-web-security/deviceProof';
import composition from 'virtual:po-capabilities';

import { DurableObjectDatabase } from './durableObjectDatabase';
import { CloudNetworkStorage } from './network';
import { workerWebSecurityCrypto } from './platform';

/** Advisory C7 state, never an operation authorizer. One instance per network DO activation. */
export class CloudCapabilities {
  #manifest?: FederationEnvelope<'po/capabilities/v1'>;
  #checkedAt = 0;
  #publishedTo?: string;
  #directory: ReturnType<typeof createCapabilityDirectory>;

  constructor(
    readonly network: CloudNetworkStorage,
    storage: DurableObjectStorage,
    readonly hostId: string,
    readonly executionEnabled = false,
    readonly discoveryEnabled = false,
  ) {
    this.#directory = createCapabilityDirectory(new DurableObjectDatabase(storage));
  }

  async own(roster: NetworkRosterState): Promise<FederationEnvelope<'po/capabilities/v1'>> {
    const now = Date.now();
    if (
      !this.#manifest ||
      (now - this.#checkedAt >= 10 * 60_000 && this.#manifest.payload.expiresAt - now < 60 * 60_000)
    ) {
      const manifest = createCapabilityManifest({
        ...composition,
        hostId: this.hostId,
        networkId: roster.networkId,
        now,
      });
      // Only the installed package may advertise its declared execution operations.
      if (!this.executionEnabled || !this.discoveryEnabled) {
        for (const pkg of manifest.packages) {
          if (pkg.name !== '@agimon-ai/po-network') continue;
          for (const operation of pkg.operations)
            operation.names = operation.names.filter((name) =>
              name === 'directory.discover'
                ? this.discoveryEnabled
                : this.executionEnabled || !name.startsWith('execution.'),
            );
        }
      }
      this.#manifest = this.network.signManifest(manifest);
      this.#publishedTo = undefined;
    }
    if (now - this.#checkedAt >= 10 * 60_000) this.#checkedAt = now;
    return this.#manifest;
  }

  nextCheckAt(): number | undefined {
    return this.#manifest ? this.#checkedAt + 10 * 60_000 : undefined;
  }

  async directory() {
    return this.#directory;
  }

  async request(
    roster: NetworkRosterState,
    hostId: string,
    operation: 'directory.read' | 'directory.publish' | 'capabilities',
    input?: unknown,
  ): Promise<unknown> {
    const host = roster.hosts.find((entry) => entry.hostId === hostId);
    if (!host) return undefined;
    const method = operation === 'capabilities' ? 'GET' : 'POST';
    const path = `/api/networks/${roster.networkId}/network/${operation}`;
    const body = method === 'GET' ? '' : JSON.stringify(input);
    for (const endpoint of host.endpoints) {
      try {
        const url = new URL(path, endpoint);
        if (url.protocol !== 'https:') continue;
        const now = Date.now();
        const proof = this.network.signHostRequest({
          networkId: roster.networkId,
          hostId: this.hostId,
          destination: hostId,
          method,
          path,
          bodyHash: federationDigest(body, workerWebSecurityCrypto),
          nonce: crypto.randomUUID(),
          issuedAt: now,
          expiresAt: now + 60_000,
        });
        const response = await fetch(url, {
          method,
          headers: { 'content-type': 'application/json', 'x-po-host-proof': JSON.stringify(proof) },
          ...(method === 'POST' ? { body } : {}),
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });
        if (response.ok) return await response.json();
      } catch {
        // Advisory peer unavailable. Try another advertised endpoint, then retain the last verified cache.
        continue;
      }
    }
    return undefined;
  }

  async publish(roster: NetworkRosterState): Promise<string | undefined> {
    const own = await this.own(roster);
    const directory = await this.#directory;
    const lease = this.network.read<import('@agimon-ai/po-mesh').Lease>('gateway-lease');
    const gateway =
      lease && this.network.gatewayActive(roster.networkId, lease.candidate, Date.now()) ? lease.candidate : undefined;
    if (gateway === this.hostId) {
      await directory.publish(own, roster, Date.now());
    } else if (gateway && this.#publishedTo !== gateway) {
      if (await this.request(roster, gateway, 'directory.publish', own)) this.#publishedTo = gateway;
    }
    return gateway;
  }

  async refresh(roster: NetworkRosterState): Promise<Map<string, FederationCapabilities>> {
    const gateway = await this.publish(roster);
    const own = await this.own(roster);
    const directory = await this.#directory;
    const envelopes =
      gateway === this.hostId
        ? await directory.read(roster, Date.now())
        : gateway
          ? await this.request(roster, gateway, 'directory.read', { networkId: roster.networkId })
          : [];
    for (const envelope of Array.isArray(envelopes) ? envelopes : []) {
      const manifest = await verifyCapabilityManifest(envelope, roster, Date.now());
      if (manifest) {
        const cached = this.network.read<FederationEnvelope<'po/capabilities/v1'>>(`capability:${manifest.hostId}`);
        if (!cached || cached.payload.issuedAt < manifest.issuedAt)
          this.network.write(`capability:${manifest.hostId}`, envelope);
      }
    }
    const localOwner = roster.hosts.find((host) => host.hostId === this.hostId)?.owner;
    for (const host of roster.hosts) {
      if (
        host.hostId === this.hostId ||
        host.owner.issuer !== localOwner?.issuer ||
        host.owner.subject !== localOwner.subject
      )
        continue;
      const cached = this.network.read<FederationEnvelope<'po/capabilities/v1'>>(`capability:${host.hostId}`);
      if (cached && (await verifyCapabilityManifest(cached, roster, Date.now()))) continue;
      const envelope = await this.request(roster, host.hostId, 'capabilities');
      if (await verifyCapabilityManifest(envelope, roster, Date.now()))
        this.network.write(`capability:${host.hostId}`, envelope);
    }
    const manifests = new Map<string, FederationCapabilities>();
    for (const host of roster.hosts) {
      const cached = this.network.read<FederationEnvelope<'po/capabilities/v1'>>(`capability:${host.hostId}`);
      // Keep authenticated expired manifests to describe unavailable providers, but never use an obsolete roster key.
      if (
        cached &&
        (await verifyCapabilityManifest(cached, roster, Math.min(Date.now(), cached.payload.expiresAt - 30_000 - 1)))
      )
        manifests.set(host.hostId, cached.payload);
    }
    manifests.set(this.hostId, own.payload);
    return manifests;
  }
}
