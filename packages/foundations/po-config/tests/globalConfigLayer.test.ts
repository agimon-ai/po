import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { GLOBAL_SETTINGS_READ_OPERATION } from '@agimon-ai/po-core';
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

import { createAdmittedConfigSources } from '../src/exports';
import {
  globalSettingsCachePath,
  globalSettingsPeople,
  readPoConfig,
  readPoConfigLayers,
  refreshGlobalSettingsCache,
} from '../src/exports/config';
import {
  isPortableConfigKey,
  mergeGlobalConfigLayer,
  nonPortableConfigKeys,
  nonPortableConfigText,
  parsePoConfig,
} from '../src/services/configPolicy';
import { testFs, ioContext } from './testFs';

describe('portable global settings', () => {
  it('allows model, UI and voice language preferences, never machine-local keys', () => {
    for (const key of [
      'modes.planning.main.model',
      'subagents.model',
      'web.template',
      'native.template',
      'voice.language',
      'person.name',
    ])
      expect(isPortableConfigKey(key.split('.')), key).toBe(true);
    for (const key of [
      'computerUse.enabled',
      'desktopEnvironment.inherit',
      'editor.command',
      'browse.engine',
      'ios.device.developmentTeam',
      'voice.adapters.whisper.binary',
      'voice.mode',
      'modes.planning.plansDirectory',
      'projectTrust',
      'workspaces',
      'selection.preset',
    ])
      expect(isPortableConfigKey(key.split('.')), key).toBe(false);
    expect(isPortableConfigKey([])).toBe(false);
  });

  it('names every leaf a global document may not carry', () => {
    expect(
      nonPortableConfigKeys(
        parse(
          'web:\n  template: po-template-elegant\neditor:\n  command: code\nvoice:\n  language: fr\n  mode: live\n',
        ),
      ),
    ).toEqual(['editor.command', 'voice.mode']);
  });
});

describe('global layer beneath host', () => {
  const global = parse(
    [
      'modes:',
      '  planning:',
      '    main:',
      '      model: openai/gpt-global',
      '      thinking: high',
      '    plansDirectory: /global/plans',
      'web:',
      '  template: po-template-advanced',
      'voice:',
      '  language: fr',
      'editor:',
      '  command: global-editor',
      'person:',
      '  name: Ada',
      '',
    ].join('\n'),
  );
  const host = parse(['modes:', '  planning:', '    main:', '      model: openai/gpt-host', ''].join('\n'));

  it('keeps portable global keys, drops the rest, and lets the host win conflicts', () => {
    const merged = parsePoConfig(stringify(mergeGlobalConfigLayer(global, host)), 'merged');
    expect(merged.modes?.planning?.main?.model).toBe('openai/gpt-host');
    expect(merged.modes?.planning?.main?.thinking).toBe('high');
    expect(merged.modes?.planning?.plansDirectory).toBeUndefined();
    expect(merged.web?.template).toBe('po-template-advanced');
    expect(merged.voice?.language).toBe('fr');
    expect(merged.editor).toBeUndefined();
    expect(merged).not.toHaveProperty('person');
  });

  it('is the host document unchanged when there is no global document', () => {
    expect(mergeGlobalConfigLayer(undefined, host)).toEqual(host);
    expect(mergeGlobalConfigLayer(global, undefined)).not.toHaveProperty('editor');
  });
});

describe('global settings text', () => {
  it('accepts portable documents, names non-portable keys and throws on invalid config', () => {
    expect(nonPortableConfigText('')).toEqual([]);
    expect(nonPortableConfigText('web:\n  template: po-template-elegant\n')).toEqual([]);
    expect(nonPortableConfigText('person:\n  name: Ada\n  role: Engineer\n')).toEqual([]);
    expect(() => nonPortableConfigText('web: [unclosed\n')).toThrow('Could not parse Po config');
    expect(nonPortableConfigText('computerUse:\n  enabled: true\n')).toEqual(['computerUse.enabled']);
    expect(() => nonPortableConfigText('voice:\n  notAKey: 1\n')).toThrow('unsupported voice');
  });
});

describe('cached member profiles', () => {
  it("reads each member's person strings and skips members without one", () => {
    const ada = { issuer: 'https://issuer.test', org: 'org', subject: 'ada' };
    const bob = { ...ada, subject: 'bob' };
    const cache = JSON.stringify({
      members: [
        { binding: ada, yaml: 'person:\n  name: Ada\n  role: 7\n  aboutMe: Builds things\n' },
        { binding: bob, yaml: 'voice:\n  language: fr\n' },
        { binding: { ...ada, subject: 'eve' }, yaml: 'person: [not, a, mapping]\n' },
      ],
    });
    expect(globalSettingsPeople(cache)).toEqual([{ binding: ada, person: { name: 'Ada', aboutMe: 'Builds things' } }]);
    expect(globalSettingsPeople(undefined)).toEqual([]);
    expect(globalSettingsPeople(': not yaml : [')).toEqual([]);
  });
});

describe('host global settings cache', () => {
  const temporaries: string[] = [];
  afterEach(() => {
    while (temporaries.length > 0) fs.rmSync(temporaries.pop()!, { recursive: true, force: true });
  });
  const fixture = () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-global-cache-')));
    temporaries.push(root);
    const home = path.join(root, 'home');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(home, '.po'), { recursive: true });
    fs.mkdirSync(repo);
    const member = { issuer: 'https://issuer.test', org: 'org', subject: 'owner' };
    const options = { path, homeDirectory: home, environment: {}, member };
    const trustPath = path.join(home, '.po', 'web', 'hub-trust.json');
    fs.mkdirSync(path.dirname(trustPath), { recursive: true });
    const setOwner = (binding: typeof member | undefined) =>
      fs.writeFileSync(
        trustPath,
        JSON.stringify({
          owner: binding && { issuer: binding.issuer, subject: binding.subject },
          ownerNetworkId: binding?.org,
          issuers: binding ? [{ issuer: binding.issuer }] : [],
        }),
      );
    setOwner(member);
    return {
      home,
      repo,
      options,
      setOwner,
      env: createNodePlatform().env(root),
      cache: globalSettingsCachePath(home, {}, path),
    };
  };

  it('reads the cached layer beneath the host file, portable keys only', async () => {
    const { home, repo, options, setOwner, env, cache } = fixture();
    fs.writeFileSync(path.join(home, '.po', 'config.yaml'), 'web:\n  template: po-template-host\n');
    const yaml = 'web:\n  template: po-template-global\nvoice:\n  language: fr\neditor:\n  command: x\n';
    fs.writeFileSync(cache, JSON.stringify({ binding: options.member, yaml }));
    const config = await readPoConfig(env, repo, context, options);
    expect(config.web?.template).toBe('po-template-host');
    expect(config.voice?.language).toBe('fr');
    expect(config.editor?.command).not.toBe('x');
    expect(await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).toEqual(config);
    expect(await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).toEqual(config);
    for (const member of [
      undefined,
      { ...options.member, issuer: 'https://other.test' },
      { ...options.member, org: 'other' },
      { ...options.member, subject: 'other' },
    ]) {
      setOwner(member);
      expect((await readPoConfig(env, repo, context, options)).voice?.language).not.toBe('fr');
      expect(
        (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).voice?.language,
      ).not.toBe('fr');
      expect(
        (await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: {} })).voice?.language,
      ).not.toBe('fr');
    }
    setOwner(options.member);
    // Legacy unbound bytes are never applied.
    fs.writeFileSync(cache, yaml);
    expect((await readPoConfig(env, repo, context, options)).voice?.language).not.toBe('fr');
    fs.writeFileSync(cache, ': not yaml : [');
    expect((await readPoConfig(env, repo, context, options)).voice?.language).not.toBe('fr');
  });

  it('keeps readPoConfigLayers to two layers unless the caller opts into Global', async () => {
    const { home, repo, options, env, cache } = fixture();
    fs.writeFileSync(path.join(home, '.po', 'config.yaml'), 'web:\n  template: po-template-host\n');
    const yaml = 'web:\n  template: po-template-global\nvoice:\n  language: fr\n';
    fs.writeFileSync(cache, JSON.stringify({ binding: options.member, yaml }));
    // Runtime readers such as voiceReadiness never opt in, so their view is unchanged.
    const plain = await readPoConfigLayers(env, repo, context, options);
    expect(plain.globalSettingsFile).toBeUndefined();
    expect(plain.valueAt(['voice', 'language'])).not.toBe('fr');
    expect(plain.fromGlobal(['voice', 'language'])).toBe(false);
    const layered = await readPoConfigLayers(env, repo, context, { ...options, includeGlobalLayer: true });
    expect(layered.globalSettingsFile?.keys).toContain('voice.language');
    expect(layered.valueAt(['voice', 'language'])).toBe('fr');
    expect(layered.originOf(['voice', 'language'])).toBe('default');
    expect(layered.fromGlobal(['voice', 'language'])).toBe(true);
    expect(layered.valueAt(['web', 'template'])).toBe('po-template-host');
    expect(layered.originOf(['web', 'template'])).toBe('host');
    expect(layered.fromGlobal(['web', 'template'])).toBe(false);
    expect(layered.effective).toEqual(await readPoConfig(env, repo, context, options));
  });

  it("applies the session starter's settings, never another person's", async () => {
    const { home, repo, options, env, cache } = fixture();
    const mate = { ...options.member, subject: 'mate' };
    fs.writeFileSync(
      cache,
      JSON.stringify({
        members: [
          { binding: options.member, yaml: 'voice:\n  language: fr\n' },
          { binding: mate, yaml: 'voice:\n  language: de\n' },
        ],
      }),
    );
    const started = (starter: unknown) => ({ PO_SESSION_MEMBER: JSON.stringify(starter) });
    const language = async (environment: Record<string, string>) => {
      const config = await readPoConfig(env, repo, context, { ...options, environment });
      const saved = createAdmittedConfigSources(
        env,
        {
          environment: { ...environment, PO_HOME: '/profile' },
          configEnvironment: {},
          configHomeDirectory: home,
          configRoot: repo,
          cwd: '/checkout',
          repoRoot: '/checkout',
        },
        '/other',
        path,
      );
      expect(saved.workspace.path).toBe(path.join(repo, '.po', 'config.yaml'));
      expect((await saved.workspace.merged()).voice?.language).toBe(config.voice?.language);
      expect(parse(await saved.host.global())?.voice?.language).toBe(config.voice?.language);
      expect(
        await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: environment }),
      ).toEqual(config);
      expect(
        await readPoConfig(testFs, repo, ioContext, { path, homeDirectory: home, environment: environment }),
      ).toEqual(config);
      return config.voice?.language;
    };
    // No starter is the host's own session, which is its owner's.
    expect(await language({})).toBe('fr');
    expect(await language(started(mate))).toBe('de');
    expect(await language(started(options.member))).toBe('fr');
    // A starter who granted nothing, or one that cannot be read, gets nobody's settings: not the owner's.
    expect(['fr', 'de']).not.toContain(await language(started({ ...mate, subject: 'stranger' })));
    expect(['fr', 'de']).not.toContain(await language(started({ issuer: mate.issuer, subject: mate.subject })));
    expect(['fr', 'de']).not.toContain(await language({ PO_SESSION_MEMBER: 'not json {' }));
    expect(['fr', 'de']).not.toContain(await language({ PO_SESSION_MEMBER: '' }));
  });

  it('keeps one copy for each person: written on ok, dropped on removed or when unnamed, kept otherwise', async () => {
    const { options, env, cache } = fixture();
    const mate = { ...options.member, subject: 'mate' };
    const operations: string[] = [];
    const answering = (answer: unknown) => async (operation: string) => {
      operations.push(operation);
      return answer;
    };
    const refresh = (answer: unknown) => refreshGlobalSettingsCache(env, answering(answer), context, options);
    const cached = () => JSON.parse(fs.readFileSync(cache, 'utf8')) as unknown;
    const owner = { binding: options.member, yaml: 'voice:\n  language: fr\n' };
    const teammate = { binding: mate, yaml: 'voice:\n  language: de\n' };
    expect(await refresh([{ ok: true, ...owner }])).toBe('written');
    expect(cached()).toEqual({ members: [owner] });
    expect(await refresh([{ ok: true, ...owner }])).toBe('kept');
    expect(
      await refresh([
        { ok: true, ...owner },
        { ok: true, ...teammate },
      ]),
    ).toBe('written');
    expect(cached()).toEqual({ members: [owner, teammate] });
    // An unreachable sign-in server keeps that person's last copy.
    expect(
      await refresh([
        { ok: true, ...owner },
        { ok: false, code: 'unavailable', binding: mate },
      ]),
    ).toBe('kept');
    // No answer at all, or one that is not a list, keeps everything.
    for (const answer of [undefined, { ok: true, ...teammate }]) expect(await refresh(answer)).toBe('kept');
    const failing = async () => {
      throw new Error('offline');
    };
    expect(await refreshGlobalSettingsCache(env, failing, context, options)).toBe('kept');
    expect(cached()).toEqual({ members: [owner, teammate] });
    // A teammate who left is dropped, and an answer naming nobody is never written.
    expect(
      await refresh([
        { ok: true, ...owner },
        { ok: false, code: 'removed', binding: mate },
        { ok: true, yaml: 'voice:\n  language: it\n', binding: { issuer: mate.issuer } },
        null,
      ]),
    ).toBe('written');
    expect(cached()).toEqual({ members: [owner] });
    // A person the host no longer holds a grant for is not in the list, so their copy goes.
    expect(await refresh([])).toBe('removed');
    expect(fs.existsSync(cache)).toBe(false);
    expect(new Set(operations)).toEqual(new Set([GLOBAL_SETTINGS_READ_OPERATION]));
  });
});
