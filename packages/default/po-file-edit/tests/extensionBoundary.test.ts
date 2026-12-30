import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
async function readSource(relativePath: string): Promise<string> {
  return readFile(path.join(packageDirectory, relativePath), 'utf8').catch(() => '');
}

describe('file-edit native ownership boundaries', () => {
  it('mounts one native activity and execution-boundary tracker, without a Pi export', async () => {
    const manifest = JSON.parse(await readSource('package.json'));
    const implementation = await readSource('src/services/fileEditSession/index.ts');
    const server = await readSource('generated/server.ts');
    expect(manifest.pi).toBeUndefined();
    expect(manifest.exports['./extensions/pi']).toBeUndefined();
    expect(server).toContain('hookToolExecutionStart');
    expect(server).toContain('hookToolExecutionEnd');
    expect(implementation).toContain("event: 'tool_execution_start'");
    expect(implementation).toContain("event: 'tool_execution_end'");
    expect(implementation).not.toMatch(/tool_call|tool_result|ExtensionContext|tui\//u);
    expect(await readSource('src/extensions/workspaces/sessions/(backend)/_lib/piRoot.ts')).toBe('');
  });
  it('keeps file links and viewers without publishing an edited-files rail', async () => {
    const frontend = 'src/extensions/workspaces/sessions/(frontend)';
    for (const platform of ['web', 'native']) {
      expect(await readSource(`${frontend}/activity-group/files.${platform}.ts`)).toBe('');
      expect(await readSource(`${frontend}/fill/Files.activity.files.${platform}.tsx`)).toBe('');
      expect(await readSource(`${frontend}/file-links/files.${platform}.ts`)).toContain('defineFileLinks');
    }
    expect(await readSource(`${frontend}/_components/FilePanel.tsx`)).toContain('export function fileTab');
    expect(await readSource(`${frontend}/file-links/_components/FilePreviewPanel.tsx`)).toContain(
      'export function filePreviewTab',
    );
  });
  it('keeps child session environment ownership in core', async () => {
    // The session key rules sit in editPathNames, which both hosts' paths share.
    const names = await readSource('src/services/editPathNames/index.ts');
    const paths = await readSource('src/services/fileEditPaths/sync.ts');
    expect(names).toMatch(/@agimon-ai\/po-session\/childProcess/u);
    expect(paths).toContain("from '../editPathNames'");
    expect(`${names}${paths}`).not.toMatch(/@agimon-ai\/po-team\/env/u);
  });
});
