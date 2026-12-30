import { readPoConfigLayers } from '@agimon-ai/po-config/config';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';

import { cliHost, path } from '../../bin/hostBootstrap';

interface WebTemplateDecision {
  id?: string;
  /** `web.backdrop`, for the cockpit only: `none` or `<pluginId>/<fillId>`. */
  backdrop?: string;
  mount: { scope: 'host' } | { scope: 'workspace'; workspaceId: string };
}

/**
 * Resolve presentation from the server launch, never the selected session or workspace.
 * `host` picks the config key: `web.template` for the cockpit, `native.template` for the phone app.
 * The cockpit also carries `web.backdrop`, read from the same layers.
 */
export async function resolveWebTemplateDecision(options: {
  cwd: string;
  launchWorkspaceId?: string;
  workspaces: readonly { id: string; root: string }[];
  homeDirectory: string;
  environment: Record<string, string | undefined>;
  notice: (message: string) => void;
  host?: 'web' | 'native';
}): Promise<WebTemplateDecision> {
  const host = options.host ?? 'web';
  // ponytail: without initial admission, a member checkout outside its canonical workspace
  // root falls back to global config. Resolving it must not admit or sync a new workspace.
  const workspace =
    options.workspaces.find((candidate) => candidate.id === options.launchWorkspaceId) ??
    options.workspaces
      .filter((candidate) => {
        const relative = path.relative(candidate.root, options.cwd);
        return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      })
      .sort((left, right) => right.root.length - left.root.length)[0];
  const mount: WebTemplateDecision['mount'] =
    workspace === undefined ? { scope: 'host' } : { scope: 'workspace', workspaceId: workspace.id };
  try {
    const layers = await readPoConfigLayers(
      cliHost.files(workspace?.root ?? options.cwd),
      workspace?.root,
      BACKGROUND_CONTEXT,
      { homeDirectory: options.homeDirectory, environment: options.environment, path: cliHost.path },
    );
    const id = layers.valueAt([host, 'template']);
    const backdrop = host === 'web' ? layers.valueAt(['web', 'backdrop']) : undefined;
    return {
      ...(typeof id === 'string' ? { id } : {}),
      ...(typeof backdrop === 'string' ? { backdrop } : {}),
      mount,
    };
  } catch (error) {
    options.notice(
      `${host === 'web' ? 'Web' : 'Native'} template configuration unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { mount };
  }
}
