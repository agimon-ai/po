// Type-only, so the bundles that read this table never import the web contract at runtime.
import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import {
  PLUGIN_UPLOAD_DOMAINS_QUERY,
  PLUGIN_UPLOAD_NEW_DOMAIN_QUERY,
  type PluginSettingsView,
  type PluginUploadPreview,
} from './webDomainSettings';

/**
 * Settings > Plugins, as data. The build reads the scope and base path off
 * `src/extensions/(backend)/api/plugin-settings/`, and the handler matches on these
 * strings, so the panel and the server cannot disagree about where a route sits.
 */
export const routes = {
  view: {
    method: 'GET',
    path: '/view',
    response: undefined as unknown as ApiResponseOf<PluginSettingsView>,
  },
  /** Body `{ plugin, enabled }`. */
  toggle: {
    method: 'POST',
    path: '/toggle',
    response: undefined as unknown as ApiResponseOf<PluginSettingsView>,
  },
  /** Body `{ plugin, expected: { origin, package, version, integrity } }`, confirmed separately from enable. */
  update: {
    method: 'POST',
    path: '/update',
    response: undefined as unknown as ApiResponseOf<PluginSettingsView>,
  },
  /** Body `{ domain, plugins }`. */
  addToDomain: {
    method: 'POST',
    path: '/domain-plugins',
    response: undefined as unknown as ApiResponseOf<PluginSettingsView>,
  },
  /** Body `{ domain, plugin }`; the same path as `addToDomain`. */
  removeFromDomain: {
    method: 'DELETE',
    path: '/domain-plugins',
    response: undefined as unknown as ApiResponseOf<PluginSettingsView>,
  },
  /** Body `{ name, description? }`. */
  createDomain: {
    method: 'POST',
    path: '/domains',
    response: undefined as unknown as ApiResponseOf<PluginSettingsView>,
  },
  /** Body `{ name }`; the same path as `createDomain`. */
  deleteDomain: {
    method: 'DELETE',
    path: '/domains',
    response: undefined as unknown as ApiResponseOf<PluginSettingsView>,
  },
  /** Body `{ plugin }`. */
  deletePlugin: {
    method: 'DELETE',
    path: '/plugins',
    response: undefined as unknown as ApiResponseOf<PluginSettingsView>,
  },
  /** Body: the zip. Reads it and keeps nothing. */
  previewUpload: {
    method: 'POST',
    path: '/uploads/preview',
    response: undefined as unknown as ApiResponseOf<PluginUploadPreview>,
  },
  /** Body: the zip again, with the domains it joins in the query. */
  installUpload: {
    method: 'POST',
    path: '/uploads',
    query: [PLUGIN_UPLOAD_DOMAINS_QUERY, PLUGIN_UPLOAD_NEW_DOMAIN_QUERY],
    response: undefined as unknown as ApiResponseOf<PluginSettingsView>,
  },
} as const satisfies ApiRoutes;
