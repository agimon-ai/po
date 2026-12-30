import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bundleCockpitWeb } from '@agimon-ai/po-cli/webBuilder';
import { mountStylePaths } from '@agimon-ai/po-host-node/webCompositions';
import { afterEach, describe, expect, it } from 'vitest';

const workflowRoot = fileURLToPath(new URL('../../../../../layers/automation/po-workflow', import.meta.url));
const planRoot = fileURLToPath(new URL('../../../../modes/po-plan', import.meta.url));
const voiceRoot = fileURLToPath(new URL('../../../../modes/po-voice', import.meta.url));
const teamRoot = fileURLToPath(new URL('../../../../../layers/agent/po-team', import.meta.url));
const securityPackageRoot = fileURLToPath(new URL('../../../../core/po-web-security', import.meta.url));
const securitySingletonFixtureRoot = fileURLToPath(new URL('../fixtures/security-singleton-plugin', import.meta.url));

function bundledJsHas(assetsDir: string, needle: string): boolean {
  return fs
    .readdirSync(path.join(assetsDir, 'assets'))
    .filter((name) => name.endsWith('.js'))
    .some((name) => fs.readFileSync(path.join(assetsDir, 'assets', name), 'utf8').includes(needle));
}

function filesBelow(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    return entry.isDirectory() ? filesBelow(entryPath) : [entryPath];
  });
}
/** Every JavaScript file the composition emitted, joined. */
function compositionJs(pluginsDir: string): string {
  return filesBelow(pluginsDir)
    .filter((file) => file.endsWith('.js'))
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');
}

/** The built stylesheet: plugin utility classes prove the plugin dirs were scanned. */
function bundledCssHas(assetsDir: string, needle: string): boolean {
  return fs
    .readdirSync(path.join(assetsDir, 'assets'))
    .filter((name) => name.endsWith('.css'))
    .some((name) => fs.readFileSync(path.join(assetsDir, 'assets', name), 'utf8').includes(needle));
}

let cleanups: Array<() => void> = [];

/** A package root with only a manifest, for the failure paths the sync must survive. */
function brokenPackage(manifest: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `po-web-${String(manifest.name)}-`));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest));
  return root;
}

interface InstalledSecuritySingletonPlugin {
  pluginRoot: string;
  physicalSecurityRoot: string;
  publicSecurityRoot: string;
}

/** Reproduces an installed plugin resolving its own physical security package copy. */
function installedSecuritySingletonPlugin(): InstalledSecuritySingletonPlugin {
  const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-security-singleton-'));
  cleanups.push(() => fs.rmSync(pluginRoot, { recursive: true, force: true }));
  fs.cpSync(securitySingletonFixtureRoot, pluginRoot, { recursive: true });

  const sourceManifestPath = path.join(securityPackageRoot, 'package.json');
  const sourceManifest = JSON.parse(fs.readFileSync(sourceManifestPath, 'utf8')) as {
    version?: unknown;
    exports?: Record<string, unknown>;
  };
  if (typeof sourceManifest.version !== 'string') throw new Error('The security fixture needs a package version.');
  const physicalSecurityRoot = path.join(
    pluginRoot,
    'node_modules',
    '.pnpm',
    `@agimon-ai+po-web-security@${sourceManifest.version}`,
    'node_modules',
    '@agimon-ai',
    'po-web-security',
  );
  fs.mkdirSync(physicalSecurityRoot, { recursive: true });
  fs.copyFileSync(sourceManifestPath, path.join(physicalSecurityRoot, 'package.json'));
  fs.cpSync(path.join(securityPackageRoot, 'dist'), path.join(physicalSecurityRoot, 'dist'), { recursive: true });

  const wrapperPath = path.join(physicalSecurityRoot, 'dist', 'browser-probe.mjs');
  fs.writeFileSync(
    wrapperPath,
    "globalThis['__po_physical_security_copy__'] = true;\nexport * from './browser.mjs';\n",
  );
  const browserExport = sourceManifest.exports?.['./browser'];
  if (typeof browserExport !== 'object' || browserExport === null || Array.isArray(browserExport)) {
    throw new Error('The security fixture needs the ./browser export.');
  }
  (browserExport as Record<string, unknown>).import = './dist/browser-probe.mjs';
  fs.writeFileSync(path.join(physicalSecurityRoot, 'package.json'), `${JSON.stringify(sourceManifest, null, 2)}\n`);

  const publicSecurityRoot = path.join(pluginRoot, 'node_modules', '@agimon-ai', 'po-web-security');
  fs.mkdirSync(path.dirname(publicSecurityRoot), { recursive: true });
  fs.symlinkSync(physicalSecurityRoot, publicSecurityRoot, 'dir');
  return { pluginRoot, physicalSecurityRoot, publicSecurityRoot };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe('the sync-time cockpit bundler', () => {
  it('bundles the shell with an installed browser plugin', { timeout: 120_000 }, async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-bundle-'));
    cleanups.push(() => fs.rmSync(outDir, { recursive: true, force: true }));
    const notices: string[] = [];

    // Two broken packages ride along: one with a malformed block, one whose
    // entry file is missing. A user can install anything, so each is a notice
    // and the bundle still builds from the rest.
    const malformed = brokenPackage({
      name: 'malformed',
      poWeb: { scopes: ['session'], pluginId: 'Bad Case', client: './web/index.ts' },
    });
    const entryless = brokenPackage({
      name: 'entryless',
      poWeb: { scopes: ['session'], pluginId: 'entryless', client: './web/index.ts' },
    });

    // The real thing: Vite compiles the host shell plus po-workflow's
    // shipped web source, discovered from its poWeb manifest alone.
    const result = await bundleCockpitWeb({
      hostRoot: fileURLToPath(new URL('../..', import.meta.url)),
      pluginRoots: [teamRoot, malformed, workflowRoot, entryless, planRoot],
      outDir,
      onNotice: (message) => notices.push(message),
    });
    // po-plan proves the metadata-only plugin shape: no tab, no channel,
    // just a mode declaration compiled into the bundle. No manifest
    // names a registrationOrder, so the install order is the plugin ids.
    expect(result.pluginIds).toEqual(['plan', 'subagents', 'workflows']);
    expect(notices.filter((message) => message.includes('skipped'))).toEqual([
      expect.stringMatching(/malformed.*skipped: .*kebab-case/),
      expect.stringMatching(/entryless.*skipped: .*client\.entry/),
    ]);
    expect(fs.existsSync(path.join(result.assetsDir, 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(result.assetsDir, 'webPlugins.server.json'))).toBe(false);

    const compositionScript = compositionJs(result.pluginsDir);
    expect(fs.readFileSync(path.join(result.pluginsDir, 'index.html'), 'utf8')).not.toContain('<script');
    expect(compositionScript).toContain('PoWebPluginRuntime');
    expect(compositionScript).toContain('No runs yet');
    expect(compositionScript).not.toContain('__po_physical_security_copy__');
    const clientManifest = JSON.parse(fs.readFileSync(path.join(result.pluginsDir, 'manifest.json'), 'utf8')) as Record<
      string,
      { file?: string; isEntry?: boolean }
    >;
    // One ES-module entry per slot, each keeping its webPlugin export.
    const slotEntries = Object.values(clientManifest).filter((record) => record.isEntry === true);
    expect(slotEntries.map((record) => record.file ?? '').sort((a, b) => a.localeCompare(b))).toEqual([
      expect.stringMatching(/^slots\/plan\.[0-9a-f]+-[\w-]+\.js$/),
      expect.stringMatching(/^slots\/subagents\.[0-9a-f]+-[\w-]+\.js$/),
      expect.stringMatching(/^slots\/workflows\.[0-9a-f]+-[\w-]+\.js$/),
    ]);
    const workflowsEntry = fs.readFileSync(
      path.join(result.pluginsDir, slotEntries.find((record) => record.file?.includes('workflows'))!.file!),
      'utf8',
    );
    // Every shared-module facade lands in one chunk the slots import.
    const facadeChunks = filesBelow(path.join(result.pluginsDir, 'chunks')).filter((file) =>
      fs.readFileSync(file, 'utf8').includes('globalThis.PoWebPluginRuntime'),
    );
    expect(facadeChunks.map((file) => path.basename(file))).toEqual([expect.stringMatching(/^po-web-runtime-/)]);
    expect(workflowsEntry).toMatch(/export\s*\{[^}]*\bas webPlugin\b[^}]*\}|export\s*\{[^}]*\bwebPlugin\b[^}]*\}/);
    // The roots file beside the bundle is what the dev server reads to serve
    // the same composition with hot reload.
    expect(JSON.parse(fs.readFileSync(path.join(outDir, 'pluginRoots.json'), 'utf8'))).toEqual([
      teamRoot,
      malformed,
      workflowRoot,
      entryless,
      planRoot,
    ]);
    // Plugins ship once, in the composition: the shell carries only the host's own
    // plugins, so a plugin's code and emitted assets are not duplicated into it.
    expect(bundledJsHas(result.assetsDir, 'This session has no workflow run')).toBe(false);
    expect(bundledJsHas(result.assetsDir, 'Start an agent run to get help with your work.')).toBe(false);
    expect(compositionScript).toContain('This session has no workflow run');
    expect(compositionScript).toContain('workflow-dock-empty');
    expect(compositionScript).toContain('dockFaces');
    // Compile all plugin utilities together so later base rules cannot override variants.
    expect(bundledCssHas(result.pluginsDir, '.\\@2xl\\:grid-cols-2')).toBe(true);
    expect(result.pluginStyles).toEqual(Object.fromEntries(result.plugins.map(({ slot }) => [slot, result.baseStyle])));
    expect(result.baseStyle).toMatch(/^assets\/base-[\w-]+\.css$/);
    const build = {
      key: 'k',
      webDirectory: '',
      pluginsDirectory: '',
      plugins: result.plugins,
      pluginStyles: result.pluginStyles,
      baseStyle: result.baseStyle,
    };
    const workflows = result.plugins.find((plugin) => plugin.pluginId === 'workflows')!;
    expect(mountStylePaths(build, [workflows.slot])).toEqual(
      [...workflows.css, result.baseStyle].map((style) => `/${style}`),
    );
    const slots = result.plugins.map(({ slot }) => slot);
    const expectedStyles = [...new Set([...result.plugins.flatMap(({ css }) => css), result.baseStyle])].map(
      (style) => `/${style}`,
    );
    expect(mountStylePaths(build, slots)).toEqual(expectedStyles);
    expect(mountStylePaths(build, [])).toEqual([`/${result.baseStyle}`]);
    // Every slot's closure starts at its entry, and every emitted script or asset belongs to some slot.
    for (const plugin of result.plugins) {
      expect(plugin.files).toContain(plugin.entry);
      expect(plugin.files).toContain(result.baseStyle);
    }
    const attributed = new Set(result.plugins.flatMap((plugin) => [...plugin.files, ...plugin.css]));
    const styleFiles = new Set([...Object.values(result.pluginStyles), result.baseStyle]);
    const unattributed = filesBelow(result.pluginsDir)
      .map((file) => path.relative(result.pluginsDir, file).split(path.sep).join('/'))
      .filter(
        (file) => !['index.html', 'manifest.json'].includes(file) && !styleFiles.has(file) && !attributed.has(file),
      );
    expect(unattributed).toEqual([]);
  });

  it('resolves an installed plugin to the host sealed transport singleton', { timeout: 120_000 }, async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-security-bundle-'));
    cleanups.push(() => fs.rmSync(outDir, { recursive: true, force: true }));
    const installed = installedSecuritySingletonPlugin();

    expect(fs.realpathSync(installed.publicSecurityRoot)).toBe(fs.realpathSync(installed.physicalSecurityRoot));
    expect(fs.realpathSync(installed.physicalSecurityRoot)).not.toBe(fs.realpathSync(securityPackageRoot));

    const result = await bundleCockpitWeb({
      hostRoot: fileURLToPath(new URL('../..', import.meta.url)),
      pluginRoots: [installed.pluginRoot],
      outDir,
    });

    expect(result.pluginIds).toContain('security-singleton-probe');
    const compositionScript = compositionJs(result.pluginsDir);
    expect(compositionScript).toContain('security-singleton-probe');
    expect(compositionScript).not.toContain('__po_physical_security_copy__');
    expect(compositionScript).not.toContain('@agimon-ai/po-web-security/browser');
  });

  it('keeps a plugin worker runtime and its emitted assets inside the composition', { timeout: 120_000 }, async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-voice-bundle-'));
    cleanups.push(() => fs.rmSync(outDir, { recursive: true, force: true }));

    const result = await bundleCockpitWeb({
      hostRoot: fileURLToPath(new URL('../..', import.meta.url)),
      pluginRoots: [voiceRoot],
      outDir,
    });
    const pluginFiles = filesBelow(result.pluginsDir);
    const pluginJavaScriptFiles = pluginFiles.filter((file) => file.endsWith('.js') || file.endsWith('.mjs'));
    const bundledJavaScript = pluginJavaScriptFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
    const compositionScript = compositionJs(result.pluginsDir);

    expect(result.pluginIds).toEqual(['voice']);
    expect(bundledJavaScript).toContain('onnxruntime');
    expect(bundledJavaScript).not.toContain('PoWebPluginRuntime.onnxruntime');
    expect(pluginJavaScriptFiles.length).toBeGreaterThan(1);
    expect(pluginFiles.some((file) => file.endsWith('.onnx'))).toBe(true);
    // The VAD model ships once, beside the composition script that references it.
    expect(filesBelow(result.assetsDir).some((file) => file.endsWith('.onnx'))).toBe(false);
    expect(pluginFiles.some((file) => file.endsWith('.css'))).toBe(true);
    expect(compositionScript).toContain('assets/');
    // ES modules resolve their emitted assets against their own URL.
    expect(compositionScript).toContain('import.meta.url');
    expect(compositionScript).not.toContain('{}.url');
    expect(compositionScript).not.toContain('new URL(`/assets/');
    expect(compositionScript).not.toContain('../models/silero_vad_v6.2.1.onnx');
    // The worker, the onnxruntime chunks, and the VAD model all fall inside the voice slot's closure.
    const voice = result.plugins.find((plugin) => plugin.pluginId === 'voice')!;
    const voiceFiles = new Set([...voice.files, ...voice.css]);
    const styleFiles = new Set([...Object.values(result.pluginStyles), result.baseStyle]);
    const emitted = pluginFiles
      .map((file) => path.relative(result.pluginsDir, file).split(path.sep).join('/'))
      .filter((file) => !['index.html', 'manifest.json'].includes(file) && !styleFiles.has(file));
    expect(emitted.filter((file) => !voiceFiles.has(file))).toEqual([]);
  });
});
