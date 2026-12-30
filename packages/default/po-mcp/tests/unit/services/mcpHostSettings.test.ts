import fs from 'node:fs';
import os from 'node:os';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMcpHostSettings, MCP_SETTINGS_FILE } from '../../../src/services/mcpHostSettings';
import { path } from '../../hostPath';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-mcp-settings-'));
  directories.push(directory);
  const filePath = path.join(directory, MCP_SETTINGS_FILE);
  const settings = createMcpHostSettings(path, () => createNodePlatform().env(directory));
  return { filePath, settings };
}

describe('MCP host settings', () => {
  it('reads off when the file is missing, saves while keeping other keys, and tells listeners', async () => {
    const { filePath, settings } = fixture();
    expect(await settings.load(filePath)).toBe(false);
    fs.writeFileSync(filePath, JSON.stringify({ other: 1 }));
    const listener = vi.fn();
    settings.onChange(listener);
    await settings.setAutoApprove(filePath, true);
    expect(settings.autoApprove()).toBe(true);
    expect(listener).toHaveBeenCalledOnce();
    expect(JSON.parse(fs.readFileSync(filePath, 'utf8'))).toEqual({ other: 1, autoApproveDestructiveTools: true });
    expect(await settings.load(filePath)).toBe(true);
  });

  it('loads a saved flag once per path', async () => {
    const { filePath, settings } = fixture();
    fs.writeFileSync(filePath, JSON.stringify({ autoApproveDestructiveTools: true }));
    expect(await settings.load(filePath)).toBe(true);
    fs.writeFileSync(filePath, JSON.stringify({ autoApproveDestructiveTools: false }));
    expect(await settings.load(filePath)).toBe(true);
  });

  it('refuses a malformed file without overwriting it, and retries on the next load', async () => {
    const { filePath, settings } = fixture();
    fs.writeFileSync(filePath, '{ nope');
    await expect(settings.load(filePath)).rejects.toThrow('not valid JSON');
    await expect(settings.setAutoApprove(filePath, true)).rejects.toThrow('not valid JSON');
    expect(fs.readFileSync(filePath, 'utf8')).toBe('{ nope');
    fs.writeFileSync(filePath, '[]');
    await expect(settings.load(filePath)).rejects.toThrow('JSON object');
    fs.writeFileSync(filePath, JSON.stringify({ autoApproveDestructiveTools: true }));
    expect(await settings.load(filePath)).toBe(true);
  });

  it('needs the host filesystem', async () => {
    const settings = createMcpHostSettings(path, () => undefined);
    await expect(settings.load('/nowhere/mcp-settings.json')).rejects.toThrow('host filesystem');
    expect(settings.autoApprove()).toBe(false);
  });
});
