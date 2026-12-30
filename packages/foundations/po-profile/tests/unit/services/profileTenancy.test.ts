import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_FEDERATION_HEADER,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
} from '@agimon-ai/po-core/packageApi';
import { FileError } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MANAGEMENT_DEFAULT_PATH,
  MANAGEMENT_PATH,
  MANAGEMENT_PROFILE_PATH,
  MANAGEMENT_STATUS_PATH,
} from '../../../src/constants/profileManagement';
import { createTenantProfiles } from '../../../src/services/profileTenancy';
import type {
  OrgProfilePinAction,
  ProfileTenancy,
  ProfileTenantFolders,
  TenantProfileRef,
  TenantProfilesOptions,
} from '../../../src/services/profileTenancy/type';
import type { ManagementCatalog, ManagementProfileDetail } from '../../../src/types/profileManagement';

const testPath = createNodePlatform().path;

const ISSUER = 'https://po.example';
const PROFILES_PATH = '/profiles';
const FORBIDDEN = 403;
const CREATED = 201;
const SERVICE_UNAVAILABLE = 503;
const AUTHORITY_UNAVAILABLE_ERROR = 'Profile authority unavailable';
const roots: string[] = [];

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup(
  signal = new AbortController().signal,
  requestSignal?: AbortSignal,
  orgSessionExists?: TenantProfilesOptions['orgSessionExists'],
  orgProfileForSession?: TenantProfilesOptions['orgProfileForSession'],
  sessions?: TenantProfilesOptions['sessions'],
) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-profile-tenancy-')));
  roots.push(root);
  const admins = new Set(['ada']);
  const members = new Set(['ada', 'bo']);
  // Folders come from the verified person alone, as a hosted service derives them.
  const tenancy: ProfileTenancy = {
    async folders(person) {
      if (!person?.org) return undefined;
      return {
        member: path.join(root, 'people', person.org, person.subject),
        ...(members.has(person.subject)
          ? { org: { home: path.join(root, 'orgs', person.org), editable: admins.has(person.subject) } }
          : {}),
      };
    },
  };
  const files = createNodePlatform().env(root);
  const open = () =>
    createTenantProfiles(tenancy, {
      path: testPath,
      fs: files,
      signal,
      invocation: { runExit: Effect.runPromiseExit },
      orgSessionExists,
      orgProfileForSession,
      sessions,
    });
  let tenants = open();
  const reopen = () => (tenants = open());
  const call = (
    subject: string | undefined,
    method: string,
    pathname: string,
    query = '',
    body?: unknown,
    org = 'team',
  ) => {
    const headers = new Headers({ 'content-type': 'application/json' });
    if (subject) {
      headers.set(PO_API_CALLER_LOCALITY_HEADER, 'remote');
      headers.set(PO_API_CALLER_DEVICE_ID_HEADER, 'po-cloud-web');
      headers.set(PO_API_CALLER_STEP_UP_HEADER, 'not-required');
      headers.set(
        PO_API_CALLER_FEDERATION_HEADER,
        JSON.stringify({ principal: { issuer: ISSUER, subject }, org, device: { keyId: 'session' } }),
      );
    }
    return tenants.serve(
      new Request(`http://localhost${pathname}${query}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: requestSignal ?? null,
      }),
      pathname,
    );
  };
  const create = (subject: string, scope: string, alias: string, org?: string) =>
    call(subject, 'POST', PROFILES_PATH, `?scope=${scope}`, { alias, displayName: alias, preset: 'focused' }, org);
  const catalog = async (subject: string, query = '', org?: string) =>
    (await (await call(subject, 'GET', MANAGEMENT_PATH, query, undefined, org)).json()) as ManagementCatalog;
  const actor = (subject: string, org = 'team') => ({ issuer: ISSUER, subject, org });
  const pin = (subject: string, name: string, action?: OrgProfilePinAction, workspaceId = 'ws', sessionId = 's') =>
    tenants.pinOrg(actor(subject), workspaceId, sessionId, name, action);
  const launchCatalog = (subject: string, org?: string) => tenants.launchCatalog(actor(subject, org));
  const resolveLaunch = (subject: string, explicit?: TenantProfileRef | null) =>
    tenants.resolveLaunch(actor(subject), explicit);
  const readMember = (subject: string, id: string, org?: string) => tenants.readMember(actor(subject, org), id);
  return { call, create, catalog, tenancy, root, files, reopen, pin, launchCatalog, resolveLaunch, readMember };
}

describe('hosted profile tenancy', () => {
  it('reads durable status for the verified caller and scope without caching another caller', async () => {
    const sessions = vi.fn<NonNullable<TenantProfilesOptions['sessions']>>(async (actor, ref) => [
      {
        sessionId: `${actor.subject}-${ref.scope}`,
        workspaceId: 'ws',
        bot: true,
        nextCheckInAt: 1234,
      },
    ]);
    const { call, create, reopen } = setup(undefined, undefined, undefined, undefined, sessions);
    await create('ada', 'org', 'writer');
    await create('ada', 'member', 'writer');
    const query = '?scope=org&name=writer';
    for (const subject of ['ada', 'bo']) {
      const response = await call(subject, 'GET', MANAGEMENT_STATUS_PATH, query);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        sessions: [{ sessionId: `${subject}-org`, workspaceId: 'ws', bot: true, nextCheckInAt: 1234 }],
      });
      expect(sessions).toHaveBeenLastCalledWith(
        { issuer: ISSUER, subject, org: 'team' },
        { scope: 'org', id: 'writer' },
        expect.any(AbortSignal),
      );
    }
    reopen();
    expect(await (await call('ada', 'GET', MANAGEMENT_STATUS_PATH, '?scope=member&name=writer')).json()).toMatchObject({
      sessions: [{ sessionId: 'ada-member' }],
    });
    sessions.mockClear();
    expect((await call('bo', 'GET', MANAGEMENT_STATUS_PATH, '?scope=member&name=writer')).status).toBe(404);
    expect((await call('ada', 'GET', MANAGEMENT_STATUS_PATH, '?scope=org&name=missing')).status).toBe(404);
    expect((await call('ada', 'GET', MANAGEMENT_STATUS_PATH, '?scope=org&name=writer&name=writer')).status).toBe(400);
    expect(sessions).not.toHaveBeenCalled();
    sessions.mockRejectedValue(new Error('Directory unavailable'));
    expect((await call('ada', 'GET', MANAGEMENT_STATUS_PATH, query)).status).toBe(503);
  });

  it('rechecks membership after the durable status read', async () => {
    const sessions = vi
      .fn<NonNullable<TenantProfilesOptions['sessions']>>()
      .mockResolvedValue([{ sessionId: 's', bot: false }]);
    const { call, create, tenancy } = setup(undefined, undefined, undefined, undefined, sessions);
    await create('ada', 'org', 'writer');
    sessions.mockImplementationOnce(async () => {
      tenancy.folders = async () => undefined;
      return [{ sessionId: 's', bot: false }];
    });
    const response = await call('ada', 'GET', MANAGEMENT_STATUS_PATH, '?scope=org&name=writer');
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty('sessions');
  });

  it('inherits the exact published pin across workspaces without reading the latest persona', async () => {
    const name = 'writer';
    const unavailable = `Organization profile '${name}' is not available for this session.`;
    const admitted = vi.fn<NonNullable<TenantProfilesOptions['orgProfileForSession']>>().mockResolvedValue(name);
    const { call, create, pin, reopen } = setup(undefined, undefined, undefined, admitted);
    expect((await create('ada', 'org', name)).status).toBe(CREATED);
    const source = await pin('bo', name);
    const query = `?scope=org&name=${name}`;
    const detail = (await (await call('ada', 'GET', MANAGEMENT_PROFILE_PATH, query)).json()) as ManagementProfileDetail;
    expect(
      (
        await call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, {
          section: 'persona',
          revision: detail.revisions.persona,
          values: { text: 'Later persona' },
        })
      ).status,
    ).toBe(200);
    const action = { inheritFrom: { workspaceId: 'ws', sessionId: 's', version: source.version } };
    admitted.mockResolvedValueOnce(undefined);
    await expect(pin('bo', name, action, 'another', 'child')).rejects.toThrow(unavailable);
    await expect(pin('bo', name, 'read', 'another', 'child')).rejects.toThrow(unavailable);
    expect(await pin('bo', name, action, 'another', 'child')).toEqual(source);
    expect(await pin('ada', name, { refreshFrom: source.version })).toMatchObject({
      version: source.version + 1,
      personaPrompt: expect.stringContaining('Later persona'),
    });
    reopen();
    await expect(pin('bo', name, action, 'another', 'unplaced')).rejects.toThrow(unavailable);
    await expect(pin('bo', name, 'read', 'another', 'unplaced')).rejects.toThrow(unavailable);
    expect(await pin('bo', name, 'read', 'another', 'child')).toEqual(source);
    await expect(pin('bo', name, action, 'another', 'child')).rejects.toThrow(unavailable);
    expect(await pin('bo', name, 'read', 'another', 'child')).toEqual(source);
  });
  it('rechecks shared authority without falling back to private folders on revocation', async () => {
    const { create, pin, tenancy, root } = setup();
    expect((await create('ada', 'org', 'writer')).status).toBe(CREATED);
    const home = path.join(root, 'orgs', 'team');
    const folders = vi.spyOn(tenancy, 'folders');
    const shared = vi.fn<NonNullable<ProfileTenancy['orgHome']>>().mockResolvedValue(home);
    tenancy.orgHome = shared;
    await pin('bo', 'writer');
    shared.mockResolvedValueOnce(home).mockResolvedValueOnce(undefined);
    await expect(pin('bo', 'writer', 'read')).rejects.toThrow('not available');
    expect(folders).not.toHaveBeenCalled();
  });

  it('rechecks exact session admission and membership before returning a committed snapshot for next use', async () => {
    const name = 'writer';
    const admitted = vi.fn<NonNullable<TenantProfilesOptions['orgProfileForSession']>>().mockResolvedValue(name);
    const { create, pin, tenancy } = setup(undefined, undefined, undefined, admitted);
    expect((await create('ada', 'org', name)).status).toBe(CREATED);
    const saved = await pin('bo', name);
    expect(await pin('bo', name, 'read')).toEqual(saved);
    expect(admitted).toHaveBeenLastCalledWith('team', 'ws', 's');
    const unavailable = `Organization profile '${name}' is not available for this session.`;
    admitted.mockResolvedValueOnce(undefined);
    await expect(pin('bo', name, 'read')).rejects.toThrow(unavailable);
    admitted.mockResolvedValueOnce('other-profile');
    await expect(pin('bo', name, { refreshFrom: saved.version })).rejects.toThrow(unavailable);
    const lookup = vi
      .spyOn(tenancy, 'folders')
      .mockImplementationOnce(tenancy.folders)
      .mockResolvedValueOnce(undefined);
    await expect(pin('bo', name, 'read')).rejects.toThrow(unavailable);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(await pin('ada', name, 'read')).toEqual(saved);
  });

  it('refuses a committed snapshot if the session is deleted during the membership recheck', async () => {
    const name = 'writer';
    const admitted = vi.fn<NonNullable<TenantProfilesOptions['orgProfileForSession']>>().mockResolvedValue(name);
    const { create, pin, tenancy } = setup(undefined, undefined, undefined, admitted);
    expect((await create('ada', 'org', name)).status).toBe(CREATED);
    await pin('bo', name);
    const folders = tenancy.folders;
    vi.spyOn(tenancy, 'folders')
      .mockImplementationOnce(folders)
      .mockImplementationOnce((actor, signal) => {
        admitted.mockResolvedValue(undefined);
        return folders(actor, signal);
      });
    await expect(pin('bo', name, 'read')).rejects.toThrow(
      `Organization profile '${name}' is not available for this session.`,
    );
  });
  it('releases the write queue when exact session admission times out and ignores its late grant', async () => {
    const name = 'writer';
    const started = latch();
    const release = latch();
    const admitted = vi.fn(async () => {
      started.resolve();
      await release.promise;
      return name;
    });
    const { call, create, pin } = setup(undefined, undefined, undefined, admitted);
    expect((await create('ada', 'org', name)).status).toBe(CREATED);
    vi.useFakeTimers();
    const refusal = expect(pin('bo', name)).rejects.toThrow(
      `Organization profile '${name}' is not available for this session.`,
    );
    try {
      await started.promise;
      await vi.advanceTimersByTimeAsync(30_000);
      await refusal;
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
    expect((await call('ada', 'DELETE', MANAGEMENT_PROFILE_PATH, `?scope=org&name=${name}`)).status).toBe(204);
  });
  it('filters the launch catalog by verified org and member, keeping same-slug scopes separate', async () => {
    const { create, launchCatalog, root, tenancy } = setup();
    for (const [subject, scope, name, org] of [
      ['ada', 'org', 'writer', 'team'],
      ['ada', 'org', 'unpublished', 'team'],
      ['ada', 'org', 'other-team', 'other'],
      ['ada', 'member', 'ada-private', 'team'],
      ['bo', 'member', 'writer', 'team'],
    ]) {
      expect((await create(subject, scope, name, org)).status).toBe(CREATED);
    }
    const filename = `${createHash('sha256').update('unpublished').digest('hex')}.rev`;
    fs.writeFileSync(path.join(root, 'orgs', 'team', '.po', 'profile-revisions', filename), 'corrupt');
    const expected = [{ ref: { scope: 'org', id: 'writer' } }, { ref: { scope: 'member', id: 'writer' } }];
    const listed = await launchCatalog('bo');
    expect(listed).toMatchObject(expected);
    expect(listed.every((item) => Object.keys(item).every((key) => key === 'ref' || key === 'identity'))).toBe(true);
    expect(await launchCatalog('bo', 'other')).toMatchObject([{ ref: { scope: 'org', id: 'other-team' } }]);
    await expect(launchCatalog('stranger')).rejects.toThrow('Organization membership required.');
    vi.spyOn(tenancy, 'folders').mockImplementationOnce(tenancy.folders).mockResolvedValueOnce(undefined);
    await expect(launchCatalog('bo')).rejects.toThrow('Organization membership required.');
  });

  it('resolves explicit choice including None, member then org defaults, and never falls back for a missing winner', async () => {
    const { call, create, resolveLaunch, root } = setup();
    const org = { scope: 'org', id: 'writer' } as const;
    const member = { scope: 'member', id: 'writer' } as const;
    const other = { scope: 'org', id: 'reviewer' } as const;
    expect(await resolveLaunch('bo')).toBeNull();
    expect((await create('ada', 'org', org.id)).status).toBe(CREATED);
    expect((await create('ada', 'org', other.id)).status).toBe(CREATED);
    expect((await create('bo', 'member', member.id)).status).toBe(CREATED);
    const orgConfig = path.join(root, 'orgs', 'team', '.po', 'profiles.yaml');
    const memberConfig = path.join(root, 'people', 'team', 'bo', '.po', 'profiles.yaml');
    const setDefault = (file: string, choice: string) =>
      fs.writeFileSync(file, `profiles:\n  roots: [agents]\n  defaultProfile: ${choice}\n`);
    setDefault(orgConfig, org.id);
    expect(await resolveLaunch('bo')).toEqual(org);
    setDefault(memberConfig, member.id);
    expect(await resolveLaunch('bo')).toEqual(member);
    expect(await resolveLaunch('bo', org)).toEqual(org);
    expect(await resolveLaunch('bo', null)).toBeNull();
    setDefault(memberConfig, `org:${other.id}`);
    expect(await resolveLaunch('bo')).toEqual(other);
    const sameName = { scope: 'member', id: other.id } as const;
    expect((await create('bo', 'member', sameName.id)).status).toBe(CREATED);
    expect((await call('ada', 'DELETE', MANAGEMENT_PROFILE_PATH, `?scope=org&name=${other.id}`)).status).toBe(204);
    const deleted = `Profile '${other.id}' is not available for this session.`;
    await expect(resolveLaunch('bo')).rejects.toThrow(deleted);
    await expect(resolveLaunch('bo', other)).rejects.toThrow(deleted);
    expect(await resolveLaunch('bo', sameName)).toEqual(sameName);
    setDefault(memberConfig, 'absent');
    await expect(resolveLaunch('bo')).rejects.toThrow("Profile 'absent' is not available for this session.");
    expect(await resolveLaunch('bo', org)).toEqual(org);
    fs.writeFileSync(memberConfig, 'malformed: [');
    expect(await resolveLaunch('bo', null)).toBeNull();
    expect(await resolveLaunch('bo', org)).toEqual(org);
    await expect(resolveLaunch('bo')).rejects.toThrow('Profile catalog unavailable.');
  });

  it('saves only published org targets in the verified member default slot', async () => {
    const { call, create, catalog, resolveLaunch, root, tenancy } = setup();
    expect((await create('ada', 'org', 'writer')).status).toBe(CREATED);
    expect((await create('bo', 'member', 'writer')).status).toBe(CREATED);
    expect((await create('bo', 'member', 'local')).status).toBe(CREATED);
    expect((await create('ada', 'org', 'foreign', 'other')).status).toBe(CREATED);
    expect((await create('ada', 'org', 'draft')).status).toBe(CREATED);
    const digest = createHash('sha256').update('draft').digest('hex');
    fs.rmSync(path.join(root, 'orgs', 'team', '.po', 'profile-revisions', `${digest}.rev`));

    const initial = await catalog('bo', '?scope=member');
    expect(initial.defaultRevision).toEqual(expect.any(String));
    const save = (profile: string) =>
      call('bo', 'PUT', MANAGEMENT_DEFAULT_PATH, '?scope=member', { profile, revision: initial.defaultRevision });
    for (const profile of ['org:', 'org:../writer', 'org:org:writer', 'org:writer ']) {
      expect((await save(profile)).status).toBe(400);
    }
    for (const profile of ['org:local', 'org:foreign', 'org:draft']) {
      expect((await save(profile)).status).toBe(404);
    }
    const org = await catalog('ada', '?scope=org');
    expect(
      (
        await call('ada', 'PUT', MANAGEMENT_DEFAULT_PATH, '?scope=org', {
          profile: 'org:writer',
          revision: org.defaultRevision,
        })
      ).status,
    ).toBe(400);
    expect(await catalog('ada', '?scope=org')).toEqual(org);

    const original = tenancy.folders;
    let checks = 0;
    const revoked = vi.spyOn(tenancy, 'folders').mockImplementation(async (person, signal) => {
      const folders = await original(person, signal);
      return ++checks === 3 && folders ? { member: folders.member } : folders;
    });
    expect((await save('org:writer')).status).toBe(FORBIDDEN);
    expect(checks).toBe(3);
    revoked.mockRestore();
    expect(await catalog('bo', '?scope=member')).toEqual(initial);

    const saved = await save('org:writer');
    expect(saved.status).toBe(200);
    const { revision } = (await saved.json()) as { revision: string };
    expect(revision).not.toBe(initial.defaultRevision);
    const updated = await catalog('bo', '?scope=member');
    expect(updated).toMatchObject({
      defaultRevision: revision,
      default: { name: 'writer', scope: 'org', available: true, from: 'personal' },
    });
    expect(updated.profiles.every(({ isDefault }) => !isDefault)).toBe(true);
    expect(await resolveLaunch('bo')).toEqual({ scope: 'org', id: 'writer' });
    expect((await save('org:writer')).status).toBe(409);
    expect(
      (await call('bo', 'PUT', MANAGEMENT_DEFAULT_PATH, '?scope=member', { profile: null, revision })).status,
    ).toBe(200);
    expect((await catalog('bo', '?scope=member')).default).toBeNull();
  });

  it('keeps an org-qualified member default distinct through same-name display renames and deletion', async () => {
    const { call, create, catalog, resolveLaunch } = setup();
    const name = 'writer';
    const fallback = 'backup';
    expect((await create('ada', 'org', fallback)).status).toBe(CREATED);
    expect((await create('ada', 'org', name)).status).toBe(CREATED);
    expect((await create('bo', 'member', name)).status).toBe(CREATED);
    const orgRevision = (await catalog('ada', '?scope=org')).defaultRevision;
    const memberRevision = (await catalog('bo', '?scope=member')).defaultRevision;
    expect(
      (await call('ada', 'PUT', MANAGEMENT_DEFAULT_PATH, '?scope=org', { profile: fallback, revision: orgRevision }))
        .status,
    ).toBe(200);
    expect(
      (
        await call('bo', 'PUT', MANAGEMENT_DEFAULT_PATH, '?scope=member', {
          profile: `org:${name}`,
          revision: memberRevision,
        })
      ).status,
    ).toBe(200);
    const chosen = { name, scope: 'org', available: true };
    const savedDefault = (await catalog('bo', '?scope=member')).defaultRevision;
    const defaults = (value: ManagementCatalog) =>
      value.profiles.filter(({ isDefault }) => isDefault).map(({ name, scope }) => ({ name, scope }));
    const merged = await catalog('bo', '?scope=all');
    expect(merged.default).toMatchObject(chosen);
    expect(defaults(merged)).toEqual([{ name, scope: 'org' }]);
    expect(defaults(await catalog('ada', '?scope=org'))).toEqual([{ name: fallback, scope: 'org' }]);

    const rename = async (subject: string, scope: string, displayName: string) => {
      const query = `?scope=${scope}&name=${name}`;
      const detail = await call(subject, 'GET', MANAGEMENT_PROFILE_PATH, query);
      expect(detail.ok).toBe(true);
      const { revisions } = (await detail.json()) as ManagementProfileDetail;
      expect(
        (
          await call(subject, 'PUT', MANAGEMENT_PROFILE_PATH, query, {
            section: 'identity',
            revision: revisions.identity,
            values: { name: displayName },
          })
        ).status,
      ).toBe(200);
    };
    await rename('bo', 'member', 'Private Writer');
    await rename('ada', 'org', 'Shared Writer');
    const renamed = await catalog('bo', '?scope=all');
    expect(renamed.profiles.filter((profile) => profile.name === name)).toMatchObject([
      { scope: 'org', identity: { name: 'Shared Writer' }, isDefault: true },
      { scope: 'member', identity: { name: 'Private Writer' }, isDefault: false },
    ]);
    expect(renamed.default).toMatchObject(chosen);
    expect(await resolveLaunch('bo')).toEqual({ scope: 'org', id: name });

    expect((await call('bo', 'DELETE', MANAGEMENT_PROFILE_PATH, `?scope=member&name=${name}`)).status).toBe(204);
    expect((await catalog('bo', '?scope=member')).default).toMatchObject(chosen);
    expect((await create('bo', 'member', name)).status).toBe(CREATED);
    expect((await call('ada', 'DELETE', MANAGEMENT_PROFILE_PATH, `?scope=org&name=${fallback}`)).status).toBe(409);
    expect((await call('ada', 'DELETE', MANAGEMENT_PROFILE_PATH, `?scope=org&name=${name}`)).status).toBe(204);
    expect(await catalog('bo', '?scope=member')).toMatchObject({
      default: { ...chosen, available: false },
      defaultRevision: savedDefault,
    });
    const missing = await catalog('bo', '?scope=all');
    expect(missing.default).toMatchObject({ ...chosen, available: false });
    expect(defaults(missing)).toEqual([]);
    await expect(resolveLaunch('bo')).rejects.toThrow(`Profile '${name}' is not available for this session.`);
    expect(await resolveLaunch('bo', { scope: 'member', id: name })).toEqual({ scope: 'member', id: name });
  });

  it('refuses a membership grant lost between resolving the folder and committing a pin', async () => {
    const { call, create, tenancy, pin } = setup();
    expect((await create('ada', 'org', 'rhea')).status).toBe(CREATED);
    const original = tenancy.folders;
    const lookup = vi.spyOn(tenancy, 'folders').mockImplementationOnce(original).mockResolvedValueOnce(undefined);
    await expect(pin('bo', 'rhea')).rejects.toThrow("Organization profile 'rhea' is not available for this session.");
    expect(lookup).toHaveBeenCalledTimes(2);
    expect((await call('ada', 'DELETE', MANAGEMENT_PROFILE_PATH, '?scope=org&name=rhea')).status).toBe(204);
  });

  it.each([false, true])(
    'serializes deletion with admission and rechecks a queued edit role (downgraded: %s)',
    async (downgraded) => {
      const { call, create, tenancy, pin } = setup();
      const alias = 'rhea';
      expect((await create('ada', 'org', alias)).status).toBe(CREATED);
      const pinWaiting = latch();
      const releasePin = latch();
      const deleteChecked = latch();
      const original = tenancy.folders;
      let pinChecks = 0;
      let deleteChecks = 0;
      let editable = true;
      tenancy.folders = async (actor, signal) => {
        const folders = await original(actor, signal);
        if (actor?.subject === 'bo' && ++pinChecks === 2) {
          pinWaiting.resolve();
          await releasePin.promise;
        }
        if (actor?.subject === 'ada') {
          if (++deleteChecks === 1) deleteChecked.resolve();
          else if (folders?.org) return { ...folders, org: { ...folders.org, editable } };
        }
        return folders;
      };
      const admission = pin('bo', alias);
      await pinWaiting.promise;
      const deletion = call('ada', 'DELETE', MANAGEMENT_PROFILE_PATH, `?scope=org&name=${alias}`);
      await deleteChecked.promise;
      editable = !downgraded;
      releasePin.resolve();
      expect(await admission).toMatchObject({ ref: { scope: 'org', id: alias }, version: 1 });
      const result = await deletion;
      expect(result.status).toBe(downgraded ? FORBIDDEN : 409);
      expect(await result.json()).toEqual({
        error: downgraded ? 'Owner or admin role required' : 'Profile is pinned by a session.',
      });
      expect(deleteChecks).toBe(2);
    },
  );

  it.each(['unavailable', 'downgraded'])('preserves the org profile when its deletion check is %s', async (mode) => {
    const started = latch();
    const release = latch();
    const exists = vi.fn(async () => {
      started.resolve();
      await release.promise;
      if (mode === 'unavailable') throw new Error('Directory offline');
      return false;
    });
    const { call, create, tenancy, pin } = setup(undefined, undefined, exists);
    const alias = 'rhea';
    const query = `?scope=org&name=${alias}`;
    expect((await create('ada', 'org', alias)).status).toBe(CREATED);
    const original = await pin('bo', alias);
    const deletion = call('ada', 'DELETE', MANAGEMENT_PROFILE_PATH, query);
    try {
      await started.promise;
      if (mode === 'downgraded') {
        const folders = await tenancy.folders(
          { issuer: ISSUER, subject: 'ada', org: 'team' },
          new AbortController().signal,
        );
        if (!folders?.org) throw new Error('Missing org fixture');
        vi.spyOn(tenancy, 'folders').mockResolvedValue({ ...folders, org: { ...folders.org, editable: false } });
      }
    } finally {
      release.resolve();
    }
    expect((await deletion).status).toBe(mode === 'unavailable' ? SERVICE_UNAVAILABLE : FORBIDDEN);
    expect(exists).toHaveBeenCalledExactlyOnceWith('team', 'ws', 's');
    expect((await call('ada', 'GET', MANAGEMENT_PROFILE_PATH, query)).status).toBe(200);
    if (mode === 'unavailable') expect(await pin('bo', alias)).toEqual(original);
  });
  it.each(['role downgrade', 'host abort'])('refuses a slow create after %s', async (reason) => {
    const host = new AbortController();
    const { create, root, tenancy } = setup(host.signal);
    const originalFolders = tenancy.folders;
    const lookup = vi.spyOn(tenancy, 'folders');
    const started = latch();
    const release = latch();
    const json = Request.prototype.json;
    const readBody = vi.spyOn(Request.prototype, 'json').mockImplementation(async function (this: Request) {
      started.resolve();
      await release.promise;
      return json.call(this);
    });
    const pending = create('ada', 'org', 'late');
    try {
      await started.promise;
      lookup.mockImplementation(async (actor, signal) => {
        const folders = await originalFolders(actor, signal);
        return folders?.org ? { ...folders, org: { ...folders.org, editable: false } } : folders;
      });
      if (reason === 'host abort') host.abort();
    } finally {
      release.resolve();
      readBody.mockRestore();
    }
    if (host.signal.aborted) await expect(pending).rejects.toBe(host.signal.reason);
    else expect((await pending).status).toBe(FORBIDDEN);
    expect(fs.readdirSync(root)).toEqual([]);
  });
  it('refuses a caller the host did not stamp, and keeps no profile memory', async () => {
    const { call } = setup();
    expect((await call(undefined, 'GET', MANAGEMENT_PATH)).status).toBe(FORBIDDEN);
    expect((await call('bo', 'GET', '/management/memory', '?scope=member&name=x')).status).toBe(404);
    expect((await call('bo', 'GET', MANAGEMENT_PATH, '?scope=everyone')).status).toBe(400);
  });

  it('treats a client that names no scope as the org, so private profiles stay off for it', async () => {
    const { call, create, catalog } = setup();
    const profile = { alias: 'rhea', displayName: 'Rhea', preset: 'focused' };
    expect((await call('bo', 'POST', PROFILES_PATH, '', profile)).status).toBe(FORBIDDEN);
    expect((await call('ada', 'POST', PROFILES_PATH, '', profile)).status).toBe(CREATED);
    expect((await create('bo', 'member', 'mine')).status).toBe(CREATED);
    expect((await catalog('bo')).profiles.map(({ name, scope }) => `${scope}:${name}`)).toEqual(['org:rhea']);
  });

  it('lets owners and admins write org profiles and every member read them', async () => {
    const { create, catalog } = setup();
    expect((await create('bo', 'org', 'rhea')).status).toBe(FORBIDDEN);
    expect((await create('ada', 'org', 'rhea')).status).toBe(CREATED);
    const seen = await catalog('bo', '?scope=org');
    expect(seen.profiles).toEqual([
      expect.objectContaining({ name: 'rhea', scope: 'org', editableSections: [], readOnlyReason: 'role' }),
    ]);
    expect((await catalog('ada', '?scope=org')).profiles[0]).toMatchObject({ name: 'rhea', scope: 'org' });
    expect((await catalog('ada', '?scope=org')).profiles[0]?.editableSections.length).toBeGreaterThan(0);
  });

  it('commits one durable org revision per save, binding the exact persona and identity without storing either', async () => {
    const { call, create, root, reopen } = setup();
    const alias = 'rhea';
    const query = `?scope=org&name=${alias}`;
    const revisionDir = path.join(root, 'orgs', 'team', '.po', 'profile-revisions');
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const filename = path.join(revisionDir, `${hash(alias)}.rev`);
    const record = () => fs.readFileSync(filename, 'utf8');
    const read = async () => {
      const response = await call('ada', 'GET', MANAGEMENT_PROFILE_PATH, query);
      expect(response.status).toBe(200);
      return (await response.json()) as ManagementProfileDetail;
    };
    expect((await create('bo', 'member', alias)).status).toBe(CREATED);
    expect(fs.existsSync(revisionDir)).toBe(false);
    expect((await create('ada', 'org', alias)).status).toBe(CREATED);
    expect(record()).toMatch(/^1 [a-f0-9]{64}$/u);
    const first = await read();
    const edits = [
      { section: 'persona', revision: first.revisions.persona, values: { text: 'Write careful reports.' } },
      { section: 'identity', revision: first.revisions.identity, values: { name: 'Rhea Edited' } },
    ];
    const save = (body: unknown) => call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, body);
    expect((await save({ edits })).status).toBe(200);
    const personaPrompt =
      '[PERSONA] You are operating as the person described below (source: rhea).\n\nWrite careful reports.';
    const digest = (name: string) =>
      hash(JSON.stringify({ schemaVersion: 1, personaPrompt, identity: { name, role: 'coordinator' } }));
    const edited = digest('Rhea Edited');
    expect(record()).toBe(`2 ${edited}`);
    expect((await save({ edits })).status).toBe(409);
    expect(record()).toBe(`2 ${edited}`);

    reopen();
    const second = await read();
    const identity = { section: 'identity', revision: second.revisions.identity, values: { name: 'Rhea Again' } };
    expect((await save(identity)).status).toBe(200);
    const renamed = digest('Rhea Again');
    expect(record()).toBe(`3 ${renamed}`);
    const third = await read();
    expect((await save({ ...identity, revision: third.revisions.identity })).status).toBe(200);
    expect(record()).toBe(`4 ${renamed}`);
    const concurrent = await Promise.all([create('ada', 'org', alias), create('ada', 'org', alias)]);
    expect(concurrent.map(({ status }) => status)).toEqual([200, 200]);
    expect(record()).toMatch(/^6 [a-f0-9]{64}$/u);
    expect((await call('ada', 'DELETE', MANAGEMENT_PROFILE_PATH, query)).status).toBe(204);
    expect((await create('ada', 'org', alias)).status).toBe(CREATED);
    expect(record()).toMatch(/^7 [a-f0-9]{64}$/u);

    fs.writeFileSync(filename, 'invalid revision');
    const failed = await create('ada', 'org', alias);
    expect(failed.status).toBe(SERVICE_UNAVAILABLE);
    expect(await failed.json()).toEqual({ error: 'Profile revision could not be saved. Reload before saving again.' });
    expect(record()).toBe('invalid revision');
  });

  it('recovers an exact org revision after the profile files save but ledger publication fails', async () => {
    const { call, create, catalog, root, files, reopen, pin, launchCatalog, resolveLaunch } = setup();
    const name = 'writer';
    const ref = { scope: 'org', id: name } as const;
    const query = `?scope=org&name=${name}`;
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const target = path.join(root, 'orgs', 'team', '.po', 'profile-revisions', `${hash(name)}.rev`);
    const committed = () => fs.readFileSync(target, 'utf8');
    const detail = async () => {
      const response = await call('ada', 'GET', MANAGEMENT_PROFILE_PATH, query);
      expect(response.status).toBe(200);
      return (await response.json()) as ManagementProfileDetail;
    };
    expect((await create('ada', 'org', name)).status).toBe(CREATED);
    expect((await create('ada', 'org', 'backup')).status).toBe(CREATED);
    expect((await create('bo', 'member', name)).status).toBe(CREATED);
    expect(
      (
        await call('ada', 'PUT', MANAGEMENT_DEFAULT_PATH, '?scope=org', {
          profile: 'backup',
          revision: (await catalog('ada', '?scope=org')).defaultRevision,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call('bo', 'PUT', MANAGEMENT_DEFAULT_PATH, '?scope=member', {
          profile: `org:${name}`,
          revision: (await catalog('bo', '?scope=member')).defaultRevision,
        })
      ).status,
    ).toBe(200);
    const original = await pin('bo', name);
    const ledger = committed();
    const { revisions } = await detail();
    const text = 'Use this exact recovered persona.';
    const displayName = 'Recovered writer';
    const edits = [
      { section: 'persona' as const, revision: revisions.persona, values: { text } },
      { section: 'identity' as const, revision: revisions.identity, values: { name: displayName } },
    ];
    const rename = files.renameFile.bind(files);
    const publish = vi.spyOn(files, 'renameFile').mockImplementation(async (from, to, context) =>
      to === target
        ? {
            ok: false,
            error: new FileError({
              code: 'permission_denied',
              message: 'Fixture ledger publication failed',
              path: to,
            }),
          }
        : rename(from, to, context),
    );
    const failed = await call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, { edits });
    expect(failed.status).toBe(SERVICE_UNAVAILABLE);
    expect(publish.mock.calls.filter(([, to]) => to === target)).toHaveLength(1);
    publish.mockRestore();
    expect(committed()).toBe(ledger);
    reopen();
    const unavailable = `Profile '${name}' is not available for this session.`;
    expect((await catalog('bo', '?scope=member')).default).toMatchObject({ scope: 'org', name, available: false });
    expect((await launchCatalog('bo')).map((item) => item.ref)).toEqual([
      { scope: 'org', id: 'backup' },
      { scope: 'member', id: name },
    ]);
    await expect(resolveLaunch('bo')).rejects.toThrow(unavailable);
    await expect(resolveLaunch('bo', ref)).rejects.toThrow(unavailable);
    const pinUnavailable = `Organization profile '${name}' is not available for this session.`;
    await expect(pin('bo', name, undefined, 'ws', 'fresh')).rejects.toThrow(pinUnavailable);
    await expect(pin('bo', name, { refreshFrom: original.version })).rejects.toThrow(pinUnavailable);
    expect(await pin('bo', name, 'read')).toEqual(original);

    const { retry } = (await failed.json()) as { retry: { revisions: Record<string, string> } };
    const saved = await detail();
    expect(saved.identity?.name).toBe(displayName);
    expect(retry).toEqual({ revisions: { persona: saved.revisions.persona, identity: saved.revisions.identity } });
    expect(retry.revisions.persona).toBe(hash(text));
    expect((await call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, { edits })).status).toBe(409);
    const retryEdits = edits.map((edit) => ({ ...edit, revision: retry.revisions[edit.section] }));
    expect((await call('bo', 'PUT', MANAGEMENT_PROFILE_PATH, query, { edits: retryEdits })).status).toBe(FORBIDDEN);
    expect(committed()).toBe(ledger);
    expect((await call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, { edits: retryEdits })).status).toBe(200);

    reopen();
    expect(await resolveLaunch('bo')).toEqual(ref);
    expect(await resolveLaunch('bo', ref)).toEqual(ref);
    const fresh = await pin('bo', name, undefined, 'ws', 'fresh');
    const personaPrompt = `[PERSONA] You are operating as the person described below (source: ${name}).\n\n${text}`;
    expect(fresh).toEqual({
      ref,
      version: original.version + 1,
      personaPrompt,
      identity: { name: displayName, role: 'coordinator' },
    });
    const digest = hash(JSON.stringify({ schemaVersion: 1, personaPrompt, identity: fresh.identity }));
    expect(committed()).toBe(`${fresh.version} ${digest}`);
    expect(await pin('bo', name, 'read')).toEqual(original);
    expect(await pin('bo', name, { refreshFrom: original.version })).toEqual(fresh);

    expect(
      (
        await call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, {
          section: 'persona',
          revision: retry.revisions.persona,
          values: { text: 'A later editor changed this.' },
        })
      ).status,
    ).toBe(200);
    const later = committed();
    expect((await call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, { edits: retryEdits })).status).toBe(409);
    expect(committed()).toBe(later);
  });

  it('refuses fresh selection and refresh with a corrupt org ledger and preserves it on save', async () => {
    const { call, create, catalog, root, reopen, pin, launchCatalog, resolveLaunch } = setup();
    const id = 'writer';
    const ref = { scope: 'org', id } as const;
    const query = `?scope=org&name=${id}`;
    const key = createHash('sha256').update(id).digest('hex');
    const ledger = path.join(root, 'orgs', 'team', '.po', 'profile-revisions', `${key}.rev`);
    expect((await create('ada', 'org', id)).status).toBe(CREATED);
    expect((await create('ada', 'org', 'backup')).status).toBe(CREATED);
    expect((await create('bo', 'member', id)).status).toBe(CREATED);
    expect(
      (
        await call('ada', 'PUT', MANAGEMENT_DEFAULT_PATH, '?scope=org', {
          profile: 'backup',
          revision: (await catalog('ada', '?scope=org')).defaultRevision,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call('bo', 'PUT', MANAGEMENT_DEFAULT_PATH, '?scope=member', {
          profile: `org:${id}`,
          revision: (await catalog('bo', '?scope=member')).defaultRevision,
        })
      ).status,
    ).toBe(200);
    const original = await pin('bo', id);
    expect(await resolveLaunch('bo')).toEqual(ref);

    // Keep the originally correct fingerprint. Only the on-disk ledger format is invalid.
    const corrupt = `${fs.readFileSync(ledger, 'utf8')}\n`;
    fs.writeFileSync(ledger, corrupt);
    const unavailable = `Profile '${id}' is not available for this session.`;
    const unpinnable = `Organization profile '${id}' is not available for this session.`;
    const expectRefused = async () => {
      expect((await catalog('bo', '?scope=member')).default).toMatchObject({
        name: id,
        scope: 'org',
        available: false,
      });
      expect((await launchCatalog('bo')).map((item) => item.ref)).toEqual([
        { scope: 'org', id: 'backup' },
        { scope: 'member', id },
      ]);
      await expect(resolveLaunch('bo')).rejects.toThrow(unavailable);
      await expect(resolveLaunch('bo', ref)).rejects.toThrow(unavailable);
      await expect(pin('bo', id, undefined, 'ws', 'fresh')).rejects.toThrow(unpinnable);
      await expect(pin('bo', id, { refreshFrom: original.version })).rejects.toThrow(unpinnable);
      expect(await pin('bo', id, 'read')).toEqual(original);
      expect(fs.readFileSync(ledger, 'utf8')).toBe(corrupt);
    };
    reopen();
    await expectRefused();

    const detail = await call('ada', 'GET', MANAGEMENT_PROFILE_PATH, query);
    expect(detail.status).toBe(200);
    const { revisions } = (await detail.json()) as ManagementProfileDetail;
    const text = 'An ordinary save must not reset a corrupt ledger.';
    const refusal = await call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, {
      section: 'persona',
      revision: revisions.persona,
      values: { text },
    });
    expect(refusal.status).toBe(SERVICE_UNAVAILABLE);
    expect(await refusal.json()).toEqual({
      error: 'Profile revision could not be saved. Reload before saving again.',
      retry: { revision: createHash('sha256').update(text).digest('hex') },
    });
    expect(fs.readFileSync(path.join(root, 'orgs', 'team', '.po', 'agents', id, 'SOUL.md'), 'utf8')).toBe(text);
    reopen();
    await expectRefused();
  });
  it('publishes a version-one baseline for a legacy org profile only on an authorized save', async () => {
    const { call, create, root, reopen, pin, launchCatalog, resolveLaunch } = setup();
    const id = 'legacy-writer';
    const ref = { scope: 'org', id } as const;
    const query = `?scope=org&name=${id}`;
    const hash = (value: string) => createHash('sha256').update(value).digest('hex');
    const home = path.join(root, 'orgs', 'team', '.po');
    const folder = path.join(home, 'agents', id);
    const ledger = path.join(home, 'profile-revisions', `${hash(id)}.rev`);
    const text = 'Keep the legacy persona intact.';
    const identityFile = '---\nname: Legacy Writer\n---\n';
    // Seed a pre-ledger profile as files, not a new profile with its ledger removed.
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(home, 'profiles.yaml'), `profiles:\n  roots: [agents]\n  defaultProfile: ${id}\n`);
    fs.writeFileSync(path.join(folder, 'SOUL.md'), text);
    fs.writeFileSync(path.join(folder, 'profile.md'), identityFile);
    expect((await create('bo', 'member', id)).status).toBe(CREATED);

    const detail = await call('ada', 'GET', MANAGEMENT_PROFILE_PATH, query);
    expect(detail.status).toBe(200);
    const { revisions } = (await detail.json()) as ManagementProfileDetail;
    expect(revisions.persona).toBe(hash(text));
    expect((await launchCatalog('bo')).map((item) => item.ref)).toEqual([{ scope: 'member', id }]);
    await expect(resolveLaunch('bo')).rejects.toThrow(`Profile '${id}' is not available for this session.`);
    await expect(resolveLaunch('bo', ref)).rejects.toThrow(`Profile '${id}' is not available for this session.`);
    await expect(pin('bo', id)).rejects.toThrow(`Organization profile '${id}' is not available for this session.`);
    const edit = { section: 'persona', revision: revisions.persona, values: { text } };
    expect((await call('bo', 'PUT', MANAGEMENT_PROFILE_PATH, query, edit)).status).toBe(FORBIDDEN);
    expect((await call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, { ...edit, revision: 'absent' })).status).toBe(
      409,
    );
    expect(fs.existsSync(ledger)).toBe(false);

    expect((await call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, edit)).status).toBe(200);
    expect(fs.readFileSync(path.join(folder, 'SOUL.md'), 'utf8')).toBe(text);
    expect(fs.readFileSync(path.join(folder, 'profile.md'), 'utf8')).toBe(identityFile);
    reopen();
    expect(await resolveLaunch('bo')).toEqual(ref);
    expect(await launchCatalog('bo')).toContainEqual({ ref, identity: { name: 'Legacy Writer' } });
    const personaPrompt = `[PERSONA] You are operating as the person described below (source: ${id}).\n\n${text}`;
    const identity = { name: 'Legacy Writer' };
    expect(await pin('bo', id)).toEqual({ ref, version: 1, personaPrompt, identity });
    expect(fs.readFileSync(ledger, 'utf8')).toBe(
      `1 ${hash(JSON.stringify({ schemaVersion: 1, personaPrompt, identity }))}`,
    );
  });

  it('keeps private profiles to their owner and apart per org, with duplicate names across scopes', async () => {
    const { create, catalog } = setup();
    expect((await create('ada', 'org', 'rhea')).status).toBe(CREATED);
    expect((await create('bo', 'member', 'rhea')).status).toBe(CREATED);
    const bo = await catalog('bo', '?scope=all');
    expect(bo.profiles.map(({ name, scope }) => `${scope}:${name}`).sort()).toEqual(['member:rhea', 'org:rhea']);
    expect((await catalog('ada', '?scope=all')).profiles.map(({ scope }) => scope)).toEqual(['org']);
    // The same person in another org has none of these.
    expect((await catalog('bo', '?scope=all', 'other')).profiles).toEqual([]);
  });

  it("reads a private persona from the verified actor's own folder only, never an org or another member's", async () => {
    const { create, readMember } = setup();
    expect((await create('bo', 'member', 'rhea')).status).toBe(CREATED);
    expect((await create('ada', 'org', 'quill')).status).toBe(CREATED);
    const persona = await readMember('bo', 'rhea');
    expect(persona.ref).toEqual({ scope: 'member', id: 'rhea' });
    expect(persona.personaPrompt).toBeTruthy();
    const unavailable = (id: string) => `Profile '${id}' is not available for this session.`;
    // An admin reaches no one else's private profile, and an org profile is never read as a private one.
    await expect(readMember('ada', 'rhea')).rejects.toThrow(unavailable('rhea'));
    await expect(readMember('ada', 'quill')).rejects.toThrow(unavailable('quill'));
    // Someone outside the org, the same person in another org, and a malformed id all get the same refusal.
    await expect(readMember('cy', 'rhea')).rejects.toThrow(unavailable('rhea'));
    await expect(readMember('bo', 'rhea', 'other')).rejects.toThrow(unavailable('rhea'));
    await expect(readMember('bo', '../rhea')).rejects.toThrow(unavailable('../rhea'));
  });

  it('bounds a stalled membership lookup and drops a late grant without writing a profile', async () => {
    vi.useFakeTimers();
    const { call, tenancy, root } = setup();
    let finish!: (folders: ProfileTenantFolders | undefined) => void;
    const lookup = vi.fn<ProfileTenancy['folders']>(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    tenancy.folders = lookup;
    let response: Response | undefined;
    const pending = call('ada', 'POST', PROFILES_PATH, '?scope=member', {
      alias: 'late',
      displayName: 'Late',
      preset: 'focused',
    }).then((value) => {
      response = value;
    });
    try {
      await vi.advanceTimersByTimeAsync(29_999);
      expect(response).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(response?.status).toBe(SERVICE_UNAVAILABLE);
      expect(await response!.json()).toEqual({ error: AUTHORITY_UNAVAILABLE_ERROR });
      expect(lookup.mock.calls[0]?.[1].aborted).toBe(true);
      finish({ member: path.join(root, 'late') });
      await pending;
      await vi.advanceTimersByTimeAsync(0);
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      finish(undefined);
      await pending;
    }
  });

  it('distinguishes unavailable authority from a denied caller without exposing lookup errors', async () => {
    const { call, tenancy } = setup();
    tenancy.folders = async () => {
      throw new Error('private identity diagnostic');
    };
    const failed = await call('ada', 'GET', MANAGEMENT_PATH);
    expect(failed.status).toBe(SERVICE_UNAVAILABLE);
    expect(await failed.json()).toEqual({ error: AUTHORITY_UNAVAILABLE_ERROR });
    tenancy.folders = async () => undefined;
    expect((await call('ada', 'GET', MANAGEMENT_PATH)).status).toBe(FORBIDDEN);
  });

  it.each(['request', 'host'] as const)(
    'stops waiting when the %s aborts even if the provider ignores it',
    async (owner) => {
      const controller = new AbortController();
      const { call, tenancy, root } = setup(
        owner === 'host' ? controller.signal : undefined,
        owner === 'request' ? controller.signal : undefined,
      );
      const lookup = vi.fn<ProfileTenancy['folders']>(() => new Promise(() => {}));
      tenancy.folders = lookup;
      const reason = new Error('caller stopped');
      const stopped = expect(call('ada', 'GET', MANAGEMENT_PATH)).rejects.toBe(reason);
      controller.abort(reason);
      await stopped;
      expect(lookup).toHaveBeenCalledOnce();
      await expect(call('ada', 'GET', MANAGEMENT_PATH)).rejects.toBe(reason);
      expect(lookup).toHaveBeenCalledOnce();
      expect(fs.readdirSync(root)).toEqual([]);
    },
  );
});

it('preserves a legacy pin across reopen and advances only on explicit refresh after an objective edit', async () => {
  const name = 'writer';
  const { call, create, pin, reopen } = setup(undefined, undefined, undefined, async () => name);
  expect((await create('ada', 'org', name)).status).toBe(CREATED);
  const legacy = await pin('bo', name);
  expect(legacy).not.toHaveProperty('objectives');
  const query = '?scope=org&name=writer';
  const detail = (await (await call('ada', 'GET', MANAGEMENT_PROFILE_PATH, query)).json()) as ManagementProfileDetail;
  const objectives = [
    {
      id: 'review',
      measure: 'Reviews',
      target: 1,
      unit: 'reports',
      doneCondition: 'Read all changes',
      requiredEvidence: 'Report reference',
      window: { period: 'weekly', timeZone: 'UTC' },
    },
  ];
  const body = { section: 'settings', revision: detail.revisions.settings, values: { objectives } };
  expect((await call('bo', 'PUT', MANAGEMENT_PROFILE_PATH, query, body)).status).toBe(FORBIDDEN);
  expect((await call('ada', 'PUT', MANAGEMENT_PROFILE_PATH, query, body)).status).toBe(200);
  reopen();
  expect(await pin('bo', name, 'read')).toEqual(legacy);
  const updated = await pin('ada', name, { refreshFrom: legacy.version });
  expect(updated).toMatchObject({ version: legacy.version + 1, objectives });
  reopen();
  expect(await pin('bo', name, 'read')).toEqual(updated);
});
