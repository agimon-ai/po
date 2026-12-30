import type { DefaultSandboxExtensionService } from '../../../../../services/extensionService';

export interface SandboxServerScope {
  readonly service?: DefaultSandboxExtensionService;
}
