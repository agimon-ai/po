import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import { describe, expect, it, vi } from 'vitest';

import {
  createAuditLog,
  createHostTeam,
  createSessionShares,
  createTeamHost,
  deviceReaches,
  isOnTeam,
  remoteCallerStamps,
} from '../../src/builders/server/hostTeam';

const ISSUER = 'https://team.example';
const OWNER = { issuer: ISSUER, subject: 'owner' };

describe('the host team', () => {
  it('admits nobody until the team is read, then follows the sign-in server', async () => {
    let roster: { org: string; members: { subject: string; role: string }[] } | 'several' | undefined = {
      org: 'org',
      members: [
        { subject: 'owner', role: 'owner' },
        { subject: 'ann', role: 'member' },
      ],
    };
    const onChange = vi.fn();
    const onNotice = vi.fn();
    const team = createHostTeam({ onChange, onNotice, audit: vi.fn() });
    // No sign-in server on this host: a personal host.
    expect(team.team(OWNER)).toBeUndefined();
    expect(team.issuer()).toBeUndefined();
    const undo = team.service.setSource({ issuer: ISSUER, team: async () => roster });
    expect(team.issuer()).toBe(ISSUER);
    // An owner who signed in somewhere else has no team here.
    expect(team.team({ issuer: 'https://elsewhere', subject: 'owner' })).toBeUndefined();
    expect(team.team(OWNER)).toBe('loading');
    await team.refresh();
    const read = team.team(OWNER);
    expect(read).toMatchObject({ issuer: ISSUER, org: 'org', size: 2 });
    expect(read !== 'loading' && read?.role('ann')).toBe('member');
    expect(onChange).toHaveBeenCalledTimes(1);

    // An unchanged read tells nobody; a removal does.
    await team.refresh();
    expect(onChange).toHaveBeenCalledTimes(1);
    roster = { org: 'org', members: [{ subject: 'owner', role: 'owner' }] };
    team.service.changed();
    expect(team.team(OWNER)).toBe('loading');
    await team.refresh();
    const after = team.team(OWNER);
    expect(after !== 'loading' && after?.role('ann')).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(3);

    // An owner with no team is alone on the host. One with several admits nobody, and is told why.
    roster = undefined;
    await team.refresh();
    expect(team.team(OWNER)).toMatchObject({ org: '', size: 1 });
    roster = 'several';
    await team.refresh();
    expect(team.team(OWNER)).toBe('loading');
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('more than one team'));

    // Another owner is read afresh, never answered from the last one.
    roster = { org: 'org', members: [{ subject: 'owner', role: 'owner' }] };
    expect(team.team({ issuer: ISSUER, subject: 'next-owner' })).toBe('loading');
    undo();
    expect(team.team(OWNER)).toBeUndefined();
    expect(team.issuer()).toBeUndefined();
  });

  it('retires a cached incarnation on a same-role rejoin and cannot attest a different organization', async () => {
    const onChange = vi.fn();
    const team = createHostTeam({ onChange, onNotice: vi.fn(), audit: vi.fn() });
    const member = { issuer: ISSUER, subject: 'ann', org: 'team' };
    let orgIncarnation = 1;
    team.service.setSource({
      issuer: ISSUER,
      team: async () => ({
        org: member.org,
        members: [{ subject: member.subject, role: 'member', orgIncarnation }],
      }),
    });
    team.team(OWNER);
    await team.refresh();
    expect(team.teamIncarnation(member)).toBe(1);
    expect(team.teamIncarnation({ ...member, org: 'other' })).toBeUndefined();
    orgIncarnation++;
    await team.refresh();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(team.teamIncarnation(member)).toBe(2);
    team.service.changed();
    expect(team.teamIncarnation(member)).toBeUndefined();
  });

  it("reads a person's settings only from the sign-in server they signed in to, on this host", async () => {
    const team = createHostTeam({ onChange: vi.fn(), onNotice: vi.fn(), audit: vi.fn() });
    const ann = { issuer: ISSUER, subject: 'ann' };
    // No sign-in server here.
    expect(await team.memberSettings(ann, 'org')).toBeUndefined();
    const settings = vi.fn(async (subject: string, org: string) =>
      subject === 'ann' && org === 'org' ? { yaml: 'voice:\n  language: de\n' } : undefined,
    );
    team.service.setSource({ issuer: ISSUER, team: async () => undefined, settings });
    expect(await team.memberSettings(ann, 'org')).toEqual({ yaml: 'voice:\n  language: de\n' });
    // Not on that team any more.
    expect(await team.memberSettings(ann, 'other')).toBe('left');
    expect(await team.memberSettings({ issuer: ISSUER, subject: 'zed' }, 'org')).toBe('left');
    // Someone who signed in elsewhere is never asked about here.
    expect(await team.memberSettings({ issuer: 'https://elsewhere', subject: 'ann' }, 'org')).toBeUndefined();
    expect(settings).toHaveBeenCalledTimes(3);
  });

  it('refuses a stale team after a failed read and recovers on a successful read', async () => {
    let fail = false;
    const onNotice = vi.fn();
    const team = createHostTeam({ onChange: vi.fn(), onNotice, audit: vi.fn() });
    team.service.setSource({
      issuer: ISSUER,
      team: async () => {
        if (fail) throw new Error('database unavailable');
        return { org: 'org', members: [{ subject: 'owner', role: 'owner' }] };
      },
    });
    team.team(OWNER);
    await team.refresh();
    fail = true;
    await team.refresh();
    expect(team.team(OWNER)).toBe('loading');
    expect(onNotice).toHaveBeenCalledWith('The team could not be read: database unavailable');
    fail = false;
    await team.refresh();
    expect(team.team(OWNER)).toMatchObject({ size: 1 });
  });

  it('consumes pairing identity only from the current source and current owner team', async () => {
    const team = createHostTeam({ onChange: vi.fn(), onNotice: vi.fn(), audit: vi.fn() });
    const request = { requestId: 'pending', hostPublicKey: 'host-key' };
    const ann = { issuer: ISSUER, subject: 'ann', org: 'org' };
    let person: typeof ann | undefined = ann;
    let members = [
      { subject: 'owner', role: 'owner' },
      { subject: 'ann', role: 'member' },
    ];
    const pairingAccount = vi.fn(async (_proof: string, _request: typeof request) => person);
    expect(await team.pairingAccount('proof', request)).toBeUndefined();
    const undo = team.service.setSource({
      issuer: ISSUER,
      team: async () => ({ org: 'org', members }),
      pairingAccount,
    });
    team.team(OWNER);
    await team.refresh();
    expect(await team.pairingAccount('proof', request)).toEqual(ann);
    expect(pairingAccount).toHaveBeenLastCalledWith('proof', request);
    for (const invalid of [
      undefined,
      { ...ann, issuer: 'https://other' },
      { ...ann, org: 'other' },
      { ...ann, subject: 'stranger' },
    ]) {
      person = invalid;
      expect(await team.pairingAccount('proof', request)).toBeUndefined();
    }
    person = ann;
    members = [{ subject: 'owner', role: 'owner' }];
    expect(await team.pairingAccount('proof', request)).toBeUndefined();
    members = [
      { subject: 'owner', role: 'owner' },
      { subject: 'ann', role: 'member' },
    ];
    let finish!: (value: typeof ann) => void;
    pairingAccount.mockReturnValueOnce(
      new Promise<typeof ann>((resolve) => {
        finish = resolve;
      }),
    );
    const pending = team.pairingAccount('proof', request);
    undo();
    finish(ann);
    expect(await pending).toBeUndefined();
  });

  it('bounds queued audit bytes and records, then seals and drains all accepted writes', async () => {
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    const append = vi.fn(() => stalled);
    const audit = createAuditLog({ file: 'audit', append, now: () => new Date(0), onNotice: vi.fn() });
    const entry = { action: 'PUT', resource: '/a', outcome: 'allowed' } as const;
    expect(() => audit({ ...entry, resource: 'é'.repeat(2 * 1024 * 1024) })).toThrow('byte limit');
    for (let i = 0; i < 1024; i++) audit(entry);
    await Promise.resolve();
    expect(append).toHaveBeenCalledOnce();
    expect(() => audit(entry)).toThrow('queue full');
    const done = audit.sealAndFlush();
    expect(() => audit(entry)).toThrow('closing');
    release();
    await done;
    expect(append).toHaveBeenCalledTimes(1024);
  });

  it('appends audit lines in order and reports a failed write without losing the next one', async () => {
    const lines: string[] = [];
    let fail = true;
    const onNotice = vi.fn();
    const audit = createAuditLog({
      file: '/po/audit.jsonl',
      append: async (_file, line) => {
        if (fail) throw new Error('disk full');
        lines.push(line);
      },
      now: () => new Date('2026-11-15T00:00:00Z'),
      onNotice,
    });
    audit({ action: 'PUT', resource: '/a', outcome: 'denied' });
    await vi.waitFor(() => expect(onNotice).toHaveBeenCalled());
    fail = false;
    audit({ action: 'PUT', resource: '/b', outcome: 'allowed', device: 'phone' });
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(lines[0]).toBe(
      '{"at":"2026-11-15T00:00:00.000Z","action":"PUT","resource":"/b","outcome":"allowed","device":"phone"}\n',
    );
    expect(onNotice).toHaveBeenCalledWith('The audit log could not be written: disk full');
    await expect(audit.sealAndFlush()).rejects.toThrow('1 failed writes');
  });

  it('keeps a share on the session record and drops it when it returns to private', async () => {
    const record = { sessionId: 's', workspaceId: 'w', cwd: '/repo', name: 'S', createdAt: '2026-01-01' };
    let stored: OpenSessionRecord[] = [record];
    const shares = createSessionShares(
      {
        list: () => stored,
        add: (next) => {
          stored = [next];
          return true;
        },
      },
      () => stored,
    );
    expect(shares.get('s')).toBeUndefined();
    expect(await shares.set('missing', { visibility: 'team', interact: [] })).toBe(false);
    expect(await shares.set('s', { visibility: 'team', interact: ['ann'] })).toBe(true);
    expect(shares.get('s')).toEqual({ visibility: 'team', interact: ['ann'] });
    expect(await shares.set('s', { visibility: 'private', view: ['viewer'], interact: [] })).toBe(true);
    expect(shares.get('s')).toEqual({ visibility: 'private', view: ['viewer'], interact: [] });
    expect(await shares.set('s', { visibility: 'private', interact: [] })).toBe(true);
    expect(stored).toEqual([record]);
  });

  it('names a device by its person on a team host and nobody on a personal one', () => {
    const person = { issuer: 'https://team.example', subject: 'ann', org: 'org' };
    const team = {
      issuer: person.issuer,
      org: 'org',
      size: 2,
      role: (subject: string) => (subject === 'ann' ? 'member' : undefined),
    };
    expect(isOnTeam(team, person)).toBe(true);
    expect(isOnTeam(team, { ...person, subject: 'zed' })).toBe(false);
    expect(isOnTeam(team, { ...person, org: 'other' })).toBe(false);
    expect(isOnTeam('loading', person)).toBe(false);
    expect(isOnTeam(undefined, person)).toBe(false);

    const access = { access: 'member' as const, caller: { principal: person, org: 'org', device: { keyId: 'key' } } };
    expect(remoteCallerStamps('phone')).toEqual({
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'phone',
      'x-po-api-caller-step-up': 'not-required',
    });
    const seen = vi.fn(() => false);
    expect(deviceReaches(undefined, 'phone', seen)).toBe(true);
    expect(deviceReaches('refused', 'phone', seen)).toBe(false);
    expect(seen).not.toHaveBeenCalled();
    expect(deviceReaches(access, 'phone', seen)).toBe(false);
    expect(seen).toHaveBeenCalledWith({
      ...remoteCallerStamps('phone'),
      'x-po-api-caller-access': 'member',
      'x-po-api-caller-federation': JSON.stringify(access.caller),
    });
  });

  it('keeps sealed audit segments and writes the crossing record once in the new private file', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-audit-rotation-'));
    const auditFile = path.join(directory, 'audit.jsonl');
    const host = createTeamHost({
      auditFile,
      auditRotation: 'retain-all',
      onNotice: vi.fn(),
      remote: () => undefined,
      cockpit: () => undefined,
    });
    try {
      expect(host.pushRecipient('unknown-device')).toBeUndefined();
      fs.writeFileSync(auditFile, 'prior record\n', { mode: 0o600 });
      fs.truncateSync(auditFile, 64 * 1024 * 1024 - 1);
      const before = fs.statSync(auditFile);
      for (const resource of ['/first', '/second']) {
        host.service.audit({ action: 'POST', resource, outcome: 'allowed' });
      }
      await host.sealAndFlushAudit();
      const sealed = fs.readdirSync(directory).filter((name) => name !== 'audit.jsonl');
      expect(sealed).toHaveLength(1);
      const archived = fs.statSync(path.join(directory, sealed[0]));
      expect(archived.ino).toBe(before.ino);
      expect(archived.size).toBe(before.size);
      expect(fs.statSync(auditFile).mode & 0o777).toBe(0o600);
      const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n');
      expect(lines.map((line) => JSON.parse(line).resource)).toEqual(['/first', '/second']);
    } finally {
      host.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('wires the team, the audit file and the checks a host uses', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-team-host-'));
    const person = { issuer: 'https://team.example', subject: 'ann', org: 'org' };
    const access = { access: 'member' as const, caller: { principal: person, org: 'org', device: { keyId: 'key' } } };
    const cockpit = { reauthorize: vi.fn(), reaches: vi.fn(() => true) };
    let up = false;
    const host = createTeamHost({
      auditFile: path.join(directory, 'audit.jsonl'),
      onNotice: vi.fn(),
      remote: () =>
        up ? { team: () => host.team(OWNER), callerAccess: (id) => (id === 'phone' ? access : 'refused') } : undefined,
      cockpit: () => (up ? cockpit : undefined),
      refreshMs: 5,
    });
    try {
      // Before the remote runtime is up this is a personal host.
      expect(host.teamMode()).toBe(false);
      expect(host.teamMember(person)).toBe(false);
      expect(host.pushReaches('phone', 's')).toBe(true);
      up = true;
      host.service.setSource({
        issuer: person.issuer,
        team: async () => ({
          org: 'org',
          members: [
            { subject: 'owner', role: 'owner' },
            { subject: 'ann', role: 'member' },
          ],
        }),
      });
      expect(host.team(OWNER)).toBe('loading');
      // The timer reads the team without anyone asking.
      await vi.waitFor(() => expect(host.teamMember(person)).toBe(true));
      expect(cockpit.reauthorize).toHaveBeenCalled();
      expect(host.teamMode()).toBe(true);
      expect(host.pushReaches('phone', 's')).toBe(true);
      expect(cockpit.reaches).toHaveBeenCalledWith(remoteCallerStamps('phone', access), 's');
      expect(host.pushReaches('stranger', 's')).toBe(false);
      host.service.audit({ action: 'POST', resource: '/api/auth/organization/invite-member', outcome: 'allowed' });
      await vi.waitFor(() => expect(fs.existsSync(path.join(directory, 'audit.jsonl'))).toBe(true));
      const line = JSON.parse(fs.readFileSync(path.join(directory, 'audit.jsonl'), 'utf8')) as Record<string, unknown>;
      expect(line).toMatchObject({ action: 'POST', outcome: 'allowed' });
      expect(fs.statSync(path.join(directory, 'audit.jsonl')).mode & 0o777).toBe(0o600);
    } finally {
      host.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
