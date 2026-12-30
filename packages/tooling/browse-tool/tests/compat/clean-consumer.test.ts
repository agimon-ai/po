/**
 * Clean-consumer compatibility fixtures for the built @agimon-ai/po-browse-tool package.
 *
 * Verifies the published dist/ artifacts (not src/) before and during the Effect 4.2.1 migration:
 * - ESM import and CJS require() of '.' and './stubs/playwright-test' from an external temp cwd
 * - Synchronous createBrowseRuntime() contract and process listener cleanliness
 * - Promise rejection shapes across runtime, owner context, sensitive input, and MCP errors
 * - Standalone MCP transports (Streamable HTTP and stdio)
 * - Separate MV3 extension build isolation under dist/extension/
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Script } from 'node:vm';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Server } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = resolve(TEST_DIR, '../..');
const DIST_DIR = join(PACKAGE_DIR, 'dist');
const MAIN_ESM = join(DIST_DIR, 'index.mjs');
const MAIN_CJS = join(DIST_DIR, 'index.cjs');
const STUB_ESM = join(DIST_DIR, 'stubs/playwright-test.mjs');
const STUB_CJS = join(DIST_DIR, 'stubs/playwright-test.cjs');
const EXT_DIR = join(DIST_DIR, 'extension');

const EXPECTED_MAIN_EXPORTS = [
  'BoundBrowserError',
  'ExtensionLinkTokens',
  'SESSION_VIEW_KEYS',
  'SESSION_VIEW_MAX_TEXT',
  'SensitiveInputError',
  'StdioTransportHandler',
  'StreamableHttpTransportHandler',
  'ToolExecutionError',
  'UnknownToolError',
  'browseOptionsFromEnv',
  'callBrowseTool',
  'closePageWithinDeadline',
  'createBoundBrowserBacking',
  'createBoundBrowserRuntime',
  'createBrowseRuntime',
  'createExtensionLink',
  'createServer',
  'createSessionView',
  'currentEnvironmentId',
  'currentLiveRetention',
  'dispatchLiveExtensionWrite',
  'environmentPartitionSegment',
  'fieldBasics',
  'focusedElement',
  'formFieldFacts',
  'isCaptureSuppressed',
  'isSessionViewAction',
  'livePage',
  'partitionProfilesDirectory',
  'readBrowseSettings',
  'readSensitiveInputPolicy',
  'redactLinkTokens',
  'runWithOwner',
  'runWithSensitiveInput',
  'shutdownBrowseRuntime',
] as const;

const EXPECTED_STUB_EXPORTS = [
  'SkipTestError',
  'chromium',
  'defineConfig',
  'devices',
  'expect',
  'firefox',
  'getCollectedSuite',
  'initCollector',
  'mergeExpects',
  'mergeTests',
  'peekCollectedSuite',
  'request',
  'resetCollector',
  'selectors',
  'splitUseConfig',
  'test',
  'webkit',
] as const;

const PROCESS_EVENTS = [
  'SIGINT',
  'SIGTERM',
  'SIGHUP',
  'exit',
  'beforeExit',
  'uncaughtException',
  'unhandledRejection',
] as const;

const EXPECTED_EXT_ENTRIES = [
  'background.js',
  'content.js',
  'pickerGuard.js',
  'offscreen.js',
  'popup.js',
  'recorder.js',
] as const;

const EXPECTED_EXT_HTML = ['popup.html', 'offscreen.html', 'recorder.html'] as const;

const FORBIDDEN_EXT_SPECIFIER_RE =
  /(?:^|[^a-zA-Z0-9_])(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](?<spec1>[^'"]+)['"]|\brequire\s*\(\s*['"](?<spec2>[^'"]+)['"]\s*\)|\bimport\s*\(\s*['"](?<spec3>[^'"]+)['"]\s*\)/gu;

const FORBIDDEN_EXT_MODULES = new Set([
  'playwright',
  'playwright-core',
  '@playwright/test',
  'cloakbrowser',
  '@agimon-ai/po-core',
]);

type BuiltMainModule = typeof import('../../src/index.js');

function assertBuiltArtifactsExist(): void {
  const required = [MAIN_ESM, MAIN_CJS, STUB_ESM, STUB_CJS, join(EXT_DIR, 'manifest.json')];
  const missing = required.filter((file) => !existsSync(file));
  if (missing.length > 0) {
    throw new Error(
      `Missing built @agimon-ai/po-browse-tool artifacts. Run "pnpm --filter @agimon-ai/po-browse-tool build" first. Missing: ${missing.join(', ')}`,
    );
  }
}

async function getAvailablePort(): Promise<number> {
  const server = createHttpServer();
  return new Promise<number>((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to resolve ephemeral port'));
        return;
      }
      server.close((error) => (error ? reject(error) : resolvePort((address as AddressInfo).port)));
    });
  });
}

async function collectJsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectJsFiles(full)));
    } else if (entry.name.endsWith('.js') || entry.name.endsWith('.mjs') || entry.name.endsWith('.cjs')) {
      results.push(full);
    }
  }
  return results;
}

describe('clean-consumer compatibility fixtures (dist/)', () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  // Exercise conditional exports outside the workspace, with only declared runtime dependencies.
  async function stageConsumer(dir: string): Promise<void> {
    const modules = join(dir, 'node_modules');
    const target = join(modules, '@agimon-ai/po-browse-tool');
    await mkdir(target, { recursive: true });
    const manifest = await readFile(join(PACKAGE_DIR, 'package.json'), 'utf8');
    await writeFile(join(target, 'package.json'), manifest);
    await cp(DIST_DIR, join(target, 'dist'), { recursive: true });
    const { dependencies, peerDependencies } = JSON.parse(manifest) as {
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
    };
    for (const name of Object.keys({ ...dependencies, ...peerDependencies })) {
      const link = join(modules, name);
      await mkdir(dirname(link), { recursive: true });
      await symlink(join(PACKAGE_DIR, 'node_modules', name), link, 'junction');
    }
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('declares package.json exports that resolve to built ESM and CJS files', async () => {
    assertBuiltArtifactsExist();
    const pkg = JSON.parse(await readFile(join(PACKAGE_DIR, 'package.json'), 'utf8')) as {
      exports: Record<string, { import?: string; require?: string } | string>;
    };

    for (const [subpath, entry] of [
      ['.', pkg.exports['.']],
      ['./stubs/playwright-test', pkg.exports['./stubs/playwright-test']],
    ] as const) {
      expect(entry, `Missing export for ${subpath}`).toBeTypeOf('object');
      if (typeof entry === 'object' && entry !== null) {
        expect(existsSync(join(PACKAGE_DIR, entry.import ?? '')), `Missing import target for ${subpath}`).toBe(true);
        expect(existsSync(join(PACKAGE_DIR, entry.require ?? '')), `Missing require target for ${subpath}`).toBe(true);
      }
    }
  });

  it('loads built ESM exports and runs createBrowseRuntime synchronously from an external cwd', async () => {
    assertBuiltArtifactsExist();
    const consumerDir = await makeTempDir('browse-compat-esm-');
    await stageConsumer(consumerDir);
    const script = [
      "import * as main from '@agimon-ai/po-browse-tool';",
      "import * as stub from '@agimon-ai/po-browse-tool/stubs/playwright-test';",
      `import { join } from 'node:path';`,
      `const runtime = main.createBrowseRuntime({ profilesDirectory: join(${JSON.stringify(consumerDir)}, 'profiles'), workspaceRoot: ${JSON.stringify(consumerDir)}, env: { OTEL_SDK_DISABLED: 'true' } });`,
      `const isPromise = typeof runtime?.then === 'function';`,
      `const toolCount = Object.keys(runtime.tools ?? {}).length;`,
      `const disposePromise = runtime.dispose();`,
      `const disposeIsPromise = typeof disposePromise?.then === 'function';`,
      `await disposePromise;`,
      `console.log(JSON.stringify({ mainKeys: Object.keys(main).sort(), stubKeys: Object.keys(stub).sort(), isPromise, toolCount, disposeIsPromise }));`,
    ].join('\n');

    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: consumerDir,
      timeout: 30_000,
    });
    const parsed = JSON.parse(stdout.trim()) as {
      mainKeys: string[];
      stubKeys: string[];
      isPromise: boolean;
      toolCount: number;
      disposeIsPromise: boolean;
    };

    expect(parsed.mainKeys).toEqual(expect.arrayContaining([...EXPECTED_MAIN_EXPORTS]));
    expect(parsed.stubKeys).toEqual(expect.arrayContaining([...EXPECTED_STUB_EXPORTS]));
    expect(parsed.isPromise).toBe(false);
    expect(parsed.disposeIsPromise).toBe(true);
    expect(parsed.toolCount).toBeGreaterThanOrEqual(46);
  });

  it('loads built CJS exports via require() and runs createBrowseRuntime synchronously from an external cwd', async () => {
    assertBuiltArtifactsExist();
    const consumerDir = await makeTempDir('browse-compat-cjs-');
    await stageConsumer(consumerDir);
    const script = [
      "const main = require('@agimon-ai/po-browse-tool');",
      "const stub = require('@agimon-ai/po-browse-tool/stubs/playwright-test');",
      `const path = require('node:path');`,
      `(async () => {`,
      `  const runtime = main.createBrowseRuntime({ profilesDirectory: path.join(${JSON.stringify(consumerDir)}, 'profiles'), workspaceRoot: ${JSON.stringify(consumerDir)}, env: { OTEL_SDK_DISABLED: 'true' } });`,
      `  const isPromise = typeof runtime?.then === 'function';`,
      `  const toolCount = Object.keys(runtime.tools ?? {}).length;`,
      `  const disposePromise = runtime.dispose();`,
      `  const disposeIsPromise = typeof disposePromise?.then === 'function';`,
      `  await disposePromise;`,
      `  console.log(JSON.stringify({ mainKeys: Object.keys(main).sort(), stubKeys: Object.keys(stub).sort(), isPromise, toolCount, disposeIsPromise }));`,
      `})().catch((err) => { console.error(err); process.exit(1); });`,
    ].join('\n');

    // Older Node 20 releases cannot require ESM. Exercise that constraint on newer runtimes too.
    const flags = process.allowedNodeEnvironmentFlags.has('--no-experimental-require-module')
      ? ['--no-experimental-require-module']
      : [];
    const { stdout } = await execFileAsync(process.execPath, [...flags, '-e', script], {
      cwd: consumerDir,
      timeout: 30_000,
    });
    const parsed = JSON.parse(stdout.trim()) as {
      mainKeys: string[];
      stubKeys: string[];
      isPromise: boolean;
      toolCount: number;
      disposeIsPromise: boolean;
    };

    expect(parsed.mainKeys).toEqual(expect.arrayContaining([...EXPECTED_MAIN_EXPORTS]));
    expect(parsed.stubKeys).toEqual(expect.arrayContaining([...EXPECTED_STUB_EXPORTS]));
    expect(parsed.isPromise).toBe(false);
    expect(parsed.disposeIsPromise).toBe(true);
    expect(parsed.toolCount).toBeGreaterThanOrEqual(46);
  });

  it('preserves process listener cleanliness, runWithOwner isolation, SensitiveInputPolicy, and rejection shapes', async () => {
    assertBuiltArtifactsExist();
    const root = await makeTempDir('browse-compat-shapes-');
    const mod = (await import(pathToFileURL(MAIN_ESM).href)) as BuiltMainModule;

    const beforeListeners = Object.fromEntries(PROCESS_EVENTS.map((ev) => [ev, process.listenerCount(ev)]));
    const runtime = mod.createBrowseRuntime({
      profilesDirectory: join(root, 'profiles'),
      workspaceRoot: root,
      env: { OTEL_SDK_DISABLED: 'true' },
    });
    try {
      expect(typeof (runtime as unknown as { then?: unknown }).then).toBe('undefined');
      for (const ev of PROCESS_EVENTS) {
        expect(process.listenerCount(ev), `Unexpected listener leak on ${ev}`).toBe(beforeListeners[ev]);
      }

      for (const [name, tool] of Object.entries(runtime.tools)) {
        expect(tool.getDefinition().name).toBe(name);
      }

      // callBrowseTool validation rejection shape is a plain Error with message.
      const clickTool = runtime.tools['browser_click'];
      expect(clickTool).toBeDefined();
      await expect(mod.callBrowseTool(clickTool, {})).rejects.toThrow(/Validation failed for "browser_click"/);

      // runWithOwner sync validation errors & async rejection/isolation.
      expect(() => mod.runWithOwner(undefined, () => undefined, undefined, root)).toThrow(/owner/i);
      expect(() => mod.runWithOwner('compat-owner', () => undefined, undefined, 'relative/path')).toThrow(/absolute/i);

      const sentinel = new Error('owner_async_rejection');
      await expect(
        mod.runWithOwner('compat-owner', async () => {
          throw sentinel;
        }),
      ).rejects.toBe(sentinel);

      const [envA, envB] = await Promise.all([
        mod.runWithOwner(
          'owner-a',
          async () => {
            await Promise.resolve();
            return { env: mod.currentEnvironmentId(), retention: mod.currentLiveRetention() };
          },
          undefined,
          undefined,
          false,
          'ephemeral',
          'env-a',
        ),
        mod.runWithOwner(
          'owner-b',
          async () => {
            await Promise.resolve();
            return { env: mod.currentEnvironmentId(), retention: mod.currentLiveRetention() };
          },
          undefined,
          undefined,
          false,
          'record',
          'env-b',
        ),
      ]);
      expect(envA).toEqual({ env: 'env-a', retention: 'ephemeral' });
      expect(envB).toEqual({ env: 'env-b', retention: 'record' });

      // SensitiveInputPolicy contract & rejection shape.
      expect(mod.isCaptureSuppressed('compat-page')).toBe(false);
      expect(mod.readSensitiveInputPolicy()).toBeUndefined();
      const abortController = new AbortController();
      abortController.abort();
      const policy = {
        allowedOrigins: ['https://login.example.com'],
        generation: 1,
        currentGeneration: () => 2,
        signal: abortController.signal,
        resolveSecret: async () => 'secret-value',
        readEnv: () => undefined,
        onResolved: () => undefined,
      };
      await expect(
        mod.runWithSensitiveInput(policy, async () => {
          expect(mod.readSensitiveInputPolicy()).toBe(policy);
          throw new mod.SensitiveInputError({ message: 'sensitive_rejected' });
        }),
      ).rejects.toBeInstanceOf(mod.SensitiveInputError);
      expect(mod.readSensitiveInputPolicy()).toBeUndefined();

      // Exported MCP error classes retain Error shape and names.
      const unknownErr = new mod.UnknownToolError({ toolName: 'missing_tool', availableTools: ['browser_click'] });
      expect(unknownErr).toBeInstanceOf(Error);
      expect(unknownErr.name).toBe('UnknownToolError');
      expect(unknownErr.code).toBe('UNKNOWN_TOOL');
      expect(unknownErr.availableTools).toEqual(['browser_click']);
      const execErr = new mod.ToolExecutionError({ toolName: 'failed_tool', detail: 'boom' });
      expect(execErr).toBeInstanceOf(Error);
      expect(execErr.name).toBe('ToolExecutionError');
      expect(execErr.code).toBe('TOOL_EXECUTION_ERROR');
      expect(execErr.toolName).toBe('failed_tool');
    } finally {
      await mod.shutdownBrowseRuntime(runtime);
    }
  });

  it('serves standalone Streamable HTTP MCP transport from built dist/index.mjs', async () => {
    assertBuiltArtifactsExist();
    const mod = (await import(pathToFileURL(MAIN_ESM).href)) as BuiltMainModule;
    const port = await getAvailablePort();
    const handler = new mod.StreamableHttpTransportHandler(
      () => {
        const server = new Server({ name: 'compat-http-server', version: '1.0.0' }, { capabilities: { tools: {} } });
        server.setRequestHandler('tools/list', async () => ({
          tools: [{ name: 'compat_ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }],
        }));
        server.setRequestHandler('tools/call', async (request) => ({
          content: [{ type: 'text', text: JSON.stringify({ echoed: request.params.name }) }],
        }));
        return { server };
      },
      { host: '127.0.0.1', port },
    );

    const client = new Client(
      { name: 'compat-http-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));

    await handler.start();
    try {
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      expect(health.status).toBe(200);
      await client.connect(transport);
      const list = await client.listTools();
      expect(list.tools.map((t) => t.name)).toContain('compat_ping');
      const call = await client.callTool({ name: 'compat_ping', arguments: {} });
      expect(call.content).toContainEqual({ type: 'text', text: JSON.stringify({ echoed: 'compat_ping' }) });
    } finally {
      await client.close();
      await transport.close();
      await handler.stop();
    }
  });

  it('serves standalone stdio MCP transport from built dist/index.mjs in an isolated child process', async () => {
    assertBuiltArtifactsExist();
    const dir = await makeTempDir('browse-compat-stdio-');
    const serverScript = join(dir, 'stdio-server.mjs');
    const mcpServerUrl = pathToFileURL(
      join(PACKAGE_DIR, 'node_modules/@modelcontextprotocol/server/dist/index.mjs'),
    ).href;

    await writeFile(
      serverScript,
      [
        `import { StdioTransportHandler } from ${JSON.stringify(pathToFileURL(MAIN_ESM).href)};`,
        `import { Server } from ${JSON.stringify(mcpServerUrl)};`,
        `const handler = new StdioTransportHandler(() => {`,
        `  const server = new Server({ name: 'compat-stdio-server', version: '1.0.0' }, { capabilities: { tools: {} } });`,
        `  server.setRequestHandler('tools/list', async () => ({`,
        `    tools: [{ name: 'stdio_ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }],`,
        `  }));`,
        `  server.setRequestHandler('tools/call', async (request) => ({`,
        `    content: [{ type: 'text', text: JSON.stringify({ echoed: request.params.name }) }],`,
        `  }));`,
        `  return server;`,
        `});`,
        `await handler.start();`,
        `process.stdin.once('end', () => { void handler.stop(); });`,
      ].join('\n'),
      'utf8',
    );

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverScript],
      cwd: PACKAGE_DIR,
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'compat-stdio-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );

    try {
      await client.connect(transport);
      const list = await client.listTools();
      expect(list.tools.map((t) => t.name)).toContain('stdio_ping');
      const call = await client.callTool({ name: 'stdio_ping', arguments: {} });
      expect(call.content).toContainEqual({ type: 'text', text: JSON.stringify({ echoed: 'stdio_ping' }) });
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it('keeps the MV3 extension build isolated from Node built-ins, Playwright, and po-core', async () => {
    assertBuiltArtifactsExist();
    const manifest = JSON.parse(await readFile(join(EXT_DIR, 'manifest.json'), 'utf8')) as {
      manifest_version: number;
      background?: { service_worker?: string };
      action?: { default_popup?: string };
      content_scripts?: Array<{ js?: string[] }>;
    };

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.background?.service_worker).toBe('background.js');
    expect(manifest.action?.default_popup).toBe('popup.html');

    for (const entry of EXPECTED_EXT_ENTRIES) {
      expect(existsSync(join(EXT_DIR, entry)), `Missing extension entry: ${entry}`).toBe(true);
    }
    for (const html of EXPECTED_EXT_HTML) {
      expect(existsSync(join(EXT_DIR, html)), `Missing extension HTML: ${html}`).toBe(true);
    }
    for (const script of manifest.content_scripts ?? []) {
      for (const jsFile of script.js ?? []) {
        // Manifest and executeScript entries are classic scripts, unlike the module service worker.
        const code = await readFile(join(EXT_DIR, jsFile), 'utf8');
        expect(() => new Script(code, { filename: jsFile }), jsFile).not.toThrow();
      }
    }

    const jsFiles = await collectJsFiles(EXT_DIR);
    expect(jsFiles.length).toBeGreaterThanOrEqual(EXPECTED_EXT_ENTRIES.length);

    const violations: string[] = [];
    for (const file of jsFiles) {
      const code = await readFile(file, 'utf8');
      FORBIDDEN_EXT_SPECIFIER_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = FORBIDDEN_EXT_SPECIFIER_RE.exec(code)) !== null) {
        const spec = match.groups?.spec1 ?? match.groups?.spec2 ?? match.groups?.spec3 ?? '';
        if (spec.startsWith('node:') || FORBIDDEN_EXT_MODULES.has(spec)) {
          violations.push(`${file}: forbidden dependency "${spec}"`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
