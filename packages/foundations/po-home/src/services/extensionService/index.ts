import { COMMAND_DESCRIPTION } from '../../constants/poHome';
import type { HomeExtensionResult, HomeExtensionService } from './type';

export class DefaultHomeExtensionService implements HomeExtensionService {
  async execute(): Promise<HomeExtensionResult> {
    return { message: COMMAND_DESCRIPTION, level: 'info' };
  }
}
