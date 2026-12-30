// The static plugin composition the Worker build writes for po-web's self-host runtime.
import { describe, expect, it } from 'vitest';

import { COMPOSITIONS_FILE, PLUGINS_PATH, staticCompositions } from '../scripts/buildPlugins.mjs';

const plugin = (slot: string, css: string[] = []) => ({
  pluginId: slot.split('.')[0]!,
  slot,
  packageDir: `/packages/${slot}`,
  isHost: false,
  entry: `slots/${slot}.js`,
  files: [`slots/${slot}.js`, 'chunks/shared.js', 'assets/base.css'],
  css,
});
const build = {
  plugins: [plugin('mcp.1', ['assets/mcp.css']), plugin('skill.2')],
  pluginStyles: { 'mcp.1': 'assets/base.css', 'skill.2': 'assets/base.css' },
  baseStyle: 'assets/base.css',
};

describe('static plugin composition', () => {
  it('names every slot at every scope, below the Worker plugin path', () => {
    const compositions = staticCompositions(build, new Set(['artifacts']));
    expect(Object.keys(compositions)).toEqual(['host', 'workspace', 'session']);
    expect(compositions.session).toEqual({
      id: compositions.host.id,
      scope: 'session',
      revision: 1,
      manifestUrl: `${PLUGINS_PATH}/${COMPOSITIONS_FILE}`,
      rawAssetBaseUrl: '/plugins',
      verifiedAssetBaseUrl: '/plugins',
      pluginEntries: [
        ['mcp.1', '/slots/mcp.1.js'],
        ['skill.2', '/slots/skill.2.js'],
      ],
      assetPaths: ['/slots/mcp.1.js', '/chunks/shared.js', '/assets/base.css', '/assets/mcp.css', '/slots/skill.2.js'],
      stylePaths: ['/assets/mcp.css', '/assets/base.css'],
      channels: ['artifacts'],
      plugins: ['mcp.1', 'skill.2'],
    });
    expect(compositions.workspace.scope).toBe('workspace');
  });

  it('records package ownership with each slot closure, styles and channels', () => {
    const manifests = new Map([
      [build.plugins[0]!.packageDir, { name: '@agimon-ai/po-mcp', poWeb: { channels: ['artifacts'] } }],
      [build.plugins[1]!.packageDir, { name: '@agimon-ai/po-skill' }],
    ]);
    const owned = staticCompositions(build, ['artifacts'], manifests);
    expect(owned.host.slotOwnership).toEqual({
      'mcp.1': {
        packageName: '@agimon-ai/po-mcp',
        assetPaths: ['/slots/mcp.1.js', '/chunks/shared.js', '/assets/base.css', '/assets/mcp.css'],
        stylePaths: ['/assets/mcp.css', '/assets/base.css'],
        channels: ['artifacts'],
      },
      'skill.2': {
        packageName: '@agimon-ai/po-skill',
        assetPaths: ['/slots/skill.2.js', '/chunks/shared.js', '/assets/base.css'],
        stylePaths: ['/assets/base.css'],
        channels: [],
      },
    });
    expect(owned.workspace.slotOwnership).toEqual(owned.host.slotOwnership);
    expect(owned.session.slotOwnership).toEqual(owned.host.slotOwnership);
    expect(owned.host.id).not.toBe(staticCompositions(build, ['artifacts']).host.id);
    expect(staticCompositions(build, []).host).not.toHaveProperty('slotOwnership');
  });

  it('changes its id exactly when the built files do', () => {
    const id = staticCompositions(build, []).host.id;
    expect(staticCompositions({ ...build }, ['other']).host.id).toBe(id);
    const rebuilt = { ...build, plugins: [plugin('mcp.1'), plugin('skill.3')] };
    expect(staticCompositions(rebuilt, []).host.id).not.toBe(id);
  });
});
