import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { BROWSE_TOOL_WORKSPACE_ROOT_ENV, resolveWorkspaceRoot } from '../../src/utils/workspaceRoot';
describe('workspaceRoot', () => {
  it('uses an explicit workspace root before cwd discovery', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'browse-tool-root-'));
    const nested = mkdtempSync(path.join(tmpdir(), 'browse-tool-other-'));

    expect(resolveWorkspaceRoot({ startPath: nested, argv: ['--workspace-root', root], env: {} }, path)).toBe(root);
  });

  it('uses workspace root from env before cwd discovery', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'browse-tool-env-root-'));
    const nested = mkdtempSync(path.join(tmpdir(), 'browse-tool-env-other-'));

    expect(
      resolveWorkspaceRoot(
        {
          startPath: nested,
          env: { [BROWSE_TOOL_WORKSPACE_ROOT_ENV]: root },
        },
        path,
      ),
    ).toBe(root);
  });

  it('walks up from cwd to the nearest workspace marker', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'browse-tool-marker-root-'));
    const nested = path.join(root, 'packages', 'mcp', 'browse-tool');
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');

    expect(resolveWorkspaceRoot({ startPath: nested, env: {}, fs: { existsSync } }, path)).toBe(root);
  });
});
