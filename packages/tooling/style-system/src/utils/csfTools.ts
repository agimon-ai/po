import { requireStyleSystemHost, requireStyleSystemModule, type StyleSystemHost } from '../services/host';

// Story indexing and interaction planning expose synchronous parsers.
export function csfTools(host?: StyleSystemHost): typeof import('storybook/internal/csf-tools') {
  const resolvedHost = requireStyleSystemHost(host, 'csfTools');
  const moduleService = requireStyleSystemModule(resolvedHost, 'csfTools');
  return moduleService.createRequire(import.meta.url)(
    'storybook/internal/csf-tools',
  ) as typeof import('storybook/internal/csf-tools');
}
