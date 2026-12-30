// sync: plugin hooks run inside the bundler; the package-root walk is a few stat calls per host import.
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';

import { PROTOCOL_OVERRIDE, validateHostOptions } from '../hostConfig';
import type { PoHostConfig, PoHostPluginOptions } from '../hostConfig/type';
import { RESOLVED_VIRTUAL_HOST_ENTRY, VIRTUAL_HOST_ENTRY, type RolldownPlugin } from './type';

const NODE_PLATFORM_MODULE = '@agimon-ai/po-host-node';
const TRANSPORT_MODULE = '@agimon-ai/po-transport';
const HOST_DRIVER_PREFIX = '@agimon-ai/po-host-';

/**
 * The source of `virtual:po-host-entry`. Layers compose with `Layer.provideMerge(dependent, provider)`, whose
 * dependent wins output collisions and reads the provider: overrides replace base services, transport sees the
 * overridden base, and a Protocol override replaces the transport. A platform module's own closed-over
 * dependencies are not retrofitted; a custom module that needs an override injected must take it as input.
 */
export function renderHostEntry(options: PoHostPluginOptions): string {
  validateHostOptions(options);
  const overrides = Object.entries(options.overrides ?? {});
  const base = overrides.filter(([name]) => name !== PROTOCOL_OVERRIDE);
  const protocol = overrides.find(([name]) => name === PROTOCOL_OVERRIDE);
  const transport = options.transport !== false;
  const lines = ["import { Layer, ManagedRuntime } from 'effect';"];
  if (options.target === 'node')
    lines.push(
      `import { createNodePlatformBaseLayer } from ${JSON.stringify(options.platformModule ?? NODE_PLATFORM_MODULE)};`,
    );
  else lines.push(`import { CloudflarePlatformLive } from ${JSON.stringify(options.platformModule)};`);
  if (transport) lines.push(`import { PoTransportLive } from ${JSON.stringify(TRANSPORT_MODULE)};`);
  base.forEach(([, module], index) =>
    lines.push(`import { Live as override${index} } from ${JSON.stringify(module)};`),
  );
  if (protocol) lines.push(`import { Live as protocolOverride } from ${JSON.stringify(protocol[1])};`);
  lines.push('', 'const compose = (base) => {', '  let layer = base;');
  if (base.length > 0)
    lines.push(
      `  layer = Layer.provideMerge(Layer.mergeAll(${base.map((_, index) => `override${index}`).join(', ')}), layer);`,
    );
  if (transport) lines.push('  layer = Layer.provideMerge(PoTransportLive, layer);');
  if (protocol) lines.push('  layer = Layer.provideMerge(protocolOverride, layer);');
  lines.push('  return layer;', '};', '');
  if (options.target === 'node')
    lines.push(
      'export const HostPlatformLive = compose(createNodePlatformBaseLayer());',
      'export const makeHostRuntime = (options) =>',
      '  ManagedRuntime.make(options === undefined ? HostPlatformLive : compose(createNodePlatformBaseLayer(options)));',
      'export default HostPlatformLive;',
    );
  else
    lines.push(
      '// Durable Objects get one runtime per activation, never a module-global one.',
      'export const HostPlatformLive = (options) => compose(CloudflarePlatformLive(options));',
      'export const makeHostRuntime = (options) => ManagedRuntime.make(HostPlatformLive(options));',
      'export default HostPlatformLive;',
    );
  return `${lines.join('\n')}\n`;
}

/**
 * Serves `virtual:po-host-entry`. Its bare imports resolve from a real file of the consuming package, never from
 * the virtual id, the working directory or po-build, so strict pnpm layouts find the consumer's own copies.
 */
export function poHostPlugin(options: PoHostPluginOptions): RolldownPlugin {
  validateHostOptions(options);
  let importer = options.resolutionAnchor;
  return {
    name: 'po-host-entry',
    async resolveId(source, from) {
      if (source === VIRTUAL_HOST_ENTRY) {
        if (!importer && from && !from.startsWith('\0')) importer = from;
        return RESOLVED_VIRTUAL_HOST_ENTRY;
      }
      if (from !== RESOLVED_VIRTUAL_HOST_ENTRY) return undefined;
      if (!importer)
        throw new Error(`[po-build] Cannot resolve '${source}' for ${VIRTUAL_HOST_ENTRY} without a resolutionAnchor.`);
      const resolved = await this.resolve(source, importer, { skipSelf: true });
      if (!resolved)
        throw new Error(`[po-build] ${VIRTUAL_HOST_ENTRY} imports '${source}', which ${importer} cannot resolve.`);
      return resolved;
    },
    load(id) {
      return id === RESOLVED_VIRTUAL_HOST_ENTRY ? renderHostEntry(options) : undefined;
    },
  };
}

function packageRoot(file: string): string | undefined {
  for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
    if (fs.existsSync(path.join(directory, 'package.json'))) return directory;
    if (path.dirname(directory) === directory) return undefined;
  }
}

/** Whether a module may import a host driver: host packages, and a package's bin, testing and test files. */
export function mayImportHostDriver(importer: string): boolean {
  const file = importer.split(path.sep).join('/');
  const root = packageRoot(importer)?.split(path.sep).join('/');
  if (root === undefined) return false;
  if (/\/packages\/hosts\/[^/]+$/.test(root)) return true;
  const relative = file.slice(root.length + 1);
  return /^(src\/bin|src\/testing|tests)\//.test(relative);
}

/** Rolldown checks external before resolveId, so reject builtins before they bypass plugin hooks. */
export function frontendExternal(id: string, importer?: string): boolean {
  if (id.startsWith('.') || path.isAbsolute(id)) return false;
  if (id.startsWith('node:') || isBuiltin(id))
    throw new Error(
      `[po-build] Node builtin '${id}' is unavailable in browser and native builds. ` +
        'Receive its services by injection instead.' +
        (importer ? ` imported by ${importer}` : ''),
    );
  if (id.startsWith(HOST_DRIVER_PREFIX) && importer && !importer.startsWith('\0') && !mayImportHostDriver(importer))
    throw new Error(`[po-build] Host driver '${id}' must be injected instead of imported by ${importer}`);
  return true;
}

/** Refuses a host driver import (`@agimon-ai/po-host-*`) from a module that should receive services by injection. */
export function diDriverGatePlugin(): RolldownPlugin {
  return {
    name: 'po-di-driver-gate',
    resolveId(source, importer) {
      if (!source.startsWith(HOST_DRIVER_PREFIX) || !importer || importer.startsWith('\0')) return undefined;
      if (mayImportHostDriver(importer)) return undefined;
      const chain = [importer];
      for (let current = importer; chain.length < 8;) {
        const parent = this.getModuleInfo(current)?.importers[0];
        if (!parent || chain.includes(parent)) break;
        chain.push(parent);
        current = parent;
      }
      throw new Error(
        `[po-build] '${source}' is a host driver. Receive its services by injection instead; only host packages, ` +
          `CLI entrypoints, src/bin, src/testing and tests may import it.\n  imported by ${chain.join('\n  imported by ')}`,
      );
    },
  };
}

/** Bundles a host entrypoint with its composed platform. tsdown loads only when a build runs. */
export async function buildHost(config: PoHostConfig, cwd: string = process.cwd()): Promise<void> {
  const { build } = await import('tsdown');
  const entry = path.resolve(cwd, config.entry);
  const { plugins = [], ...tsdown } = config.tsdown ?? {};
  await build({
    ...tsdown,
    cwd,
    config: false,
    entry: [entry],
    outDir: path.resolve(cwd, config.outDir ?? 'dist'),
    plugins: [
      ...(plugins as RolldownPlugin[]),
      poHostPlugin({ ...config, resolutionAnchor: config.resolutionAnchor ?? entry }),
      diDriverGatePlugin(),
    ],
  });
}
