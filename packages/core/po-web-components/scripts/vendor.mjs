// Ships the few files the package needs from mermaid, pdfjs-dist and lucide-react in
// dist/vendor, so installing it does not download their source maps and duplicate builds.
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'tsdown';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);

/** Output specifiers, relative to the one-level-deep modules (lib, components, icons) that import them. */
const VENDORED = {
  mermaid: () => '../vendor/mermaid/mermaid.esm.min.mjs',
  'pdfjs-dist/webpack.mjs': () => '../vendor/pdfjs/webpack.mjs',
  'lucide-react': (extension) => `../vendor/lucide/lucide${extension}`,
};

/** Points the vendored packages at dist/vendor instead of bundling or importing them. */
export function vendoredPackages(extension) {
  return {
    name: 'po-vendored-packages',
    resolveId: {
      order: 'pre',
      handler(id) {
        const target = VENDORED[id];
        return target === undefined ? undefined : { id: target(extension), external: true };
      },
    },
  };
}

function packageRoot(name) {
  let directory = dirname(require.resolve(name));
  while (!directory.endsWith(join('node_modules', name))) {
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Cannot find the package root of ${name}.`);
    directory = parent;
  }
  return directory;
}

/** The real directory `name` resolves to from a package's own directory, as Node looks it up. */
async function dependencyRoot(from, name) {
  for (let directory = from; ; directory = dirname(directory)) {
    try {
      return await realpath(dirname(join(directory, 'node_modules', name, 'package.json')));
    } catch {
      if (dirname(directory) === directory) throw new Error(`Cannot find ${name}, a dependency of ${from}.`);
    }
  }
}

/**
 * The license text and source of every package a prebuilt bundle may include. The bundle does not say which of its
 * dependencies it kept, so this lists them all.
 */
async function bundledLicenses(source) {
  const found = new Map();
  const visit = async (directory) => {
    const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
    for (const name of Object.keys(manifest.dependencies ?? {}).sort()) {
      if (name.startsWith('@types/')) continue;
      const dependency = await dependencyRoot(directory, name);
      const { version, license } = JSON.parse(await readFile(join(dependency, 'package.json'), 'utf8'));
      const id = `${name} ${version}`;
      if (found.has(id)) continue;
      const files = (await readdir(dependency))
        .filter((file) => /^(?:licen[cs]e|notice|copying)(?:[-.](?:md|txt|mpl))?$/iu.test(file))
        .sort();
      if (files.length === 0) throw new Error(`${id} ships in dist/vendor but has no license file to include.`);
      const texts = await Promise.all(files.map((file) => readFile(join(dependency, file), 'utf8')));
      found.set(
        id,
        [
          id,
          ...(license === undefined ? [] : [`License: ${license}`]),
          `Source: https://www.npmjs.com/package/${name}/v/${version}`,
          '',
          ...texts.map((text) => text.trim()),
        ].join('\n'),
      );
      await visit(dependency);
    }
  };
  await visit(await realpath(source));
  return [...found].sort(([left], [right]) => left.localeCompare(right)).map(([, text]) => text);
}

async function vendorMermaid(out) {
  const source = packageRoot('mermaid');
  const chunks = 'chunks/mermaid.esm.min';
  await mkdir(join(out, chunks), { recursive: true });
  await cp(join(source, 'dist/mermaid.esm.min.mjs'), join(out, 'mermaid.esm.min.mjs'));
  for (const file of await readdir(join(source, 'dist', chunks))) {
    if (file.endsWith('.mjs')) await cp(join(source, 'dist', chunks, file), join(out, chunks, file));
  }
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES']) await cp(join(source, file), join(out, file));
  const rule = `\n\n${'-'.repeat(80)}\n\n`;
  await writeFile(
    join(out, 'THIRD_PARTY_LICENSES'),
    `${['The minified files in this directory include code from these packages, unmodified.', ...(await bundledLicenses(source))].join(rule)}\n`,
  );
}

async function vendorPdfjs(out) {
  const source = packageRoot('pdfjs-dist');
  await mkdir(out, { recursive: true });
  for (const file of ['pdf.min.mjs', 'pdf.worker.min.mjs']) await cp(join(source, 'build', file), join(out, file));
  await cp(join(source, 'LICENSE'), join(out, 'LICENSE'));
  // The same worker setup as pdfjs-dist/webpack.mjs, over the minified files.
  await writeFile(
    join(out, 'webpack.mjs'),
    `import { GlobalWorkerOptions } from './pdf.min.mjs';

if (typeof window !== 'undefined' && 'Worker' in window) {
  GlobalWorkerOptions.workerPort = new Worker(new URL('./pdf.worker.min.mjs', import.meta.url), { type: 'module' });
}

export * from './pdf.min.mjs';
`,
  );
}

/** The lucide names src/icons/icons.ts re-exports; everything else in the icon set stays out. */
async function iconNames() {
  const source = await readFile(join(root, 'src/icons/icons.ts'), 'utf8');
  const list = /export \{([^}]*)\} from 'lucide-react';/u.exec(source)?.[1];
  if (list === undefined) throw new Error('src/icons/icons.ts no longer re-exports from lucide-react.');
  return [
    ...new Set(
      list
        .split(',')
        .map((entry) => entry.trim().split(/\s+as\s+/u)[0])
        .filter(Boolean),
    ),
  ].sort();
}

async function vendorLucide(out) {
  const names = await iconNames();
  await mkdir(out, { recursive: true });
  const temporary = await mkdtemp(join(root, '.vendor-'));
  try {
    const entry = join(temporary, 'lucide.js');
    await writeFile(entry, `export { ${names.join(', ')} } from 'lucide-react';\n`);
    await build({
      config: false,
      cwd: root,
      entry: { lucide: entry },
      outDir: out,
      clean: false,
      dts: false,
      format: ['esm', 'cjs'],
      platform: 'neutral',
      outExtensions: ({ format }) => ({ js: format === 'es' ? '.mjs' : '.cjs' }),
      deps: { alwaysBundle: ['lucide-react'], neverBundle: [/^react(?:\/|$)/u] },
      minify: true,
      sourcemap: false,
      logLevel: 'warn',
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
  await writeFile(
    join(out, 'lucide.d.mts'),
    [
      "import type { ForwardRefExoticComponent, RefAttributes, SVGProps } from 'react';",
      '',
      "export interface LucideProps extends Omit<SVGProps<SVGSVGElement>, 'ref'> {",
      '  size?: string | number;',
      '  absoluteStrokeWidth?: boolean;',
      '}',
      'export type LucideIcon = ForwardRefExoticComponent<LucideProps & RefAttributes<SVGSVGElement>>;',
      ...names.map((name) => `export declare const ${name}: LucideIcon;`),
      '',
    ].join('\n'),
  );
  await cp(join(packageRoot('lucide-react'), 'LICENSE'), join(out, 'LICENSE'));
}

/** Fills dist/vendor. Runs after the package build, which cleans dist. */
export async function writeVendoredPackages() {
  const vendor = join(root, 'dist/vendor');
  await rm(vendor, { recursive: true, force: true });
  await vendorMermaid(join(vendor, 'mermaid'));
  await vendorPdfjs(join(vendor, 'pdfjs'));
  await vendorLucide(join(vendor, 'lucide'));
}
