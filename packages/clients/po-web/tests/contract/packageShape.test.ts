import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

interface PackageManifest {
  name: string;
  type?: string;
  private?: boolean;
  bin?: Record<string, string>;
  files?: string[];
  keywords?: string[];
  exports?: Record<string, unknown>;
  publishConfig?: Record<string, unknown>;
  dependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

const packageRoot = fileURLToPath(new URL('../../', import.meta.url));

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8')) as PackageManifest;
}

async function exists(relativePath: string): Promise<boolean> {
  try {
    await access(path.join(packageRoot, relativePath));
    return true;
  } catch {
    return false;
  }
}

describe('po-web package contract', () => {
  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-web');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'llms.txt', 'README.md', 'package.json']));

    const keywords = manifest.keywords ?? [];
    expect(keywords).toEqual(expect.arrayContaining(['coding-agent', 'po', 'pi-coding-agent', 'web']));
    expect(new Set(keywords).size).toBe(keywords.length);
    expect(keywords).toEqual(keywords.map((keyword) => keyword.toLowerCase()));
  });

  it('publishes only the environment-aware web executable with a closed export surface', async () => {
    const manifest = await readManifest();

    // The web package owns its command name and resolves the core server separately.
    expect(manifest.bin).toEqual({ 'po-web': './dist/bin/serve.mjs' });
    expect(manifest.exports).toEqual({
      '.': {
        types: './dist/index.d.mts',
        import: './dist/index.mjs',
        require: './dist/index.cjs',
      },
      './bin/serve': {
        types: './dist/bin/serve.d.mts',
        import: './dist/bin/serve.mjs',
        require: './dist/bin/serve.cjs',
      },
      './package.json': './package.json',
      './locales/vi.json': './locales/vi.json',
      './locales/zh-CN.json': './locales/zh-CN.json',
    });
  });

  it('builds computer-use before the browser fixture syncs the default composition', async () => {
    const workspaceRoot = path.resolve(packageRoot, '../../..');
    const workspace = JSON.parse(await readFile(path.join(workspaceRoot, 'package.json'), 'utf8')) as PackageManifest;
    expect(workspace.scripts?.['cockpit:build']?.split(/\s+/u)).toContain('@agimon-ai/po-computer-use');
  });

  it('ships the runtime the bridge and the sync-time bundler need', async () => {
    const manifest = await readManifest();
    const runtime = Object.keys(manifest.dependencies ?? {});

    // The web plugin system rebundles the SPA on the user's machine at
    // po sync time. That makes the client toolchain a runtime concern:
    // Vite, React, Tailwind, the browser protocol, plugin contracts, and the
    // shared component library ship with the presentation client. Headless
    // session, API, and authorization runtimes do not. po-remote is here only for the dev proxy
    // socket relay, which the web server runs; it came with po-core before the gateway moved out.
    // po-host-node supplies the Node platform the web server binds.
    expect(runtime).toEqual([
      '@agimon-ai/po-cli',
      '@agimon-ai/po-config',
      '@agimon-ai/po-contract',
      '@agimon-ai/po-core',
      '@agimon-ai/po-host-node',
      '@agimon-ai/po-identity',
      '@agimon-ai/po-remote',
      '@agimon-ai/po-template-advanced',
      '@agimon-ai/po-template-desktop',
      '@agimon-ai/po-template-elegant',
      '@agimon-ai/po-web-components',
      '@agimon-ai/po-web-dashboard',
      '@agimon-ai/po-web-security',
      '@codemirror/state',
      '@codemirror/view',
      '@simplewebauthn/browser',
      '@tailwindcss/vite',
      '@tanstack/react-router',
      '@tanstack/react-store',
      '@tanstack/react-virtual',
      '@tanstack/store',
      '@vitejs/plugin-react',
      '@zxing/browser',
      'commander',
      'effect',
      'qrcode-generator',
      'react',
      'react-dom',
      'tailwindcss',
      'vite',
      'ws',
    ]);
    expect(manifest.dependencies?.['@agimon-ai/po-cli']).toBe('workspace:*');
    // The account client ships; the auth server it talks to does not, not even through the client.
    const identity = JSON.parse(
      await readFile(path.resolve(packageRoot, '../../../packages/clients/po-identity/package.json'), 'utf8'),
    ) as PackageManifest;
    expect(Object.keys(identity.dependencies ?? {})).not.toContain('@agimon-ai/po-auth-server');
    expect(identity.exports).not.toHaveProperty('./extensions/server');
    expect(manifest.dependencies?.['@agimon-ai/po-template-advanced']).toBe('workspace:*');
    expect(manifest.dependencies?.['@agimon-ai/po-template-desktop']).toBe('workspace:*');
    // The bundler compiles src/web from the installed package, so the source
    // has to ship with it.
    expect(manifest.files).toEqual(expect.arrayContaining(['src']));
  });

  it('builds the server before the client so the bundle survives the clean', async () => {
    const manifest = await readManifest();
    expect(manifest.scripts?.build).toBe(
      'tsdown && vite build && vite build --config vite.pwa.config.ts && vite build --config vite.pwa.config.ts --mode worker',
    );
  });

  it('keeps the documents the manifest promises', async () => {
    for (const file of ['README.md', 'LICENSE', 'llms.txt']) {
      expect(await exists(file), `${file} is listed in files but missing`).toBe(true);
    }
  });
});
