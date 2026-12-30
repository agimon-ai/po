import { describe, expect, it } from 'vitest';

import { inlineProfile } from '../../../src/exports/profiles';
import { parseProfileSidecar, profileFromDraft } from '../../../src/services/profiles/core';

const INTEGRATION = {
  provider: 'unsendbox',
  organizationId: 'org-a',
  mailboxId: 'mailbox-a',
  credentialRef: 'local-auth',
  secrets: {
    PASSWORD: { credentialId: 'credential-a', field: 'password', allowedOrigins: ['https://example.test'] },
  },
};

describe('inlineProfile', () => {
  it('builds the persona prompt in file order without reading disk', () => {
    // Arrange
    const files = {
      'AGENTS.md': 'Follow the brief.',
      'profile.md': 'Title: Editor',
      'SOUL.md': 'Never invent metrics.',
    };

    // Act
    const profile = inlineProfile({ name: 'ada', source: 'unsendbox:ada', files });

    // Assert
    expect(profile).toMatchObject({ name: 'ada', persona: 'unsendbox:ada', personaRoot: '', env: {} });
    expect(profile.personaPrompt).toBe(
      [
        '[PERSONA] You are operating as the person described below (source: unsendbox:ada).',
        'Title: Editor',
        'Never invent metrics.',
        'Follow the brief.',
      ].join('\n\n'),
    );
  });

  it('reads identity front-matter into presentation and keeps it out of the prompt', () => {
    // Arrange
    const files = { 'profile.md': '---\nname: Rhea\nvoice:\n  voice: Karen\n  rate: 175\n---\nBe blunt.\n' };

    // Act
    const profile = inlineProfile({ name: 'rhea', source: 'unsendbox:rhea', files });

    // Assert
    expect(profile.identity).toEqual({ name: 'Rhea' });
    expect(profile.voice).toEqual({ voice: 'Karen', rate: 175 });
    expect(profile.personaPrompt).toContain('Be blunt.');
    expect(profile.personaPrompt).not.toContain('Rhea');
  });

  it('reads a declared contact and lets the source override it', () => {
    const files = { 'profile.md': '---\nname: Kit\ncontact: kit@example.test\n---\nReach out directly.\n' };
    const declared = inlineProfile({ name: 'kit', source: 'test:kit', files });
    const overridden = inlineProfile({ name: 'kit', source: 'test:kit', files, contact: 'source@example.test' });
    expect(declared.identity).toEqual({ name: 'Kit', contact: 'kit@example.test' });
    expect(declared.personaPrompt).not.toContain('kit@example.test');
    expect(overridden.identity?.contact).toBe('source@example.test');
  });

  it('shows the declared role and the contact a source supplies', () => {
    // Arrange
    const files = { 'profile.md': '---\nname: Anouk Vos\nrole: Video & visual concepts\n---\nPitch in frames.\n' };

    // Act
    const profile = inlineProfile({ name: 'anouk', source: 'unsendbox:anouk', files, contact: ' anouk@example.test ' });
    const bare = inlineProfile({
      name: 'kit',
      source: 'unsendbox:kit',
      files: { 'SOUL.md': 'Be brief.' },
      contact: '',
    });

    // Assert
    expect(profile.identity).toEqual({
      name: 'Anouk Vos',
      role: 'Video & visual concepts',
      contact: 'anouk@example.test',
    });
    expect(profile.personaPrompt).not.toContain('Video & visual concepts');
    expect(bare.identity).toBeUndefined();
  });
  it('keeps a source avatar only as a bounded data URL of a persona icon type', () => {
    // Arrange
    const files = { 'SOUL.md': 'Be brief.' };
    const png = 'data:image/png;base64,iVBORw0KGgo=';

    // Act
    const icon = (value: string) =>
      inlineProfile({ name: 'kit', source: 'unsendbox:kit', files, icon: value }).identity;

    // Assert
    expect(icon(png)).toEqual({ icon: png });
    expect(icon('data:image/svg+xml;base64,PHN2Zz4=')).toBeUndefined();
    expect(icon('https://cdn.example.test/kit.png')).toBeUndefined();
    expect(icon(`data:image/png;base64,${'A'.repeat(262_144)}`)).toBeUndefined();
  });
  it('parses env and integration with the directory profile rules', () => {
    // Arrange
    const input = {
      name: 'ada',
      source: 'unsendbox:ada',
      files: { 'SOUL.md': 'Be direct.' },
      env: { MODE: 'strict' },
      integration: INTEGRATION,
    };

    // Act
    const profile = inlineProfile(input);

    // Assert
    expect(profile.env).toEqual({ MODE: 'strict' });
    expect(profile.integration?.secrets.PASSWORD.credentialId).toBe('credential-a');
    expect(profile.personaPrompt).not.toContain('credential-a');
  });

  it('ignores files outside the persona set and inherited keys', () => {
    // Arrange
    const files = Object.assign(Object.create({ 'SOUL.md': 'inherited' }) as Record<string, string>, {
      'notes.md': 'Not a persona file.',
      'AGENTS.md': 'Own text.',
    });

    // Act
    const profile = inlineProfile({ name: 'ada', source: 'unsendbox:ada', files });

    // Assert
    expect(profile.personaPrompt).toContain('Own text.');
    expect(profile.personaPrompt).not.toContain('inherited');
    expect(profile.personaPrompt).not.toContain('Not a persona file.');
  });

  it('rejects a profile with no persona text', () => {
    // Arrange
    const identityOnly = { 'profile.md': '---\nname: Rhea\n---\n' };

    // Act and Assert
    expect(() => inlineProfile({ name: 'empty', source: 'unsendbox:empty', files: {} })).toThrow(
      'Profile "empty" persona has no readable persona files: unsendbox:empty',
    );
    expect(() => inlineProfile({ name: 'rhea', source: 'unsendbox:rhea', files: identityOnly })).toThrow(
      'persona declares identity front-matter but no persona text',
    );
  });

  it('rejects secret aliases in env and an invalid integration', () => {
    // Arrange
    const files = { 'SOUL.md': 'Be direct.' };

    // Act and Assert
    expect(() =>
      inlineProfile({ name: 'ada', source: 'unsendbox:ada', files, env: { TOKEN: '${secrets.TOKEN}' } }),
    ).toThrow('Profile "ada" env cannot contain secret aliases');
    expect(() => inlineProfile({ name: 'ada', source: 'unsendbox:ada', files, integration: { provider: 1 } })).toThrow(
      'Profile "ada" integration',
    );
  });

  it('keeps an IANA timezone and rejects anything else', () => {
    const files = { 'SOUL.md': 'Be direct.' };
    expect(inlineProfile({ name: 'ada', source: 'unsendbox:ada', files, timezone: 'Australia/Sydney' })).toMatchObject({
      timezone: 'Australia/Sydney',
    });
    expect(inlineProfile({ name: 'ada', source: 'unsendbox:ada', files })).not.toHaveProperty('timezone');
    expect(() => inlineProfile({ name: 'ada', source: 'unsendbox:ada', files, timezone: 'Mars/Olympus' })).toThrow(
      'Profile "ada" timezone must be an IANA zone',
    );
  });
});

describe('inlineProfile settings', () => {
  const base = { name: 'ada', source: 'x:ada', files: { 'profile.md': 'Editor' } };

  it('parses preset, domains and wake into canonical form', () => {
    const profile = inlineProfile({
      ...base,
      preset: 'copilot',
      domains: ['dev', 'dev', 'design'],
      wake: { period: '6h', prompt: 'Check in' },
    });
    expect(profile).toMatchObject({
      preset: 'copilot',
      domains: ['dev', 'design'],
      wake: { periodMs: 21_600_000, prompt: 'Check in' },
    });
  });

  it('injects nothing when absent', () => {
    const profile = inlineProfile(base);
    expect(profile).not.toHaveProperty('wake');
    expect(profile).not.toHaveProperty('preset');
  });

  it.each(['14m', '8d', '169h', '1w', '30', 15, '0m'])('rejects wake period %s', (period) => {
    expect(() => inlineProfile({ ...base, wake: { period } })).toThrow('wake.period');
  });

  it('accepts the bounds and rejects bad shapes', () => {
    expect(inlineProfile({ ...base, wake: { period: '15m' } }).wake?.periodMs).toBe(900_000);
    expect(inlineProfile({ ...base, wake: { period: '7d' } }).wake?.periodMs).toBe(604_800_000);
    expect(() => inlineProfile({ ...base, wake: { period: '1h', extra: 1 } })).toThrow('wake may only');
    expect(() => inlineProfile({ ...base, preset: '' })).toThrow('preset');
    expect(() => inlineProfile({ ...base, domains: 'dev' })).toThrow('domains');
  });

  it('keeps peer capabilities as exact, bounded identities and rejects anything richer', () => {
    const capability = { kind: 'skill', source: '@agimon-ai/po-help', name: 'codemode-how-to-brain' };
    expect(inlineProfile({ ...base, peerCapabilities: [capability, capability] }).peerCapabilities).toEqual([
      capability,
    ]);
    for (const peerCapabilities of [
      [{ ...capability, description: 'does anything' }],
      [{ ...capability, kind: 'command' }],
      [{ ...capability, name: 'rm -rf /' }],
      Array.from({ length: 17 }, (_, index) => ({ ...capability, name: `skill-${index}` })),
      'codemode-how-to-brain',
    ])
      expect(() => inlineProfile({ ...base, peerCapabilities })).toThrow('peerCapabilities');
    // Sidecars and explicit entries share the same check.
    expect(parseProfileSidecar('ada', JSON.stringify({ version: 1, peerCapabilities: [capability] }))).toMatchObject({
      peerCapabilities: [capability],
    });
    expect(() =>
      parseProfileSidecar('ada', JSON.stringify({ version: 1, peerCapabilities: [{ ...capability, schema: {} }] })),
    ).toThrow('peerCapabilities');
    expect(
      profileFromDraft(
        {
          name: 'ada',
          persona: 'agents/ada',
          personaPath: '/fixture/agents/ada',
          lexicalRoots: ['/fixture/agents'],
          value: { peerCapabilities: [capability] },
        },
        '/fixture',
        {},
      ).peerCapabilities,
    ).toEqual([capability]);
  });

  it('parses adaptive wake minPeriod and maxPeriod alongside legacy period', () => {
    const parse = (wake: Record<string, unknown>) =>
      parseProfileSidecar('ada', JSON.stringify({ version: 1, wake })).wake;
    expect(parse({ period: '6h' })).toEqual({
      periodMs: 6 * 3_600_000,
    });
    expect(parse({ minPeriod: '1h', maxPeriod: '6h' })).toEqual({
      periodMs: 6 * 3_600_000,
      minPeriodMs: 3_600_000,
      maxPeriodMs: 6 * 3_600_000,
    });
    expect(parse({ maxPeriod: '6h' })).toEqual({
      periodMs: 6 * 3_600_000,
      maxPeriodMs: 6 * 3_600_000,
    });
    expect(parse({ period: '6h', minPeriod: '1h' })).toEqual({
      periodMs: 6 * 3_600_000,
      minPeriodMs: 3_600_000,
    });
    expect(() => parse({ minPeriod: '1h' })).toThrow('requires period or maxPeriod');
    expect(() => parse({ minPeriod: '6h', maxPeriod: '1h' })).toThrow('wake.minPeriod must not exceed wake.maxPeriod');
    expect(() => parse({ period: '1h', minPeriod: '2h' })).toThrow('wake.minPeriod must not exceed wake.period');
  });
});
