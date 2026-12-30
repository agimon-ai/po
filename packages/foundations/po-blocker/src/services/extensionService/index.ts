import { COMMAND_DESCRIPTION } from '../../constants/poBlocker';
import type { BlockerExtensionResult, BlockerExtensionService } from './type';

export class DefaultBlockerExtensionService implements BlockerExtensionService {
  async execute(): Promise<BlockerExtensionResult> {
    return { message: COMMAND_DESCRIPTION, level: 'info' };
  }
}
