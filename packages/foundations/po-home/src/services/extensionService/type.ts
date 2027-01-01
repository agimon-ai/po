export type HomeNotificationLevel = 'info';

export interface HomeExtensionResult {
  message: string;
  level: HomeNotificationLevel;
}

export interface HomeExtensionService {
  execute(): Promise<HomeExtensionResult>;
}

export interface HomeExtensionDependencies {
  service: HomeExtensionService;
}
