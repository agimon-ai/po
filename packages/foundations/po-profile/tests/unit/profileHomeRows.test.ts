import { describe, expect, it } from 'vitest';

import {
  computersOfOwner,
  profileHomeRows,
  type PairedComputer,
} from '../../src/extensions/(frontend)/_lib/profileHomeRows';
import type { ManagementCatalog, ManagementProfileSummary } from '../../src/types/profileManagement';

const personA = { issuer: 'https://identity.example', subject: 'alice' };
const personB = { issuer: 'https://identity.example', subject: 'bob' };

function summary(name: string, displayName: string, isDefault = false): ManagementProfileSummary {
  return {
    name,
    identity: { name: displayName },
    origin: 'personal',
    sourceId: 'files',
    kind: 'discovered',
    isDefault,
    editableSections: [],
  };
}

function catalog(profiles: ManagementProfileSummary[], defaultName?: string): ManagementCatalog {
  return {
    profiles,
    default: defaultName ? { name: defaultName, from: 'personal', available: true } : null,
    readiness: 'ready',
  };
}

describe('computersOfOwner', () => {
  it('excludes computers belonging to another account', () => {
    const hosts: PairedComputer[] = [
      { hostId: 'h1', label: 'Mac Studio', person: personA, connected: true },
      { hostId: 'h2', label: 'MacBook Pro', person: personA, connected: true },
      { hostId: 'h3', label: 'Bob Mini', person: personB, connected: true },
    ];
    expect(computersOfOwner(hosts, 'h1').map((host) => host.hostId)).toEqual(['h1', 'h2']);
    expect(computersOfOwner(hosts, 'h3').map((host) => host.hostId)).toEqual(['h3']);
  });

  it('joins unlinked computers to the single account, and isolates them when multiple accounts exist', () => {
    const singleAccount: PairedComputer[] = [
      { hostId: 'h1', label: 'Mac Studio', person: personA, connected: true },
      { hostId: 'h2', label: 'Unlinked Laptop', connected: true },
    ];
    expect(computersOfOwner(singleAccount, 'h1').map((host) => host.hostId)).toEqual(['h1', 'h2']);
    expect(computersOfOwner(singleAccount, 'h2').map((host) => host.hostId)).toEqual(['h1', 'h2']);

    const multiAccount: PairedComputer[] = [
      { hostId: 'h1', label: 'Mac Studio', person: personA, connected: true },
      { hostId: 'h2', label: 'Bob Mini', person: personB, connected: true },
      { hostId: 'h3', label: 'Unlinked 1', connected: true },
      { hostId: 'h4', label: 'Unlinked 2', connected: true },
    ];
    expect(computersOfOwner(multiAccount, 'h1').map((host) => host.hostId)).toEqual(['h1']);
    expect(computersOfOwner(multiAccount, 'h3').map((host) => host.hostId)).toEqual(['h3', 'h4']);
  });
});

describe('profileHomeRows', () => {
  it('lists every available profile even when the Home card supplier fails', () => {
    const hosts = [
      { hostId: 'staging', label: 'Staging', person: personA },
      { hostId: 'dev', label: 'Dev', person: personA },
      { hostId: 'other', label: 'Other', person: personB },
    ];
    const profiles = catalog(
      ['one', 'two', 'three', 'four'].map((name) => summary(name, name)),
      'one',
    );
    const rows = profileHomeRows(computersOfOwner(hosts, 'staging'), { dev: profiles, other: profiles }, Infinity);
    expect(rows.map((row) => row.key)).toEqual(['dev:one', 'dev:two', 'dev:three', 'dev:four']);
  });

  it('takes turns across computers with defaults first and caps at 3 rows', () => {
    const hosts: PairedComputer[] = [
      { hostId: 'h1', label: 'Mac Studio', person: personA, connected: true },
      { hostId: 'h2', label: 'MacBook Pro', person: personA, connected: true },
    ];
    const rows = profileHomeRows(
      hosts,
      {
        h1: catalog([summary('alpha', 'Alpha'), summary('beta', 'Beta', true), summary('gamma', 'Gamma')], 'beta'),
        h2: catalog([summary('delta', 'Delta'), summary('epsilon', 'Epsilon', true)], 'epsilon'),
      },
      3,
    );
    expect(
      rows.map((row) => ({
        key: row.key,
        hostId: row.hostId,
        hostLabel: row.hostLabel,
        isDefault: row.isDefault,
      })),
    ).toEqual([
      { key: 'h1:beta', hostId: 'h1', hostLabel: 'Mac Studio', isDefault: true },
      { key: 'h2:epsilon', hostId: 'h2', hostLabel: 'MacBook Pro', isDefault: true },
      { key: 'h1:alpha', hostId: 'h1', hostLabel: 'Mac Studio', isDefault: false },
    ]);
  });

  it('keeps same-name profiles on different computers separate with distinct keys and labels', () => {
    const hosts: PairedComputer[] = [
      { hostId: 'h1', label: 'Mac Studio', person: personA, connected: true },
      { hostId: 'h2', label: 'MacBook Pro', person: personA, connected: true },
    ];
    const rows = profileHomeRows(hosts, {
      h1: catalog([summary('po', 'Personal Po', true)], 'po'),
      h2: catalog([summary('po', 'Personal Po', true)], 'po'),
    });
    expect(rows.map((row) => [row.key, row.hostLabel, row.profile.name, row.isDefault])).toEqual([
      ['h1:po', 'Mac Studio', 'po', true],
      ['h2:po', 'MacBook Pro', 'po', true],
    ]);
  });

  it('omits host labels for a single computer and skips missing or offline catalogs', () => {
    const singleHost: PairedComputer[] = [{ hostId: 'h1', label: 'Mac Studio', person: personA, connected: true }];
    const singleRows = profileHomeRows(singleHost, {
      h1: catalog([summary('po', 'Personal Po', true)], 'po'),
    });
    expect(singleRows.map((row) => [row.key, row.hostLabel])).toEqual([['h1:po', undefined]]);

    const mixedHosts: PairedComputer[] = [
      { hostId: 'h1', label: 'Mac Studio', person: personA, connected: false },
      { hostId: 'h2', label: 'MacBook Pro', person: personA, connected: true },
    ];
    const mixedRows = profileHomeRows(mixedHosts, {
      h2: catalog([summary('po', 'Personal Po', true)], 'po'),
    });
    expect(mixedRows.map((row) => [row.key, row.hostLabel])).toEqual([['h2:po', 'MacBook Pro']]);
  });
});
