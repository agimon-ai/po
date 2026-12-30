import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { checkoutPackageRoot, consumerPackageEntry } from '@agimon-ai/po-host-node/moduleResolution';

import { cliHost } from '../bin/hostBootstrap';
import { cliText } from './locale';

const parent = new URL(import.meta.url);
const cli = '@agimon-ai/po-cli';
const web = '@agimon-ai/po-web';
const runner = '@agimon-ai/po-runner';
const distribution = '@agimon-ai/po';

function manifestVersion(file: string): string {
  const manifest = JSON.parse(cliHost.compositionFiles.readFileSync(file, 'utf8')) as { version?: unknown };
  if (typeof manifest.version !== 'string') throw new Error('Missing package version');
  return manifest.version;
}
export const HARNESS_VERSION = manifestVersion(cliHost.moduleLoader.resolve(cli + '/package.json', parent));

function optionalVersion(resolve: () => string | undefined): string | null {
  try {
    const file = resolve();
    return file ? manifestVersion(file) : null;
  } catch {
    return null;
  }
}

export function printVersion(json: boolean): void {
  const env = cliHost.runtime.environment ?? {};
  const packages = {
    [distribution]: env.PO_DISTRIBUTION_VERSION ?? null,
    [cli]: HARNESS_VERSION,
    [web]: optionalVersion(() => {
      const root = checkoutPackageRoot(web, env) ?? env.PO_WEB_PACKAGE_ROOT;
      return root
        ? cliHost.path.join(root, 'package.json')
        : cliHost.moduleLoader.resolve(web + '/package.json', parent);
    }),
    [runner]: optionalVersion(() => consumerPackageEntry(runner + '/package.json', process.cwd(), env)),
  };
  const report = {
    packages,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    environment: env.PO_ENVIRONMENT ?? 'default',
    home: poHomeDirectory(cliHost.homeDirectory, env, cliHost.path),
    checkout: env.PO_CHECKOUT_ROOT ?? null,
  };
  if (json) {
    process.stdout.write(JSON.stringify(report) + '\n');
    return;
  }
  const absent = cliText('cli.version.absent', 'not installed');
  const row = (label: string, value: string) => '  ' + label.padEnd(21) + value;
  process.stdout.write(
    [
      'Po CLI ' + HARNESS_VERSION,
      '',
      cliText('cli.version.packages', 'Packages'),
      row(distribution, packages[distribution] ?? cliText('cli.version.direct', 'not invoked via wrapper')),
      row(cli, HARNESS_VERSION),
      row(web, packages[web] ?? absent),
      row(runner, packages[runner] ?? absent),
      '',
      cliText('cli.version.runtime', 'Runtime'),
      row('Node', report.node),
      row(cliText('cli.version.platform', 'Platform'), report.platform + ' ' + report.arch),
      row(cliText('cli.version.environment', 'Environment'), report.environment),
      row(cliText('cli.version.home', 'Po home'), report.home),
      row(cliText('cli.version.checkout', 'Checkout'), report.checkout ?? cliText('cli.version.none', 'none')),
      '',
    ].join('\n'),
  );
}
