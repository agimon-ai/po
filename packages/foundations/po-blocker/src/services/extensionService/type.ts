export type BlockerNotificationLevel = 'info';

export interface BlockerExtensionResult {
  message: string;
  level: BlockerNotificationLevel;
}

export interface BlockerExtensionService {
  execute(): Promise<BlockerExtensionResult>;
}

export interface BlockerExtensionDependencies {
  service: BlockerExtensionService;
}
