import type { PoCodemodeScriptSource } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { formatMessage } from '@agimon-ai/po-core/locale';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';

import type { DomainDiscovery } from '../../../../../services/domainDiscovery';

type IoContext = Parameters<FileSystem['readTextFile']>[1];

/** The optional plugin folder of reusable code-mode scripts. */
const CODEMODE_FOLDER = 'codemode';

/**
 * Retain valid domains behind selection conditions; a broken neighbor must not prevent startup.
 * Also finds each plugin's `codemode/` folder; code mode shows only the session's active domains.
 */
export function domainServerResources(
  context: PoHeadlessExecutionContext,
  fs: FileSystem,
  io: IoContext,
  discovery: DomainDiscovery,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => formatMessage(fallback, vars),
) {
  return Effect.gen(function* () {
    const scripts: PoCodemodeScriptSource[] = [];
    for (const [domain, result] of Object.entries(discovery.domains)) {
      if ('plugins' in result) {
        for (const plugin of result.plugins) {
          const directory = `${plugin.directory}/${CODEMODE_FOLDER}`;
          scripts.push({ domain, directory });
        }
      } else {
        yield* Effect.promise(async () =>
          context.client.notify({
            title: t('domain.notification.unavailable', 'Po domain {domain} unavailable', { domain }),
            localization: {
              title: {
                key: 'domain.notification.unavailable',
                fallback: 'Po domain {domain} unavailable',
                vars: { domain },
              },
            },
            body: result.error,
            level: 'warning',
          }),
        );
      }
    }
    // Probe a shared directory only once per snapshot, retaining each domain registration.
    const directories = new Set(scripts.map(({ directory }) => directory));
    const available = yield* Effect.forEach(
      directories,
      (directory) => Effect.promise(async () => ((await fs.listDir(directory, io)).ok ? directory : undefined)),
      { concurrency: 4 },
    );
    const found = new Set(available);
    return { scripts: scripts.filter(({ directory }) => found.has(directory)) };
  });
}
