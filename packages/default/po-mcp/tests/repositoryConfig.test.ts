import fs from 'node:fs';

interface PackageManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const PACKAGE_MANIFEST_PATH = new URL('../package.json', import.meta.url);

describe('package MCP configuration', () => {
  it('keeps architectural review outside the MCP proxy dependency boundary', () => {
    const manifest = JSON.parse(fs.readFileSync(PACKAGE_MANIFEST_PATH, 'utf8')) as PackageManifest;
    const dependencies = {
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.optionalDependencies,
      ...manifest.peerDependencies,
    };

    expect(dependencies).toHaveProperty('@agimon-ai/po-mcp-proxy', 'workspace:*');
    expect(dependencies).not.toHaveProperty('@agimon-ai/mcp-proxy');
    expect(dependencies).not.toHaveProperty('@agiflowai/architect-mcp');
    expect(dependencies).not.toHaveProperty('@agimon-ai/vibe-lint');
  });
});
