import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { bundleAssetPolicyPlugin } from '@agimon-ai/po-cli/webBuilder';
import { ensureBuiltinWebPluginModules, writeSyncWebPluginModules } from '@agimon-ai/po-cli/webBuilder';
import { scanWebPlugins } from '@agimon-ai/po-cli/webBuilder';
import { readDevPluginRoots, webPluginCssAlias, webPluginOverridePlugin } from '@agimon-ai/po-cli/webBuilder';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { type Alias, defineConfig, type Plugin } from 'vite';

// Config-load time keeps the committed builtin registry fresh for both build
// and dev without touching the pinned build script; CI only checks. The full
// installed plugin set is bundled later, by po sync, not here.
await ensureBuiltinWebPluginModules({
  packageRoot: fileURLToPath(new URL('.', import.meta.url)),
  check: Boolean(process.env.CI),
});

const packageRoot = fileURLToPath(new URL('.', import.meta.url));
const clientRoot = fileURLToPath(new URL('./src/web', import.meta.url));
const outDir = fileURLToPath(new URL('./dist/web', import.meta.url));

/**
 * The plugin dev loop. `vite` (not `vite build`) serves the installed
 * composition's plugins from their source, generated into .dev/ and aliased
 * over the committed empty registry exactly as `po sync` does, so a
 * plugin edit hot-reloads against the hub the /api proxy points at. The roots
 * come from PO_WEB_PLUGIN_ROOTS or the last sync; with neither, dev
 * serves the shell alone, as before.
 */
async function devPluginOverrides(command: 'build' | 'serve'): Promise<{ plugins: Plugin[]; alias: Alias[] }> {
  if (command !== 'serve') return { plugins: [], alias: [] };
  const roots = await readDevPluginRoots(process.env, os.homedir());
  if (roots.length === 0) return { plugins: [], alias: [] };
  const notice = (message: string): void => {
    console.warn(`[po-web] ${message}`);
  };
  const plugins = await scanWebPlugins(packageRoot, roots, notice);
  notice(`dev serving ${String(plugins.length)} web plugin(s): ${plugins.map((plugin) => plugin.pluginId).join(', ')}`);
  const generated = await writeSyncWebPluginModules(plugins, path.join(packageRoot, '.dev', 'generated'), packageRoot);
  return { plugins: [webPluginOverridePlugin(clientRoot, generated)], alias: [webPluginCssAlias(generated)] };
}

async function devSigningKey(proxyTarget: string): Promise<string | undefined> {
  const configured = process.env.VITE_PO_PLUGIN_PUBLIC_KEY;
  if (configured) return configured;
  try {
    const response = await fetch(new URL('/api/compositions', proxyTarget), {
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) throw new Error(`composition endpoint answered ${String(response.status)}`);
    const payload = (await response.json()) as { publicKey?: unknown };
    if (typeof payload.publicKey !== 'string' || !payload.publicKey) {
      throw new Error('composition endpoint has no signing key');
    }
    return payload.publicKey;
  } catch (error) {
    console.warn(`[po-web] could not load the development signing key: ${String(error)}`);
    return undefined;
  }
}

export default defineConfig(async ({ command }) => {
  const dev = await devPluginOverrides(command);
  const proxyTarget = process.env.PO_WEB_PROXY_TARGET ?? 'http://127.0.0.1:7533';
  const signingKey = command === 'serve' ? await devSigningKey(proxyTarget) : undefined;
  return {
    root: clientRoot,
    publicDir: fileURLToPath(new URL('./src/web/public', import.meta.url)),
    plugins: [...dev.plugins, react(), tailwindcss(), bundleAssetPolicyPlugin()],
    define: {
      // Shared extension loggers use the same development flag as Metro.
      __DEV__: JSON.stringify(command === 'serve'),
      ...(signingKey ? { 'import.meta.env.VITE_PO_PLUGIN_PUBLIC_KEY': JSON.stringify(signingKey) } : {}),
      __PO_WEB_DISABLE_STAGED_PLUGINS__: JSON.stringify(process.env.PO_DISABLE_STAGED_PLUGINS === '1'),
    },
    resolve: {
      // One instance of each shared runtime even when a plugin package declares
      // its own copies for typechecking.
      dedupe: [
        'react',
        'react-dom',
        '@tanstack/store',
        '@tanstack/react-store',
        '@tanstack/react-router',
        '@agimon-ai/po-core',
        '@agimon-ai/po-web-dashboard',
        '@agimon-ai/po-web-components',
        // The sealed transport is a module singleton whose nonce counters every
        // plugin shares; a second copy would start counting at zero.
        '@agimon-ai/po-web-security',
        // CodeMirror's state and view are singletons in all but name: a
        // document built against one copy is rejected by an editor from the
        // other.
        '@codemirror/state',
        '@codemirror/view',
      ],
      alias: dev.alias,
    },
    build: {
      outDir,
      emptyOutDir: true,
      sourcemap: true,
    },
    server: {
      port: 7534,
      proxy: {
        '/api': { target: proxyTarget, changeOrigin: true, ws: true },
        '/sw.js': { target: proxyTarget },
        '/manifest.webmanifest': { target: proxyTarget },
        '/pwa': { target: proxyTarget },
        '/bundle-manifest.json': { target: proxyTarget },
        '/bundle-assets': { target: proxyTarget },
      },
    },
  };
});
