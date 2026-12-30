// @scaffold-generated
import { Check } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import { apiContracts } from '../../../src/schemas/apiContracts';
import { newSessionRequest } from '../../../src/services/newSessionRequest';

describe('newSessionRequest', () => {
  it('accepts both worktree modes, trimming text and dropping blank optionals', () => {
    expect(newSessionRequest({ mode: 'existing-branch', branch: ' feature/x ', name: '  ' })).toEqual({
      mode: 'existing-branch',
      branch: 'feature/x',
    });
    expect(
      newSessionRequest({ mode: 'existing-branch', branch: 'remote-only', remote: 'origin', name: 'Fix' }),
    ).toEqual({
      mode: 'existing-branch',
      branch: 'remote-only',
      remote: 'origin',
      name: 'Fix',
    });
    expect(newSessionRequest({ mode: 'new-branch', branch: 'wt/new', baseRef: 'origin/main' })).toEqual({
      mode: 'new-branch',
      branch: 'wt/new',
      baseRef: 'origin/main',
    });
  });

  it('carries a launch profile choice: named, explicit none, or nothing', () => {
    expect(newSessionRequest({ mode: 'new-branch', branch: 'wt/new', selection: { profile: ' work ' } })).toEqual({
      mode: 'new-branch',
      branch: 'wt/new',
      selection: { profile: 'work' },
    });
    expect(newSessionRequest({ mode: 'existing-branch', branch: 'feature/x', selection: { profile: null } })).toEqual({
      mode: 'existing-branch',
      branch: 'feature/x',
      selection: { profile: null },
    });
    for (const selection of [undefined, {}])
      expect(newSessionRequest({ mode: 'new-branch', branch: 'wt/new', selection })).toEqual({
        mode: 'new-branch',
        branch: 'wt/new',
      });
  });

  it('keeps launch and sparse profiles distinct in the request contract', () => {
    expect(
      newSessionRequest({ mode: 'new-branch', branch: 'wt/new', sparseProfile: 'dev', selection: { profile: 'work' } }),
    ).toEqual({
      mode: 'new-branch',
      branch: 'wt/new',
      sparseProfile: 'dev',
      selection: { profile: 'work' },
    });
    expect(
      newSessionRequest({
        mode: 'existing-branch',
        branch: 'main',
        sparseProfile: 'full',
        selection: { profile: null },
      }),
    ).toEqual({
      mode: 'existing-branch',
      branch: 'main',
      sparseProfile: 'full',
      selection: { profile: null },
    });
    for (const sparseProfile of [null, '', ' ', ' dev ', '../dev', '/dev', '-dev', 5, []])
      expect(newSessionRequest({ mode: 'new-branch', branch: 'ok', sparseProfile })).toHaveProperty('error');
  });

  it('declares separate sparse and launch choices in HTTP contracts', () => {
    const session = apiContracts.http.find((route) => route.id === 'git.sessions.create');
    const worktree = apiContracts.http.find((route) => route.id === 'git.create');
    expect(session?.body).toBeDefined();
    expect(worktree?.body).toBeDefined();
    if (!session?.body || !worktree?.body) throw new Error('Missing Git creation contracts');
    const body = { branch: 'feature', sparseProfile: 'dev', selection: { profile: 'launch' } };
    expect(Check(session.body.schema, { ...body, mode: 'new-branch' })).toBe(true);
    expect(Check(session.body.schema, { ...body, mode: 'existing-branch', selection: { profile: null } })).toBe(true);
    expect(Check(worktree.body.schema, body)).toBe(true);
    for (const sparseProfile of ['', '../dev', null, 5]) {
      expect(Check(session.body.schema, { ...body, mode: 'new-branch', sparseProfile })).toBe(false);
      expect(Check(worktree.body.schema, { ...body, sparseProfile })).toBe(false);
    }
    expect(newSessionRequest({ mode: 'new-branch', branch: 'ok', profile: 'legacy' })).toHaveProperty('error');
  });

  it('refuses a malformed or over-reaching launch selection', () => {
    for (const selection of [
      null,
      [],
      'work',
      { profile: '' },
      { profile: 5 },
      { profile: '-x' },
      { profile: 'x'.repeat(201) },
      { preset: 'minimal' },
      { profile: 'work', domains: [] },
    ])
      expect(
        newSessionRequest({ mode: 'new-branch', branch: 'wt/new', selection }),
        JSON.stringify(selection),
      ).toHaveProperty('error');
  });

  it('refuses unsafe refs, bad names, unknown modes, and non-object bodies', () => {
    for (const body of [
      null,
      [],
      'text',
      { mode: 'new-branch' },
      { mode: 'new-branch', branch: '--upload-pack=x' },
      { mode: 'new-branch', branch: 'ok', baseRef: '-x' },
      { mode: 'existing-branch', branch: 'ok', remote: 'a b' },
      { mode: 'existing-branch', branch: 'ok', remote: 7 },
      { mode: 'new-branch', branch: 'ok', name: 5 },
      { mode: 'new-branch', branch: 'ok', name: 'x'.repeat(121) },
      { mode: 'plain', branch: 'ok' },
    ]) {
      expect(newSessionRequest(body), JSON.stringify(body)).toHaveProperty('error');
    }
  });
});
