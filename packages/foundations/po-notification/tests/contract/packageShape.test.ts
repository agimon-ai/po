import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import * as publicSurface from '../../src/exports';

interface PackageManifest {
  name: string;
  private?: boolean;
  type?: string;
  files?: string[];
  keywords?: string[];
  exports?: Record<string, unknown>;
  publishConfig?: { access?: string };
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  poNative?: { client?: string; scopes?: string[] };
  poServer?: { entry?: string; dist?: string; scopes?: string[] };
  poWeb?: { client?: string; scopes?: string[] };
}

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

describe('po-notification package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-notification');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'llms.txt', 'README.md', 'package.json']));
    expect(manifest.keywords).toEqual([
      'ai',
      'coding-agent',
      'desktop-notifications',
      'developer-tools',
      'notifications',
      'pi-coding-agent',
      'pi-extension',
      'pi-package',
      'po',
      'shell-title',
      'terminal-title',
    ]);
    expect(manifest.keywords).toEqual([...(manifest.keywords ?? [])].sort());
  });

  it('publishes server entries and the settings web entry through a closed exports map', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};

    expect(Object.keys(exportsMap)).toEqual([
      '.',
      './apiContracts',
      './extensions/native',
      './extensions/server',
      './extensions/web',
      './locales/vi.json',
      './locales/zh-CN.json',
      './package.json',
    ]);
    expect(Object.keys(exportsMap)).not.toContain('./*');
    for (const subpath of ['.', './apiContracts', './extensions/server']) {
      expect(conditions(exportsMap[subpath])).toEqual(['types', 'import', 'require']);
    }
    expect(conditions(exportsMap['./extensions/native'])).toEqual(['import']);
    expect(conditions(exportsMap['./extensions/web'])).toEqual(['import']);
    expect(manifest).not.toHaveProperty('pi');
    expect(manifest.poNative).toMatchObject({
      client: './dist/extensions/native.mjs',
      scopes: ['host', 'workspace', 'session'],
    });
    expect(manifest.poServer).toMatchObject({
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['session'],
    });
    expect(manifest.poWeb).toMatchObject({
      client: './dist/extensions/web.mjs',
      scopes: ['host', 'workspace', 'session'],
    });
  });

  it('re-exports the whole public surface through src/exports', () => {
    expect(Object.keys(publicSurface).sort()).toEqual([
      'DEFAULT_NOTIFICATION_ALERTS',
      'SESSION_FINISHED_COOLDOWN_MS',
      'askUserPromptBody',
      'attentionNotification',
      'createMainThreadTitleController',
      'createNativePushSender',
      'createWorkerTitleController',
      'decideNotificationDelivery',
      'decideSessionFinished',
      'externalAlertNotification',
      'notificationBody',
      'promptTitle',
      'resolveNotificationAlerts',
      'sendSystemNotification',
      'settledNotification',
      'shellTabTitle',
      'supportsShellTitle',
      'warrantsAttentionNotification',
      'warrantsSettledNotification',
    ]);
  });

  it('never depends on the host package, which would make the build graph cyclic', async () => {
    const manifest = await readManifest();
    const declared = [
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.devDependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ];

    expect(declared).not.toContain('@agimon-ai/po-cli');
  });

  it('ships an H1-led Help index whose linked resources are allowlisted', async () => {
    const manifest = await readManifest();
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');

    expect(index).toMatch(/^# Po Notification$/m);
    expect(index).toContain('(./README.md)');
    expect(index).toContain('(./src/prompts/help-how-to-notification/SKILL.md)');
    expect(manifest.files).toEqual(expect.arrayContaining(['llms.txt', 'README.md', 'src/prompts']));
  });

  it('pins matching Pi peer and development versions', async () => {
    const manifest = await readManifest();

    expect(manifest.peerDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
    expect(manifest.devDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
  });
});
