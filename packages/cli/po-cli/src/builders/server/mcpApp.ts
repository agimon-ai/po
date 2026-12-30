import { createStandardFileSystem } from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { Hex } from 'effect/encoding';

import { cliHost, path, pathToFileURL } from '../../bin/hostBootstrap';

const getFs = () =>
  createStandardFileSystem(cliHost.files(), BACKGROUND_CONTEXT, {
    resolvePath: (base, target) => path.resolve(base, target),
  });

const resolveModule = (specifier: string, parent: string | URL): string =>
  cliHost.moduleLoader.resolve(specifier, typeof parent === 'string' ? pathToFileURL(parent) : parent);

/** The built MCP App HTML, its digest, and the files it was built from. */
export interface McpAppBundle {
  readonly file: string;
  readonly sha256: string;
  readonly inputs: readonly { readonly path: string; readonly sha256: string }[];
}

export interface McpAppSource {
  readonly file: string;
  readonly widgets: readonly string[];
}

/** Resolve generator-owned inputs before looking up an immutable build. */
export async function mcpAppInputs(componentsRoot?: string): Promise<string[]> {
  const root =
    componentsRoot ??
    path.dirname(resolveModule('@agimon-ai/po-web-components/package.json', new URL(import.meta.url)));
  const reactParent = path.join(root, 'package.json');
  const fonts = mcpAppFonts(root);
  const inputs = new Set<string>([import.meta.filename, ...fonts]);
  for (const css of fonts) {
    for (const match of ((await getFs().readFile(css, 'utf8')) as string).matchAll(
      /url\(['"]?([^)'" ]+\.woff2)['"]?\)/gu,
    ))
      inputs.add(path.resolve(path.dirname(css), match[1]!));
  }
  for (const directory of [
    path.join(root, 'dist'),
    path.join(root, 'styles'),
    path.dirname(resolveModule('react/package.json', reactParent)),
    path.dirname(resolveModule('react-dom/package.json', reactParent)),
    path.dirname(resolveModule('tailwindcss/package.json', new URL(import.meta.url))),
  ]) {
    for (const file of await getFs().readdir(directory, { recursive: true })) {
      if (typeof file === 'string' && /\.(?:[cm]?js|css|json)$/u.test(file)) inputs.add(path.join(directory, file));
    }
  }
  inputs.add(path.join(root, 'package.json'));
  return [...inputs].sort();
}

function mcpAppFonts(componentsRoot: string): string[] {
  const parent = path.join(componentsRoot, 'package.json');
  return ['@fontsource-variable/ibm-plex-sans/index.css', '@fontsource-variable/jetbrains-mono/index.css'].map((font) =>
    resolveModule(font, parent),
  );
}

/** Composes the installed packages' browser registries. No tool names or presentation policies live here. */
export async function bundleMcpApp(
  sources: readonly McpAppSource[],
  outputDirectory: string,
): Promise<McpAppBundle | undefined> {
  if (sources.length === 0) return undefined;
  const names = new Set<string>();
  for (const source of sources) {
    for (const name of source.widgets) {
      if (names.has(name)) throw new Error(`Duplicate MCP widget '${name}'`);
      names.add(name);
    }
  }
  const runtimeParent = new URL(import.meta.url);
  const componentsRoot = path.dirname(resolveModule('@agimon-ai/po-web-components/package.json', runtimeParent));
  const componentsManifest = JSON.parse(
    (await getFs().readFile(path.join(componentsRoot, 'package.json'), 'utf8')) as string,
  ) as {
    exports: Record<string, { import: string }>;
  };
  const appEntry = path.resolve(componentsRoot, componentsManifest.exports['./mcpWidget']!.import);
  const reactParent = path.join(componentsRoot, 'package.json');
  const directory = path.join(outputDirectory, 'ui');
  const fs = getFs();
  await fs.mkdir(directory, { recursive: true });
  const outputRoot = await fs.realpath(outputDirectory);
  const entry = path.join(directory, 'entry.js');
  const css = path.join(directory, 'app.css');
  const relative = (file: string): string => file.split(path.sep).join('/');
  await fs.writeFile(
    entry,
    [
      `import { mountMcpApp } from ${JSON.stringify(relative(appEntry))};`,
      ...mcpAppFonts(componentsRoot).map((font) => `import ${JSON.stringify(relative(font))};`),
      "import './app.css';",
      ...sources.map(
        (source, index) => `import { widgets as widgets${index} } from ${JSON.stringify(relative(source.file))};`,
      ),
      'const widgets = Object.create(null);',
      ...sources.flatMap((source, index) =>
        source.widgets.map((name) => `widgets[${JSON.stringify(name)}] = widgets${index}[${JSON.stringify(name)}];`),
      ),
      'void mountMcpApp(widgets);',
      '',
    ].join('\n'),
  );
  await fs.writeFile(
    css,
    [
      `@import ${JSON.stringify(relative(resolveModule('tailwindcss/index.css', runtimeParent)))};`,
      `@import ${JSON.stringify(relative(path.join(componentsRoot, 'styles/mcp.css')))};`,
      `@source ${JSON.stringify(relative(path.join(componentsRoot, 'dist')))};`,
      ...sources.map((source) => `@source ${JSON.stringify(relative(source.file))};`),
      'body { font-family: var(--font-sans, "IBM Plex Sans Variable", system-ui, sans-serif); }',
      'code, pre, kbd, samp { font-family: var(--font-mono, "JetBrains Mono Variable", monospace); }',
      '',
    ].join('\n'),
  );
  const inputs = new Set<string>([...(await mcpAppInputs(componentsRoot)), appEntry]);
  for (const root of [
    path.join(componentsRoot, 'styles'),
    path.dirname(resolveModule('tailwindcss/package.json', runtimeParent)),
  ]) {
    for (const file of await fs.readdir(root, { recursive: true })) {
      if (typeof file === 'string' && file.endsWith('.css')) inputs.add(path.join(root, file));
    }
  }
  const { build } = await import('vite');
  const { default: tailwindcss } = await import('@tailwindcss/vite');
  const built = await build({
    configFile: false,
    envDir: false,
    root: directory,
    logLevel: 'warn',
    // Library builds leave this React branch intact unless it is replaced explicitly.
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    plugins: [
      tailwindcss(),
      {
        name: 'po-mcp-inputs',
        async generateBundle() {
          for (const id of this.getModuleIds()) {
            const file = id.split('?')[0]!;
            if (file.includes('\0') || !path.isAbsolute(file)) continue;
            let resolved: string;
            try {
              if (!(await fs.stat(file)).isFile()) continue;
              resolved = await fs.realpath(file);
            } catch (error) {
              if ((error as { code?: string }).code === 'ENOENT') continue;
              throw error;
            }
            const withinOutput = path.relative(outputRoot, resolved);
            if (withinOutput !== '' && !withinOutput.startsWith('..') && !path.isAbsolute(withinOutput)) continue;
            inputs.add(resolved);
          }
        },
      },
    ],
    resolve: {
      alias: [
        { find: /^@agimon-ai\/po-web-components$/u, replacement: appEntry },
        ...['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client'].map(
          (specifier) => ({
            find: new RegExp(`^${specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'u'),
            replacement: resolveModule(specifier, reactParent),
          }),
        ),
      ],
    },
    build: {
      write: false,
      emptyOutDir: false,
      sourcemap: false,
      cssCodeSplit: false,
      // Vite library mode always inlines assets, regardless of this limit.
      assetsInlineLimit: Infinity,
      lib: { entry, formats: ['iife'], name: 'PoMcpApp', fileName: 'app', cssFileName: 'app' },
    },
  });
  const bundles = Array.isArray(built) ? built : [built];
  const output = bundles.flatMap((bundle) => ('output' in bundle ? bundle.output : []));
  const scripts = output.filter((item) => item.type === 'chunk');
  const styles = output.filter((item) => item.type === 'asset').filter((item) => item.fileName.endsWith('.css'));
  if (
    scripts.length !== 1 ||
    scripts[0]!.imports.some((file) => file !== scripts[0]!.fileName) ||
    scripts[0]!.dynamicImports.length ||
    output.length !== scripts.length + styles.length
  )
    throw new Error(
      `The composed MCP app must contain one self-contained script and inline CSS only: ${output.map((item) => item.fileName).join(', ')}; imports: ${scripts.flatMap((item) => [...item.imports, ...item.dynamicImports]).join(', ')}`,
    );
  const script = scripts[0]!.code.replace(/<\/script/giu, '<\\/script');
  const style = styles
    .map((item) => (typeof item.source === 'string' ? item.source : new TextDecoder().decode(item.source)))
    .join('\n')
    .replace(/<\/style/giu, '<\\/style');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Po tools</title><style>${style}</style></head><body><div id="root"></div><script>${script}</script></body></html>`;
  await fs.writeFile(path.join(directory, 'index.html'), html);
  // Only immutable HTML is served. The generated imports remain useful for diagnosing a sync build.
  const encoder = new TextEncoder();
  const sha256Hex = (value: string | Uint8Array): string => {
    const digest = cliHost.hostCrypto.sha256Sync?.(typeof value === 'string' ? encoder.encode(value) : value);
    if (!digest) throw new Error('SHA-256 is unavailable.');
    return Hex.encode(digest);
  };
  return {
    file: './ui/index.html',
    sha256: sha256Hex(html),
    inputs: await Promise.all(
      [...inputs].sort().map(async (file) => ({
        path: file,
        sha256: sha256Hex(await fs.readFile(file)),
      })),
    ),
  };
}
