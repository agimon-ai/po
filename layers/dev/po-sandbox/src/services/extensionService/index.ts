import { formatMessage } from '@agimon-ai/po-core/locale';
import type { PoSandboxIdentity } from '@agimon-ai/po-core/sandboxIdentity';

import type { SandboxExtensionResult, SandboxExtensionService } from '../../types/extension';

export class DefaultSandboxExtensionService implements SandboxExtensionService {
  private readonly identity: PoSandboxIdentity | undefined;

  /** `identity` is the server's `po/sandbox-identity`; a host server binds none. */
  constructor(
    identity: PoSandboxIdentity | undefined,
    private readonly translate: (key: string, fallback: string) => string = (_key, fallback) => formatMessage(fallback),
  ) {
    this.identity = identity;
  }

  async execute(): Promise<SandboxExtensionResult> {
    const t = this.translate;
    return {
      message:
        this.identity?.contained === true
          ? t(
              'sandbox.notice.contained',
              'Sandboxed session: the agent, extensions, and tools run inside the workspace sandbox.',
            )
          : t(
              'sandbox.notice.host',
              'Host session: the agent, extensions, and tools run on the host. A session that was already running when its workspace switched to a sandbox stays on the host until it closes.',
            ),
      level: 'info',
    };
  }
}
