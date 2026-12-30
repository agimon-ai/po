import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import viLocale from '../../locales/vi.json';
import { STARTER_POS, starterPoCopy, startersFor } from '../../src/web/lib/starterPos';
import { createPoProfile, finishOnboarding, saveAboutYou } from '../../src/web/stores/firstRunStore';

const calls = vi.hoisted(() => [] as string[]);
const api = vi.hoisted(() => ({
  ensureResult: { sessionId: 'coordinator', created: true } as
    | { sessionId: string; created: boolean }
    | { error: string },
  responses: [] as Response[],
  requests: [] as { url: string; method: string; body: unknown }[],
}));

vi.mock('../../src/web/lib/settingsApi', () => ({
  readSettingsConfig: vi.fn(async () => {
    calls.push('read');
    return {
      ok: true,
      config: {
        values: {
          'web.template': { value: 'po-template-elegant', origin: 'host' },
        },
        hashes: { host: 'before' },
      },
    };
  }),
  writeSettingsValue: vi.fn(async (request: { keyPath: string[]; value: string | null }) => {
    calls.push(`write ${request.keyPath.join('.')}=${String(request.value)}`);
    return { ok: true, config: { values: {}, hashes: { host: 'after' } } };
  }),
}));
vi.mock('../../src/web/lib/hubApi', () => ({
  ensureHomeCoordinator: vi.fn(async (body: { profile: string; name: string; model?: string }) => {
    calls.push(`ensure ${body.profile} ${body.name} ${body.model ?? '-'}`);
    return api.ensureResult;
  }),
}));
vi.mock('../../src/web/stores/composerStore', () => ({ updateComposerState: vi.fn(() => calls.push('draft')) }));
vi.mock('../../src/web/stores/sessionStore', () => ({
  invokeModeAction: vi.fn(async (mode: string, action: string, sessionId: string) =>
    calls.push(`action ${mode} ${action} ${sessionId}`),
  ),
}));
vi.mock('@agimon-ai/po-web-security/browser', () => ({
  fetchWithStepUp: vi.fn(async (url: string, init?: RequestInit) => {
    api.requests.push({
      url,
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return api.responses.shift() ?? new Response(null, { status: 500 });
  }),
}));
vi.mock('../../src/web/stores/sessionsStore', () => ({
  // Ready a moment later, as a real session is only once its page has opened; the polling has its own tests.
  whenSessionReady: async (_sessionId: string, run: () => Promise<unknown> | void) => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await run();
  },
}));
vi.mock('../../src/web/stores/composerSubmissionStore', () => ({
  submitComposerDraft: vi.fn(async () => calls.push('submit')),
}));
vi.mock('../../src/web/lib/pluginCompositions', () => ({
  reloadWebTemplateDecision: vi.fn(async () => calls.push('reload')),
}));
vi.mock('../../src/web/lib/authApi', () => ({}));
vi.mock('@agimon-ai/po-core/web', () => vi.importActual('../../../po-core/src/web/services/i18n/index.ts'));
vi.mock('@tanstack/react-router', () => ({}));

const po = (id: string) => STARTER_POS.find((entry) => entry.id === id)!;
const bundle = po;
const agent = { alias: 'mira', model: { id: 'anthropic/claude-sonnet' } };

const navigate = vi.fn(async () => {
  calls.push('navigate');
});

beforeEach(() => {
  calls.length = 0;
  api.ensureResult = { sessionId: 'coordinator', created: true };
  api.responses = [];
  api.requests = [];
});

describe('starter Pos', () => {
  it('leads with what the person said they are into, and always asks about Po itself', () => {
    expect(startersFor(po('coding'), 'Shipping my side project, TypeScript.')).toEqual([
      'Help me with shipping my side project',
      'Help me set up my first project',
      'Which settings should I know about?',
    ]);
    expect(startersFor(po('sales'), '  ')).toEqual([
      'Find ten prospects like my best customer',
      'Draft a friendly follow-up email',
      'Which settings should I know about?',
    ]);
    // The everyday Po's own question about Po replaces the settings one.
    expect(startersFor(po('generalist'), '')).toEqual([
      'Help me plan my week',
      'What can you do for me?',
      'Explain how Po works',
    ]);
  });

  it('gives every Po an alias the profile route accepts', () => {
    for (const entry of STARTER_POS) expect(entry.alias).toMatch(/^[a-z0-9][a-z0-9-]{0,39}$/u);
  });

  it('translates role, purpose, starters, and lead for active locales', () => {
    const unregister = registerLocaleCatalog('vi', viLocale);
    try {
      setLocale('vi');
      expect(starterPoCopy(po('generalist'))).toMatchObject({
        name: 'Po',
        role: 'Người bạn',
        purpose: viLocale['webDashboard.starterPo.generalist.purpose'],
        lead: viLocale['webDashboard.starterPo.generalist.lead'],
      });
      expect(starterPoCopy(po('coding')).name).toBe('Tuck (Lập trình)');
      expect(startersFor(po('coding'), 'TypeScript')).toEqual([
        'Giúp mình với typeScript',
        viLocale['webDashboard.starterPo.coding.starter0'],
        viLocale['webDashboard.starterPo.poQuestion'],
      ]);
    } finally {
      unregister();
      resetLocaleForTests();
    }
  });
});

describe('createPoProfile', () => {
  const launchProfiles = (...names: string[]) => Response.json({ profiles: names.map((name) => ({ name })) });

  it('creates all five starter profiles (chosen first) with createOnly and omits non-OK avatars', async () => {
    vi.stubGlobal(
      'FileReader',
      class {
        result: string | null = null;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readAsDataURL(blob: Blob) {
          void blob.arrayBuffer().then((buffer) => {
            this.result = `data:${blob.type};base64,${Buffer.from(buffer).toString('base64')}`;
            this.onload?.();
          });
        }
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) =>
        input.includes('sales')
          ? new Response('not found', { status: 404 })
          : new Response(new Blob(['png'], { type: 'image/png' })),
      ),
    );
    api.responses = [
      launchProfiles(),
      new Response('{}', { status: 201 }),
      new Response('{}', { status: 201 }),
      new Response('{}', { status: 201 }),
      new Response('{}', { status: 201 }),
      new Response('{}', { status: 201 }),
    ];
    await expect(createPoProfile(po('coding'))).resolves.toBeUndefined();
    expect(api.requests[0]).toEqual({ url: '/api/plugins/profile/launch-profiles', method: 'GET', body: undefined });
    const posts = api.requests.slice(1);
    expect(posts.map((req) => (req.body as { alias: string }).alias)).toEqual([
      'dev-po',
      'po',
      'personal-po',
      'marketing-po',
      'sales-po',
    ]);
    expect(posts[0]).toMatchObject({
      url: '/api/plugins/profile/profiles?scope=member',
      method: 'POST',
      body: { alias: 'dev-po', displayName: 'Tuck (Dev)', preset: 'focused', createOnly: true },
    });
    expect((posts[0]!.body as { avatarPngBase64?: string }).avatarPngBase64).toMatch(/^data:/u);
    expect((posts[4]!.body as { avatarPngBase64?: string }).avatarPngBase64).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('skips already launchable profiles and confirms 409 taken collisions via launch-profiles', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Blob(['png'], { type: 'image/png' }))),
    );
    api.responses = [
      launchProfiles('org:dev-po', 'po', 'personal-po', 'marketing-po'),
      new Response(JSON.stringify({ error: 'Profile alias is taken' }), { status: 409 }),
      launchProfiles('po', 'personal-po', 'marketing-po', 'dev-po'),
      new Response('{}', { status: 201 }),
    ];
    await expect(createPoProfile(po('coding'))).resolves.toBeUndefined();
    const posts = api.requests.filter((req) => req.method === 'POST');
    expect(posts.map((req) => (req.body as { alias: string }).alias)).toEqual(['dev-po', 'sales-po']);
    vi.unstubAllGlobals();
  });

  it('fails honestly on unconfirmed 409 taken, catalog-change 409, or partial failure, then retries only missing profiles', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Blob(['png'], { type: 'image/png' }))),
    );
    // Occupied directory not present in launch-profiles is not treated as ready.
    api.responses = [
      launchProfiles(),
      new Response(JSON.stringify({ error: 'Profile alias is taken' }), { status: 409 }),
      launchProfiles(),
    ];
    await expect(createPoProfile(po('coding'))).resolves.toMatch(/Tuck \(Dev\) couldn't get ready/u);

    // Catalog-change conflict fails even though status is 409.
    api.responses = [
      launchProfiles('dev-po', 'po', 'personal-po', 'marketing-po'),
      new Response(JSON.stringify({ error: 'Profile configuration changed. Try again.' }), { status: 409 }),
    ];
    await expect(createPoProfile(po('coding'))).resolves.toMatch(/Mira \(Sales\) couldn't get ready/u);

    // Partial failure stops on the failed sibling; retry skips already created profiles.
    api.requests = [];
    api.responses = [
      launchProfiles(),
      new Response('{}', { status: 201 }),
      new Response('{}', { status: 201 }),
      new Response('{}', { status: 500 }),
    ];
    await expect(createPoProfile(po('coding'))).resolves.toMatch(/Moth \(Personal\) couldn't get ready/u);

    api.requests = [];
    api.responses = [
      launchProfiles('dev-po', 'po'),
      new Response('{}', { status: 201 }),
      new Response('{}', { status: 201 }),
      new Response('{}', { status: 201 }),
    ];
    await expect(createPoProfile(po('coding'))).resolves.toBeUndefined();
    const retryAliases = api.requests
      .filter((req) => req.method === 'POST')
      .map((req) => (req.body as { alias: string }).alias);
    expect(retryAliases).toEqual(['personal-po', 'marketing-po', 'sales-po']);
    vi.unstubAllGlobals();
  });
});

describe('saveAboutYou', () => {
  const profile = { id: 'u-0123456789ab', revision: 3, name: '', role: 'Engineer', objective: '', aboutMe: 'Old' };

  it('writes only what was typed, over the profile it read', async () => {
    api.responses = [new Response(JSON.stringify(profile)), new Response(JSON.stringify(profile))];
    await expect(saveAboutYou(po('coding'), ' Alex ', '')).resolves.toBeUndefined();
    expect(api.requests[1]).toEqual({
      url: '/api/plugins/profile/me',
      method: 'PUT',
      body: {
        ...profile,
        name: 'Alex',
        expectedRevision: 3,
        expectedProfileId: profile.id,
        id: undefined,
        revision: undefined,
      },
    });
  });

  it('keeps the full account document hash on Cloud profile writes', async () => {
    api.responses = [
      Response.json({ ...profile, source: 'account', hash: 'account-document-hash' }),
      Response.json(profile),
    ];
    await expect(saveAboutYou(po('coding'), 'Alex', '')).resolves.toBeUndefined();
    expect(api.requests[1]).toMatchObject({
      body: { expectedHash: 'account-document-hash', expectedProfileId: profile.id },
    });
  });

  it('skips an empty form, a synced profile, a host without profiles or one that refuses them, and says when saving failed', async () => {
    await expect(saveAboutYou(po('coding'), '', ' ')).resolves.toBeUndefined();
    expect(api.requests).toEqual([]);
    api.responses = [new Response(JSON.stringify({ ...profile, source: 'global' }))];
    await expect(saveAboutYou(po('coding'), 'Alex', '')).resolves.toBeUndefined();
    api.responses = [new Response(null, { status: 404 })];
    await expect(saveAboutYou(po('coding'), 'Alex', '')).resolves.toBeUndefined();
    api.responses = [new Response(null, { status: 403 })];
    await expect(saveAboutYou(po('coding'), 'Alex', '')).resolves.toBeUndefined();
    api.responses = [new Response(JSON.stringify(profile)), new Response('{}', { status: 409 })];
    await expect(saveAboutYou(po('coding'), 'Alex', '')).resolves.toMatch(/Your answers are still here/u);
  });
});

describe('finishOnboarding', () => {
  it('opens the coordinator, sends the task, and saves the layout last', async () => {
    await expect(finishOnboarding({ bundle: bundle('coding'), agent, draft: 'Hi', navigate })).resolves.toBeUndefined();
    expect(calls).toEqual([
      'read',
      'ensure mira mira anthropic/claude-sonnet',
      'draft',
      'navigate',
      'submit',
      'read',
      'write web.template=po-template-advanced',
      'reload',
      'navigate',
    ]);
  });

  it('leaves the layout alone when the Po uses the current one', async () => {
    await finishOnboarding({ bundle: bundle('assistant'), agent, draft: 'Hi', navigate });
    expect(calls.filter((call) => call.startsWith('write'))).toEqual([]);
  });

  it('keeps the layout the person has when a Po is added from Settings', async () => {
    await finishOnboarding({ bundle: bundle('coding'), agent, draft: '', navigate, keepLayout: true });
    expect(calls).toEqual(['read', 'ensure mira mira anthropic/claude-sonnet', 'navigate']);
  });

  it('turns Help mode on once the new session is ready, names it, and reports it before moving to it', async () => {
    const opened: string[] = [];
    await finishOnboarding({
      bundle: bundle('assistant'),
      agent: { ...agent, name: 'Mira' },
      draft: '',
      navigate,
      helpMode: true,
      onOpen: (sessionId) => opened.push(sessionId),
    });
    expect(opened).toEqual(['coordinator']);
    expect(calls).toContain('ensure mira Mira anthropic/claude-sonnet');
    // The mode's activate action over the modes API, not the toggle, so a session that already has Help keeps it.
    await vi.waitFor(() => expect(calls).toContain('action help activate coordinator'));
    expect(calls.some((call) => call.startsWith('command'))).toBe(false);
  });

  it('leaves the preset alone, and stops when the coordinator cannot open', async () => {
    api.ensureResult = { error: 'The hub is unreachable.' };
    await expect(finishOnboarding({ bundle: bundle('marketing'), agent, draft: 'Hi', navigate })).resolves.toBe(
      'The hub is unreachable.',
    );
    expect(calls).toEqual(['read', 'ensure mira mira anthropic/claude-sonnet']);
  });

  it('opens the coordinator without a task when the person looks around first', async () => {
    const { model: _model, ...modelless } = agent;
    await expect(
      finishOnboarding({ bundle: bundle('coding'), agent: modelless, draft: '', navigate }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual([
      'read',
      'ensure mira mira -',
      'navigate',
      'read',
      'write web.template=po-template-advanced',
      'reload',
      'navigate',
    ]);
  });
});
