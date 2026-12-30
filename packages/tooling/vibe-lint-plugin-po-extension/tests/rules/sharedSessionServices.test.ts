import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { noModuleMutableState, sharedSessionServices } from '../../src/rules/sharedSessionServices.js';

const SESSION_ROOT = 'src/extensions/workspaces/sessions/(backend)/root.server.ts';

describe('shared-session-services', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-shared-session-services-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function check(relativePath: string, source: string): string | null {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return sharedSessionServices.check?.(filePath, root) ?? null;
  }

  it('checks services imported by a session root and warns on module state', () => {
    const service = 'src/services/demo/index.ts';
    check(
      service,
      "import { chromium } from 'playwright'; const sessions = new Map(); export const open = () => chromium.launch();",
    );
    expect(check(SESSION_ROOT, "import { open } from '../../../../services/demo';")).toContain('chromium.launch');
    expect(noModuleMutableState.check?.(path.join(root, service), root)).toContain('sessions');
    check(service, 'export function open() { const sessions = new Map(); }');
    expect(noModuleMutableState.check?.(path.join(root, service), root)).toBeNull();
  });

  it('reports heavy values a session creates for itself', () => {
    const message = check(
      SESSION_ROOT,
      [
        "import { chromium } from 'playwright';",
        "import { createServer } from 'vite';",
        "import { createWarmStoryRenderer as warm } from '@agimon-ai/po-style-system-tooling';",
        'export default async () => {',
        '  await chromium.launch();',
        '  await createServer({});',
        '  warm({});',
        '};',
      ].join('\n'),
    );
    expect(message).toContain('chromium.launch (line 5)');
    expect(message).toContain('createServer (line 6)');
    expect(message).toContain('warm (line 7)');
  });

  it('accepts heavy values created inside resources.acquire', () => {
    expect(
      check(
        SESSION_ROOT,
        [
          "import { createStoryBrowser } from '@agimon-ai/po-style-system-tooling';",
          "import { createNodeTelemetry } from '@agimon-ai/po-logsink/telemetry/node';",
          'export default async ({ resources, context }) => {',
          "  await resources.acquire('browser', () => createStoryBrowser(), (b) => b.dispose());",
          "  await context.resources.acquire(['telemetry', 'po'], () => createNodeTelemetry({}), (t) => t.shutdown());",
          '};',
        ].join('\n'),
      ),
    ).toBeNull();
  });

  it('ignores light exports, type imports and files outside a session backend', () => {
    const lightSource = [
      "import { build, type UserConfig } from 'vite';",
      "import type { Browser } from 'playwright';",
      'export default async (config: UserConfig, browser?: Browser) => build(config);',
    ].join('\n');
    expect(check(SESSION_ROOT, lightSource)).toBeNull();
    const heavySource = "import { createServer } from 'vite';\nexport default () => createServer({});";
    expect(check('src/extensions/(backend)/root.server.ts', heavySource)).toBeNull();
    expect(check('src/extensions/workspaces/sessions/(frontend)/view.tsx', heavySource)).toBeNull();
    expect(check('src/services/devServer/index.ts', heavySource)).toBeNull();
  });
});
