import {
  createOpenSessionRegistry as createRegistry,
  type OpenSessionRegistry,
  type OpenSessionRegistryOptions,
} from '@agimon-ai/po-session/history';

import { cliHost } from '../../bin/hostBootstrap';

export function createOpenSessionRegistry(options: OpenSessionRegistryOptions = {}): OpenSessionRegistry {
  return createRegistry(cliHost.path, options);
}
