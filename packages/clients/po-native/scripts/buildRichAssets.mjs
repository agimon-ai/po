import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'tsdown';

// Resolve the already installed browser libraries from their owning package, not new native dependencies.
const root = fileURLToPath(new URL('../', import.meta.url));
const browser = createRequire(new URL('../../../core/po-web-components/package.json', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'po-rich-assets-'));
try {
  const pdf = browser.resolve('pdfjs-dist/legacy/build/pdf.mjs');
  const worker = browser.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const entry = join(temporary, 'pdf.js');
  await writeFile(
    entry,
    `import * as pdf from ${JSON.stringify(pdf)}; import * as worker from ${JSON.stringify(worker)}; globalThis.pdfjsLib = pdf; globalThis.pdfjsWorker = worker;`,
  );
  await build({
    entry: { pdf: entry },
    outDir: join(temporary, 'out'),
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    deps: { onlyBundle: ['pdfjs-dist'] },
    define: { 'import.meta.url': '"about:blank"' },
    dts: false,
    sourcemap: false,
    minify: true,
  });
  await build({
    entry: { mcpAppHost: join(root, 'scripts/mcpAppHost.ts') },
    clean: false,
    outDir: join(temporary, 'out'),
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    alias: {
      '@agimon-ai/po-web-components/mcpAppHost': fileURLToPath(
        new URL('../../../core/po-web-components/src/exports/mcpAppHost.ts', import.meta.url),
      ),
    },
    deps: { alwaysBundle: [/^@agimon-ai\/po-web-components/, /^@modelcontextprotocol\//] },
    dts: false,
    sourcemap: false,
    minify: true,
  });
  const assets = {
    mcpAppHost: await readFile(join(temporary, 'out/mcpAppHost.iife.js'), 'utf8'),
    xterm: await readFile(browser.resolve('@xterm/xterm'), 'utf8'),
    xtermCss: await readFile(browser.resolve('@xterm/xterm/css/xterm.css'), 'utf8'),
    pdf: await readFile(join(temporary, 'out/pdf.iife.js'), 'utf8'),
  };
  await mkdir(join(root, 'generated'), { recursive: true });
  await writeFile(join(root, 'generated/richAssets.json'), JSON.stringify(assets));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
