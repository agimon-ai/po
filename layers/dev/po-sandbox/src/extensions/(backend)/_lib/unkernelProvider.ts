import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_HOST_RUNTIME_CONTRACT, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { PoWorkspaceSandboxProvider } from '@agimon-ai/po-core/workspaceSandboxes';
import type { Path } from 'effect';

import { resolveRunnerEntry } from '../../../services/sandboxProcessHost';
import { UNKERNEL_PROVIDER_ID, UnkernelSandboxes } from '../../../services/unkernelSandbox';
import { registerProcessProvider } from './systemProvider';

const PROVIDER_PRIORITY = 20;

/** Registers the `unkernel` provider: a Debian guest per workspace, run by a detached runner under the system profile. */
export function registerUnkernelProvider(
  scope: PoServerScopeService,
  apiContext: PoApiContext,
  register: (provider: PoWorkspaceSandboxProvider) => () => void,
  invocation: PoInvocation['Service'],
  path: Path.Path,
): () => void {
  return registerProcessProvider(
    scope,
    apiContext,
    register,
    {
      id: UNKERNEL_PROVIDER_ID,
      label: 'MicroVM (unkernel)',
      priority: PROVIDER_PRIORITY,
      create: (options) =>
        new UnkernelSandboxes({
          ...options,
          runnerEntry: () => {
            const localFiles = scope.resolve(PO_HOST_RUNTIME_CONTRACT)?.localFiles;
            if (localFiles === undefined) throw new Error('Host local files service is not available on this runtime.');
            return resolveRunnerEntry(path, localFiles);
          },
        }),
    },
    invocation,
    path,
  );
}
