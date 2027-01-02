import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HARNESS_STATE_KEYS } from '@agimon-ai/po-config/harnessState';
import { HARNESS_STATE_POINTER } from '@agimon-ai/po-config/harnessStore';
import { loadProfileCatalogAsync } from '@agimon-ai/po-config/profiles';
import type { PoHubSessionCreateRequest, PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import { serveSessionApis } from '@agimon-ai/po-core/packageApiServer';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { PO_PROFILE_LAUNCH_GRANTS_CONTRACT } from '@agimon-ai/po-core/profileIdentity';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createProfileLaunchGrants,
  createProfileRuntime,
  createProfileSecrets,
  resolveInitialProfile,
} from '@agimon-ai/po-profile';
import { afterEach, describe, expect, it } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { buildHarnessContext } from '../../src/builders/cli/harnessContext';
import { profileSelectionArgs } from '../../src/builders/server/sessionArguments';
import { resolveHarnessOptions } from '../../src/cli/harnessOptions';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function probeApi(seen: { context?: PoApiContext }): PoApi {
  return {
    basePath: 'isolation-probe',
    start(context) {
      seen.context = context;
      return {
        fetch: () => Response.json({ ok: true }),
        close: () => undefined,
      };
    },
  };
}

describe('child session profile isolation across prepareSessionHarness and ProfileRuntime', () => {
  it('isolates persona, preset, domains, ProfileRuntime, secrets, and env to the pinned child profile with zero parent leakage', async () => {
    const root = tempDir('po-child-isolation-');
    const home = path.join(root, 'home');
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });

    writeFile(
      path.join(repoDir, '.po', 'presets.yaml'),
      [
        'defaultPreset: parent-preset',
        'layers:',
        '  base:',
        '    packages: []',
        'preset:',
        '  parent-preset: [base]',
        '  child-preset: [base]',
      ].join('\n'),
    );

    writeFile(
      path.join(repoDir, '.po', 'domains.yaml'),
      [
        'defaultDomains: [parent-domain]',
        'domains:',
        '  parent-domain:',
        '    plugins: []',
        '  child-domain:',
        '    plugins: []',
        'aliases: {}',
      ].join('\n'),
    );

    writeFile(
      path.join(repoDir, 'agents', 'parent-agent', 'profile.md'),
      '---\nname: Parent Agent\nrole: coordinator\n---\nYou are Parent Agent. Handle parent tasks only.',
    );
    writeFile(
      path.join(repoDir, 'agents', 'parent-agent', 'profile.yaml'),
      [
        'version: 1',
        'preset: parent-preset',
        'domains: [parent-domain]',
        'model: openai/parent-model',
        'thinking: high',
        'env:',
        '  PARENT_ONLY_ENV: from-parent',
        '  SHARED_ENV: parent-value',
        'integration:',
        '  provider: unsendbox',
        '  organizationId: org-1',
        '  mailboxId: parent-mb',
        '  credentialRef: parent-cred-ref',
        '  secrets:',
        '    PARENT_SECRET:',
        '      credentialId: parent-cred',
        '      field: token',
        '      purposes: [env]',
      ].join('\n'),
    );

    writeFile(
      path.join(repoDir, 'agents', 'child-agent', 'profile.md'),
      '---\nname: Child Agent\nrole: writer\n---\nYou are Child Agent. Handle child tasks strictly.',
    );
    writeFile(
      path.join(repoDir, 'agents', 'child-agent', 'profile.yaml'),
      [
        'version: 1',
        'preset: child-preset',
        'domains: [child-domain]',
        'instructions: RULES.md',
        'model: openai/child-model',
        'env:',
        '  CHILD_ONLY_ENV: from-child',
        '  SHARED_ENV: child-value',
        'integration:',
        '  provider: unsendbox',
        '  organizationId: org-1',
        '  mailboxId: child-mb',
        '  credentialRef: child-cred-ref',
        '  secrets:',
        '    CHILD_SECRET:',
        '      credentialId: child-cred',
        '      field: token',
        '      purposes: [env]',
      ].join('\n'),
    );

    writeFile(path.join(repoDir, 'agents', 'child-agent', 'AGENTS.md'), 'Unused default rules.');
    writeFile(path.join(repoDir, 'agents', 'child-agent', 'RULES.md'), '@playbook:writing\nChild rules.');
    writeFile(path.join(repoDir, 'playbooks', 'writing.md'), 'Shared writing playbook.');

    writeFile(
      path.join(repoDir, '.po', 'profiles.yaml'),
      [
        'profiles:',
        '  roots: [agents]',
        '  launchGrants:',
        "    '@agimon-ai/po-agiflow':",
        '      profiles: roles:writer',
      ].join('\n'),
    );

    const platform = createNodePlatform();
    const fsEnv = platform.env(repoDir);
    const baseEnvironment: Record<string, string> = { HOME: home };

    // Secret store holding both parent and child secrets; each ProfileRuntime and ProfileSecrets call
    // must only access its own pinned profile binding.
    const secretValues: Record<string, string> = {
      'parent-cred-ref:parent-cred:token': 'parent-secret-value',
      'child-cred-ref:child-cred:token': 'child-secret-value',
    };
    const providerFactory = async (binding: { readonly credentialRef?: string }) => ({
      resolveSecret: async (reference: { readonly credentialId: string; readonly field: string }) => {
        const value = secretValues[`${binding.credentialRef}:${reference.credentialId}:${reference.field}`];
        if (value === undefined) throw new Error(`Unknown secret ref: ${reference.credentialId}`);
        return value;
      },
      dispose: () => undefined,
    });
    const profileSecrets = createProfileSecrets({
      readBinding: async (_cwd, profileName) => {
        const catalog = await loadProfileCatalogAsync(
          cliHost.files(repoDir),
          repoDir,
          BACKGROUND_CONTEXT,
          home,
          baseEnvironment,
          path,
        );
        return catalog.profiles.find((entry) => entry.name === profileName)?.integration;
      },
    });
    profileSecrets.registerProvider('unsendbox', providerFactory);

    // Helper mirroring runtime.ts prepareSessionHarness + ProfileRuntime setup.
    const prepareHarness = async (profileName: string, requestEnv: Readonly<Record<string, string>> = {}) => {
      const sessionEnv: Record<string, string> = {
        ...baseEnvironment,
        ...requestEnv,
      };
      for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)]) {
        delete sessionEnv[key];
      }
      const initialArgs = ['--cwd', repoDir, '--profile', profileName];
      const baseOptions = await resolveHarnessOptions({
        args: initialArgs,
        cwd: repoDir,
        environment: sessionEnv,
      });
      const files = (
        await loadProfileCatalogAsync(cliHost.files(repoDir), repoDir, BACKGROUND_CONTEXT, home, sessionEnv, path)
      ).profiles;
      const outcome = await resolveInitialProfile(files, undefined, {
        intent: { kind: 'named', name: profileName },
        signal: new AbortController().signal,
      });
      const definition = files.find((entry) => entry.name === outcome.resolvedProfile);
      const profileSelection = profileSelectionArgs(initialArgs, sessionEnv, definition);
      const selectedOptions =
        profileSelection.args.length === 0
          ? baseOptions
          : await resolveHarnessOptions({
              args: [...initialArgs, ...profileSelection.args],
              cwd: repoDir,
              environment: sessionEnv,
            });
      const context = await buildHarnessContext({ ...selectedOptions, mcp: false, agents: false }, undefined, {
        outcome,
        definition,
      });
      cleanups.push(() => context.cleanup());

      const runtime = createProfileRuntime({
        readBinding: (name) => files.find((entry) => entry.name === name)?.integration,
        readEnv: (name) => files.find((entry) => entry.name === name)?.env,
        readSettings: (name) => {
          const found = files.find((entry) => entry.name === name);
          if (!found) return undefined;
          return {
            ...(found.preset === undefined ? {} : { preset: found.preset }),
            ...(found.domains === undefined ? {} : { domains: found.domains }),
          };
        },
        readSecrets: (name) => files.find((entry) => entry.name === name)?.secrets,
      });
      await runtime.attachProvider('unsendbox', providerFactory);
      await runtime.select(profileName);
      cleanups.push(() => runtime.dispose());
      return { context, runtime, environment: sessionEnv };
    };

    // 1. Prepare parent session with parent-agent.
    const parent = await prepareHarness('parent-agent');
    expect(parent.context.options.preset).toBe('parent-preset');
    expect(parent.context.options.domains).toEqual(['parent-domain']);
    expect(parent.context.options.launch).toMatchObject({ model: 'openai/parent-model', thinking: 'high' });
    expect(parent.runtime.readSelection().profileName).toBe('parent-agent');

    // 2. Mount host scope with PO_PROFILE_LAUNCH_GRANTS_CONTRACT and parent session APIs.
    const launchGrants = createProfileLaunchGrants({
      path: platform.path,
      fs: fsEnv,
      homeDirectory: home,
      environment: baseEnvironment,
    });
    const hostScope = await PoServerScope.open('host');
    cleanups.push(() => hostScope.dispose());
    await hostScope.bind(PO_PROFILE_LAUNCH_GRANTS_CONTRACT, launchGrants);

    let childPrepared: Awaited<ReturnType<typeof prepareHarness>> | undefined;
    let receivedChildRequest: PoHubSessionCreateRequest | undefined;
    const owningSessionService: PoHubSessionService = {
      create: async (request) => {
        receivedChildRequest = request;
        const target = request.selection?.profile;
        if (typeof target !== 'string') throw new Error('Expected pinned child profile.');
        childPrepared = await prepareHarness(target, request.environment);
        return { sessionId: 'child-session-1', cwd: request.cwd };
      },
      close: async () => undefined,
      isLive: () => true,
    };

    const seen: { context?: PoApiContext } = {};
    const apiServer = await serveSessionApis({
      platform,
      sessionId: 'parent-session-1',
      cwd: repoDir,
      homeDirectory: home,
      environment: { ...parent.context.environment },
      directEvents: { publish: () => undefined, subscribe: () => () => undefined, close: () => undefined },
      parentScope: hostScope,
      sessionService: owningSessionService,
      sessionProfile: () => parent.runtime.readSelection().profileName ?? null,
      apis: [probeApi(seen)],
      onNotice: () => undefined,
    });
    cleanups.push(() => apiServer.close());

    const exposed = seen.context!.sessionService!;

    // 3. Launching foreign child-agent without grant fails closed.
    await expect(
      exposed.create({
        cwd: repoDir,
        name: 'Unauthorized Child',
        selection: { profile: 'child-agent' },
      }),
    ).rejects.toThrow(/requires a valid profileGrant/i);

    // 4. Issue short-lived opaque grant for @agimon-ai/po-agiflow and launch child-agent with hostile parent env keys.
    const grant = await launchGrants.issueForPackage({
      packageName: '@agimon-ai/po-agiflow',
      profile: 'child-agent',
      cwd: repoDir,
      parentSessionId: 'parent-session-1',
    });

    await exposed.create({
      cwd: repoDir,
      name: 'Isolated Child',
      selection: { profile: 'child-agent' },
      profileGrant: grant.token,
      tools: ['read', 'grep'],
      environment: {
        AGIFLOW_TASK_ID: 'task-99',
        PO_PROFILE: 'parent-agent',
        PO_PRESET: 'parent-preset',
        PO_DOMAINS: 'parent-domain',
        PO_HUB_TOKEN: 'leaked-hub-token',
        PARENT_API_KEY: 'leaked-parent-key',
      },
    });

    expect(childPrepared).toBeDefined();
    expect(receivedChildRequest?.tools).toEqual(['read', 'grep']);

    // 5. Assert strict isolation on all six axes with zero parent leakage.
    // Persona
    const personaPath = path.join(childPrepared!.context.resources.temporaryDirectory, 'persona.md');
    const childPersona = fs.readFileSync(personaPath, 'utf8');
    expect(childPersona).toContain('You are Child Agent.');
    expect(childPersona).not.toContain('You are Parent Agent.');

    // Preset
    expect(childPrepared!.context.options.preset).toBe('child-preset');
    expect(childPrepared!.context.options.launch.model).toBe('openai/child-model');
    expect(childPrepared!.context.options.launch.thinking).toBeUndefined();
    expect(childPersona).toContain('Shared writing playbook.\nChild rules.');
    expect(childPersona).not.toContain('Unused default rules.');
    expect(childPrepared!.context.environment.PO_PRESET).toBe('child-preset');

    // Domains
    expect(childPrepared!.context.options.domains).toEqual(['child-domain']);
    expect(childPrepared!.context.environment.PO_DOMAINS).toBe('child-domain');

    // ProfileRuntime
    const childSnapshot = childPrepared!.runtime.readSelection();
    expect(childSnapshot.profileName).toBe('child-agent');
    expect(childSnapshot.settings?.preset).toBe('child-preset');
    expect(childSnapshot.settings?.domains).toEqual(['child-domain']);
    expect(childSnapshot.env).toEqual({ CHILD_ONLY_ENV: 'from-child', SHARED_ENV: 'child-value' });
    expect(childSnapshot.integration?.credentialRef).toBe('child-cred-ref');
    expect(parent.runtime.readSelection().profileName).toBe('parent-agent');

    // Secrets (child resolves only CHILD_SECRET, never PARENT_SECRET)
    const childSecret = await profileSecrets.resolveEnv({
      cwd: repoDir,
      profile: childSnapshot.profileName!,
      names: ['CHILD_SECRET'],
      homeDirectory: home,
    });
    expect(childSecret).toEqual({ CHILD_SECRET: 'child-secret-value' });
    await expect(
      profileSecrets.resolveEnv({
        cwd: repoDir,
        profile: childSnapshot.profileName!,
        names: ['PARENT_SECRET'],
        homeDirectory: home,
      }),
    ).rejects.toThrow();

    // Environment (child gets child profile env + allowed non-secret task var; zero parent env or denied tokens)
    expect(childPrepared!.context.environment.CHILD_ONLY_ENV).toBe('from-child');
    expect(childPrepared!.context.environment.SHARED_ENV).toBe('child-value');
    expect(childPrepared!.context.environment.AGIFLOW_TASK_ID).toBe('task-99');
    expect(childPrepared!.context.environment.PARENT_ONLY_ENV).toBeUndefined();
    expect(childPrepared!.context.environment.PO_HUB_TOKEN).toBeUndefined();
    expect(childPrepared!.context.environment.PARENT_API_KEY).toBeUndefined();
  });
});
