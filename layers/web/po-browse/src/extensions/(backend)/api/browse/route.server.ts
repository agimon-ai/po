import { createExtensionLink, type ExtensionLink } from '@agimon-ai/po-browse-tool';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { serveBrowseProfiles } from '../../../../services/browseProfiles';
import type { BrowseProfileStore } from '../../../../services/browseProfiles/type';
import root from '../../root.server';

/**
 * The Chrome extension link on the Po port. Its routes skip the Po token: Po core checks Host,
 * Origin and the tunnel, then the link checks the per-launch token bound to the browser. Only a
 * global mount declares them; a fallback mount below the hub stays behind the Po token.
 * The Browser profiles settings routes stay behind the Po token on every mount.
 */
export default defineRoute(
  Effect.map(root.tag, ({ browse, scope }): PoApi => {
    const { runtime } = browse;
    const profiles: BrowseProfileStore = {
      list: () => runtime.profileService.list(),
      delete: (name) =>
        runtime.browserService.withProfileLock(name, async () => {
          if (runtime.browserService.getBrowserByProfile(name)) {
            throw new Error('Cannot delete an active browser profile');
          }
          await runtime.profileService.delete(name);
        }),
    };
    let link: ExtensionLink | undefined;
    const current = (): ExtensionLink => (link ??= createExtensionLink(runtime));
    return {
      basePath: 'browse',
      ...(scope === 'host'
        ? {
            publicRoutes: {
              paths: ['/extension', '/ws/extension'],
              authenticate: (request) => current().publicRoutes.authenticate(request),
            },
          }
        : {}),
      start: () => {
        const active = current();
        return {
          fetch: async (request) => (await serveBrowseProfiles(profiles, request)) ?? active.handler.fetch(request),
          upgrade: (request, socket) => active.handler.upgrade(request, socket),
          close: () => {
            active.revokeAll();
            if (link === active) link = undefined;
          },
        };
      },
    };
  }),
);
