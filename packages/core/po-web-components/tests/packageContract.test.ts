import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  name: string;
  exports: Record<string, unknown>;
  files: string[];
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
};
const project = JSON.parse(fs.readFileSync(path.join(root, 'project.json'), 'utf8')) as { sourceTemplate: string };

describe('package contract', () => {
  it('exposes one subpath per export module plus the stylesheet and themes', () => {
    const modules = fs
      .readdirSync(path.join(root, 'src', 'exports'))
      .map((file) => (file === 'index.ts' ? '.' : `./${file.replace(/\.ts$/, '')}`))
      .sort();
    const subpaths = Object.keys(manifest.exports)
      .filter(
        (key) =>
          ![
            './package.json',
            './styles.css',
            './mcp.css',
            './themes/*.json',
            './locales/vi.json',
            './locales/zh-CN.json',
          ].includes(key),
      )
      .sort();
    expect(subpaths).toEqual(modules);
    expect(manifest.exports['./mcpAppHost']).toEqual({
      types: './dist/mcpAppHost.d.mts',
      import: './dist/mcpAppHost.mjs',
      require: './dist/mcpAppHost.cjs',
    });
    expect(manifest.exports['./styles.css']).toBe('./styles/tokens.css');
    expect(fs.existsSync(path.join(root, 'styles', 'tokens.css'))).toBe(true);
    expect(manifest.exports['./mcp.css']).toBe('./styles/mcp.css');
  });

  it('bundles the fonts in styles.css but keeps them out of the single-file MCP app stylesheet', () => {
    const read = (file: string) => fs.readFileSync(path.join(root, 'styles', file), 'utf8');
    expect(read('tokens.css')).toContain('@fontsource-variable/ibm-plex-sans');
    for (const file of ['mcp.css', 'theme.css']) expect(read(file), file).not.toContain('@fontsource');
  });

  it('ships the stylesheet and themes, keeps React a peer, and names its template', () => {
    expect(manifest.name).toBe('@agimon-ai/po-web-components');
    expect(manifest.files).toEqual(expect.arrayContaining(['dist', 'styles', 'themes', 'llms.txt']));
    expect(Object.keys(manifest.peerDependencies)).toEqual(['@agimon-ai/po-core', 'react', 'react-dom']);
    expect(manifest.dependencies.react).toBeUndefined();
    expect(project.sourceTemplate).toBe('web-components');
  });

  it('ships mermaid, pdfjs and lucide itself instead of making every install download them', () => {
    const notice = fs.readFileSync(path.join(root, 'NOTICE'), 'utf8');
    for (const name of ['lucide-react', 'mermaid', 'pdfjs-dist']) {
      expect(manifest.dependencies[name], name).toBeUndefined();
      expect(notice, name).toContain(`${name} ${manifest.devDependencies[name]} `);
    }
  });

  it('ships the license of everything inside the minified mermaid build', () => {
    const vendor = path.join(root, 'dist', 'vendor');
    for (const name of ['lucide', 'mermaid', 'pdfjs'])
      expect(fs.existsSync(path.join(vendor, name, 'LICENSE')), name).toBe(true);
    expect(fs.readFileSync(path.join(vendor, 'mermaid', 'THIRD_PARTY_NOTICES'), 'utf8')).toContain('MIT License');
    const licenses = fs.readFileSync(path.join(vendor, 'mermaid', 'THIRD_PARTY_LICENSES'), 'utf8');
    // elkjs is the one with a source-offer condition.
    expect(licenses).toMatch(/^elkjs [\d.]+\nLicense: EPL-2\.0.*\nSource: https:/mu);
    expect(licenses).toContain('Eclipse Public License - v 2.0');
    for (const name of ['cytoscape', 'd3', 'dompurify', 'katex'])
      expect(licenses).toMatch(new RegExp(`^${name} \\d`, 'mu'));
  });

  it('publishes every JSON theme the registry loads', () => {
    const files = fs.readdirSync(path.join(root, 'themes')).filter((file) => file.endsWith('.json'));
    expect(files.sort()).toEqual(['po-nord-dark.json', 'po-one-light.json']);
  });

  it('keeps the stylesheet defaults equal to the shipped light theme', () => {
    const css = fs.readFileSync(path.join(root, 'styles', 'theme.css'), 'utf8');
    const light = JSON.parse(fs.readFileSync(path.join(root, 'themes', 'po-one-light.json'), 'utf8')) as {
      tokens: Record<string, string>;
    };
    for (const [token, value] of Object.entries(light.tokens)) {
      expect(css, token).toContain(`--po-${token}: ${value};`);
    }
  });
});
