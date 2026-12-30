import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { poEdgePortable, isHostCapabilityModule, isNodeOnlyPackage } from '../../src/rules/edgePortable.js';

describe('po-edge-portable', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-portable-'));
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-demo' }));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, source: string): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return filePath;
  }

  function check(filePath: string): string | null {
    return poEdgePortable.check?.(filePath, root) ?? null;
  }

  describe('host-capability modules', () => {
    it('bans node: and bare host modules and their subpaths', () => {
      for (const specifier of [
        'node:fs',
        'node:fs/promises',
        'node:os',
        'node:child_process',
        'node:http',
        'node:https',
        'node:net',
        'node:sqlite',
        'node:worker_threads',
        'node:readline',
        'node:module',
        'fs',
        'fs/promises',
        'os',
        'child_process',
      ])
        expect(isHostCapabilityModule(specifier), specifier).toBe(true);
    });

    it('allows pure modules and unrelated packages', () => {
      for (const specifier of [
        'node:path',
        'node:crypto',
        'node:buffer',
        'node:util',
        'node:url',
        'node:events',
        'node:stream',
        'node:timers',
        'path',
        'sqlite',
        'fs-extra',
        '@agimon-ai/po-core',
      ])
        expect(isHostCapabilityModule(specifier), specifier).toBe(false);
    });
  });

  describe('value imports', () => {
    it('reports value imports, re-exports, dynamic imports, and require calls', () => {
      const file = write(
        'src/services/store/index.ts',
        [
          "import * as fs from 'node:fs';",
          "import { readFile } from 'fs/promises';",
          "export { spawn } from 'node:child_process';",
          "const os = await import('node:os');",
          "const net = require('net');",
          "import * as path from 'node:path';",
        ].join('\n'),
      );
      const message = check(file);
      expect(message).toContain('child_process');
      expect(message).toContain('fs/promises');
      expect(message).toContain('net');
      expect(message).toContain('node:fs');
      expect(message).toContain('node:os');
      expect(message).toContain('node:path');
      expect(message).toContain('PO_FS_CONTRACT');
      expect(message).toContain('PO_SHELL_CONTRACT');
      expect(message).toContain('Path.Path');
      expect(message).toContain('HostRuntime.homeDirectory');
    });

    it.each(['packages/core/demo', 'layers/demo/pkg', 'internal/apps/desktop'])(
      'checks %s from the workspace root',
      (folder) => {
        for (const extension of ['js', 'jsx', 'mjs', 'cjs', 'cts', 'mts', 'ts', 'tsx']) {
          const file = write(
            `${folder}/src/index.${extension}`,
            `export * from 'path/posix'; module.require('crypto');`,
          );
          expect(check(file)).toContain('path/posix');
          expect(check(file)).toContain('crypto');
        }
      },
    );

    it('detects ambient fallbacks but not injected bindings, property names, or types', () => {
      const source = `type Env = typeof process.env;
        interface Runner { process(): void; }
        const options = { process: 1 };
        function run(process: {env: Env}) { return process.env; }
        const spawn = () => options.process;`;
      expect(check(write('src/run.ts', source))).toBeNull();
      expect(check(write('src/run.ts', source + 'const env = admitted ?? process.env;'))).toContain('process');
      expect(check(write('src/helpers.mjs', `const home = globalThis['process']?.env.HOME;`))).toContain('process');
      const destructured = `const { process: host } = (globalThis as { process: unknown });`;
      expect(check(write('src/helpers.ts', destructured))).toContain('process');
      expect(check(write('src/helpers.js', `globalThis.Buffer.from(__dirname)`))).toContain('Buffer, __dirname');
    });

    it('requires host bindings for platform packages and subpaths, not similarly named packages', () => {
      for (const name of [
        '@effect/platform-node/NodePath',
        'electron/main',
        '@modelcontextprotocol/server/stdio',
        'ws',
      ]) {
        expect(check(write('src/host.ts', `const platform = await import('${name}')`))).toContain(name);
      }
      expect(check(write('src/host.ts', `import 'ws-extra'; import type { App } from 'electron';`))).toBeNull();
      expect(check(write('src/bin/main.ts', `import 'electron';`))).toBeNull();
    });

    it('reports side-effect imports', () => {
      const file = write('src/services/store/index.ts', "import 'node:fs';");
      expect(check(file)).toContain('node:fs');
    });

    it('allows type-only imports and re-exports', () => {
      const file = write(
        'src/services/store/index.ts',
        [
          "import type { Stats } from 'node:fs';",
          "import { type Dirent } from 'node:fs';",
          "export type { ChildProcess } from 'node:child_process';",
          'export const ready = true;',
        ].join('\n'),
      );
      expect(check(file)).toBeNull();
    });

    it('ignores files outside src and non-source files', () => {
      expect(check(write('scripts/build.ts', "import * as fs from 'node:fs';"))).toBeNull();
      expect(check(write('tsdown.config.ts', "import * as fs from 'node:fs';"))).toBeNull();
      expect(check(write('src/types/node.d.ts', "import * as fs from 'node:fs';"))).toBeNull();
    });

    it('does not allow portable entrypoints to re-export Node-only sync shims', () => {
      write('src/sync.ts', `export * from 'node:fs';`);
      expect(check(write('src/index.ts', `export * from './sync.js';`))).toContain('Node-only shim');
      expect(check(write('src/index.ts', `export type { Stats } from './sync.js';`))).toBeNull();
    });

    it('checks sync shims reached transitively from edge modules, respecting edge overrides', () => {
      const shim = write('src/store/sync.ts', "export * from 'node:fs';");
      write('src/store/index.ts', "export * from './sync.js';");
      write('src/main.edge.ts', "export * from './store';");
      expect(check(shim)).toContain('node:fs');
      write('src/store/index.edge.ts', 'export const portable = true;');
      expect(check(shim)).toBeNull();
    });
    it('allows a base module that has an .edge sibling', () => {
      const base = write('src/services/store/backend.ts', "import * as fs from 'node:fs';\nexport const read = 1;");
      write('src/services/store/backend.edge.ts', 'export const read = 2;');
      expect(check(base)).toBeNull();
    });

    it('allows dir/index.ts when dir/index.edge.ts sits beside it, across ts and tsx', () => {
      const base = write('src/services/store/index.tsx', "import * as fs from 'node:fs';\nexport const read = 1;");
      write('src/services/store/index.edge.ts', 'export const read = 2;');
      expect(check(base)).toBeNull();
    });

    it('reports host modules imported by the .edge module itself', () => {
      write('src/services/store/backend.ts', 'export const read = 1;');
      const edge = write(
        'src/services/store/backend.edge.ts',
        "import * as fs from 'node:fs';\nexport const read = 2;",
      );
      expect(check(edge)).toContain('node:fs');
    });

    it('checks web code but allows src/testing, tests, test files, and deprecated sync shims', () => {
      const source = "import * as fs from 'node:fs';";
      expect(check(write('src/web/server.ts', source))).toContain('node:fs');
      expect(check(write('src/testing/fixtures.ts', source))).toBeNull();
      expect(check(write('src/services/store/tests/helper.ts', source))).toBeNull();
      expect(check(write('src/services/store/store.test.ts', source))).toBeNull();
      expect(check(write('src/services/store/sync.ts', source))).toBeNull();
    });

    it('allows the named po-core Node-only modules and nothing beside them', () => {
      write('package.json', JSON.stringify({ name: '@agimon-ai/po-core' }));
      const source = "import * as fs from 'node:fs';";
      for (const allowed of [
        'src/server/headlessServer.ts',
        'src/services/chatgptLogin/index.ts',
        'src/services/nodeModelDependencies/index.ts',
      ])
        expect(check(write(allowed, source)), allowed).toBeNull();
      expect(check(write('src/server/headlessServerHelpers.ts', source))).toContain('node:fs');
      expect(check(write('src/services/sessionStore/index.ts', source))).toContain('node:fs');
      // Drivers moved to po-host-node are no longer exceptions in po-core.
      expect(check(write('src/services/runtimeEnvironment/index.ts', source))).toContain('node:fs');
      expect(check(write('src/services/runtimePackages/index.ts', source))).toContain('node:fs');
      expect(check(write('src/services/sqliteSessionStorage/index.ts', source))).toContain('node:fs');
      // The Pi extension host moved to po-pi-extension, which owns its exception now.
      expect(check(write('src/services/piExtensionHost/index.ts', source))).toContain('node:fs');
      write('package.json', JSON.stringify({ name: '@agimon-ai/po-pi-extension' }));
      expect(check(write('src/services/piExtensionHost/index.ts', source))).toBeNull();
    });

    it.each(['durableRequestReceipts', 'sessionWorkspaceMove'])('allows Node-only %s only in po-session', (service) => {
      const source = "import * as fs from 'node:fs';";
      const file = write(`src/services/${service}/index.ts`, source);
      write('package.json', JSON.stringify({ name: '@agimon-ai/po-core' }));
      expect(check(file)).toContain('node:fs');
      write('package.json', JSON.stringify({ name: '@agimon-ai/po-session' }));
      expect(check(file)).toBeNull();
      expect(check(write('src/exports/index.ts', source))).toContain('node:fs');
    });

    it('requires the edge sibling for session attachments', () => {
      write('package.json', JSON.stringify({ name: '@agimon-ai/po-session' }));
      const file = write('src/services/sessionAttachments/index.ts', "import * as fs from 'node:fs';");
      expect(check(file)).toContain('node:fs');
      write('src/services/sessionAttachments/index.edge.ts', 'export {};');
      expect(check(file)).toBeNull();
    });

    it('keeps the po-core allowlist scoped to po-core', () => {
      const file = write('src/server/headlessServer.ts', "import * as fs from 'node:fs';");
      expect(check(file)).toContain('node:fs');
    });

    it('allows the named po-web-security bundle signer only in that package', () => {
      const source = "import * as fs from 'node:fs';";
      expect(check(write('src/services/bundleSigner/other.ts', source))).toContain('node:fs');
      write('package.json', JSON.stringify({ name: '@agimon-ai/po-web-security' }));
      expect(check(write('src/services/bundleSigner/other.ts', source))).toBeNull();
      expect(check(write('src/services/deviceSignature/index.ts', source))).toContain('node:fs');
    });
  });

  describe('Node-only packages', () => {
    it('matches the edge build banned packages and their subpaths', () => {
      expect(isNodeOnlyPackage('@earendil-works/pi-coding-agent')).toBe(true);
      expect(isNodeOnlyPackage('@earendil-works/pi-coding-agent/dist/utils')).toBe(true);
      expect(isNodeOnlyPackage('@agimon-ai/po-host-node')).toBe(true);
      expect(isNodeOnlyPackage('@agimon-ai/po-mesh/rosterPeerLink')).toBe(false);
      expect(isNodeOnlyPackage('@agimon-ai/po-web-security/nodeSealedChannel')).toBe(true);
      expect(isNodeOnlyPackage('@agimon-ai/po-agent')).toBe(false);
      expect(isNodeOnlyPackage('@agimon-ai/po-agent/env')).toBe(false);
      expect(isNodeOnlyPackage('@earendil-works/pi-coding-agent-extra')).toBe(false);
      expect(isNodeOnlyPackage('@agimon-ai/po-host-node')).toBe(true);
      expect(isNodeOnlyPackage('@agimon-ai/po-provider/piRuntime')).toBe(true);
      expect(isNodeOnlyPackage('@agimon-ai/po-provider/wire')).toBe(false);
      expect(isNodeOnlyPackage('@agimon-ai/po-provider/codex')).toBe(true);
      expect(isNodeOnlyPackage('@agimon-ai/po-persist')).toBe(false);
      expect(isNodeOnlyPackage('@agimon-ai/po-provider')).toBe(false);
    });

    it('bans po-host-node in po-persist and Node modules in po-agent now that their drivers live in po-host-node', () => {
      const sqlite = "import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';";
      write('package.json', JSON.stringify({ name: '@agimon-ai/po-persist' }));
      for (const file of [
        'src/services/sqliteStorage/index.ts',
        'src/services/sqliteNode/index.ts',
        'src/exports/sqliteNode.ts',
      ])
        expect(check(write(file, sqlite)), file).toContain('Node-only package @agimon-ai/po-host-node');
      write('package.json', JSON.stringify({ name: '@agimon-ai/po-agent' }));
      for (const file of ['src/services/envNode/index.ts', 'src/services/harness/index.ts'])
        expect(check(write(file, "import * as fs from 'node:fs';")), file).toContain('node:fs');
    });

    it('reports a value import and allows type-only imports', () => {
      const value = write(
        'src/services/images/index.ts',
        "import { resizeImage } from '@earendil-works/pi-coding-agent';",
      );
      expect(check(value)).toContain('Node-only package @earendil-works/pi-coding-agent');
      const typeOnly = write(
        'src/services/messages/index.ts',
        "import type { SessionEntry } from '@earendil-works/pi-coding-agent';\nexport const ready = true;",
      );
      expect(check(typeOnly)).toBeNull();
    });

    it('allows a base module with an .edge sibling and the named po-core machine API', () => {
      const base = write(
        'src/services/images/index.ts',
        "import { resizeImage } from '@earendil-works/pi-coding-agent';\nexport const fit = 1;",
      );
      write('src/services/images/index.edge.ts', 'export const fit = 2;');
      expect(check(base)).toBeNull();
      write('package.json', JSON.stringify({ name: '@agimon-ai/po-core' }));
      const machineApi = write(
        'src/server/machineApi.ts',
        "import { ModelRuntime } from '@earendil-works/pi-coding-agent';",
      );
      expect(check(machineApi)).toBeNull();
      const providerRuntime = write(
        'src/server/providerRuntime.ts',
        "import { ModelRuntime } from '@earendil-works/pi-coding-agent';",
      );
      expect(check(providerRuntime)).toBeNull();
    });
  });

  describe('.edge export surface', () => {
    it('requires a base sibling', () => {
      const edge = write('src/services/store/backend.edge.ts', 'export const read = 1;');
      expect(check(edge)).toContain('has no base sibling');
    });

    it('accepts a matching value, type, and default surface', () => {
      write(
        'src/services/store/backend.ts',
        [
          "import * as fs from 'node:fs';",
          'export interface Store { read(): string }',
          'export type Mode = "a";',
          'export const { read, write } = { read: 1, write: 2 };',
          'export function open() {}',
          'const local = 1;',
          'export { local as alias };',
          'export default open;',
        ].join('\n'),
      );
      const edge = write(
        'src/services/store/backend.edge.tsx',
        [
          'export type Store = { read(): string };',
          'export interface Mode {}',
          'export const read = 1;',
          'export const write = 2;',
          'export class open {}',
          'export const alias = 1;',
          'export default function edgeOpen() {}',
        ].join('\n'),
      );
      expect(check(edge)).toBeNull();
    });

    it('reports missing and extra exports, including default', () => {
      write('src/services/store/backend.ts', 'export const read = 1;\nexport type Store = {};\nexport default read;');
      const edge = write('src/services/store/backend.edge.ts', 'export const read = 1;\nexport const extraEdge = 2;');
      const message = check(edge);
      expect(message).toContain('missing Store, default');
      expect(message).toContain('extra extraEdge');
    });

    it('rejects replacing a runtime export with a type of the same name', () => {
      write('src/adapter.ts', 'export const open = 1;');
      const edge = write('src/adapter.edge.ts', `export { type open } from './types';`);
      expect(check(edge)).toContain('value/type mismatch open');
    });

    it('compares star re-exports by specifier', () => {
      write('src/services/store/backend.ts', "export * from './shared';");
      const edge = write('src/services/store/backend.edge.ts', "export * from './shared.edge';");
      expect(check(edge)).toContain("missing * from './shared'");
    });

    it('reports export surface drift when checking the base file with an .edge twin', () => {
      const base = write('src/services/store/backend.ts', 'export const read = 1;\nexport const added = 2;');
      write('src/services/store/backend.edge.ts', 'export const read = 1;');
      expect(check(base)).toContain('missing added');
    });
  });
});
