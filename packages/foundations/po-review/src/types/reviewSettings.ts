export const REVIEW_SETTINGS_API_BASE_PATH = 'review-settings';
export type ReviewTrigger = 'artifact' | 'on-demand';
export interface ReviewSettingsDescriptor {
  readonly fallback?: boolean;
  readonly maxFallbackModels?: number;
  readonly requiresInput?: 'image';
  readonly triggers?: readonly ReviewTrigger[];
  readonly defaultTrigger?: ReviewTrigger;
  readonly id: string; // e.g. 'goal', 'code'
  readonly order: number; // e.g. 10 for goal, 20 for code
  readonly icon: 'target' | 'code' | 'shield' | 'image'; // closed semantic icon token set
  readonly label: string;
  readonly labelKey?: string;
  readonly description: string;
  readonly descriptionKey?: string;
  readonly defaultEnabled: boolean;
  readonly selection: 'single' | 'multiple';
  readonly maxModels: number; // 1 for goal, 3 for code
  readonly supportsWorkspace: boolean;
  readonly modelsHelpText?: string;
  readonly modelsHelpTextKey?: string;
}
export type ReviewSettingsOrigin = 'host' | 'workspace' | 'default';
export interface ReviewSettingsValues {
  readonly enabled?: boolean;
  readonly models?: readonly string[];
  readonly fallbackModels?: readonly string[];
  readonly trigger?: ReviewTrigger;
}
export interface ReviewSettingsEffective {
  readonly enabled: boolean;
  readonly models: readonly string[];
  readonly fallbackModels?: readonly string[];
  readonly trigger?: ReviewTrigger;
  readonly origins: {
    readonly fallbackModels?: ReviewSettingsOrigin;
    readonly trigger?: ReviewSettingsOrigin;
    readonly enabled: ReviewSettingsOrigin;
    readonly models: ReviewSettingsOrigin;
  };
}
export type InteractionCoverage = 'supported' | 'unsupported';
export interface ReviewSettingsFeature {
  readonly interactionCoverage?: InteractionCoverage;
  readonly resolvedDestinations?: readonly string[];
  readonly consentStatus?: 'disabled' | 'confirmed' | 'needs-confirmation';
  readonly descriptor: ReviewSettingsDescriptor;
  readonly local: ReviewSettingsValues;
  readonly inherited: ReviewSettingsEffective;
  readonly effective: ReviewSettingsEffective;
}
export interface ReviewSettingsState {
  readonly scope: 'host' | 'workspace';
  readonly writable: boolean;
  readonly hash: string;
  readonly registryRevision: number;
  readonly features: readonly ReviewSettingsFeature[];
}
export interface ReviewSettingsChange {
  readonly id: string;
  readonly enabled?: boolean | null;
  readonly models?: readonly string[] | null;
  readonly trigger?: ReviewTrigger | null;
  readonly fallbackModels?: readonly string[] | null;
}
export interface ReviewSettingsPreviewRequest {
  readonly enabled: boolean;
  readonly trigger: ReviewTrigger;
  readonly models: readonly string[];
  readonly fallbackModels: readonly string[];
}
export interface ReviewSettingsPreview {
  readonly interactionCoverage?: InteractionCoverage;
  readonly normalizedDraft: ReviewSettingsPreviewRequest;
  readonly resolvedDestinations: readonly string[];
  readonly draftPolicyRevision: string;
}
export interface ReviewSettingsWrite {
  readonly expectedDraftPolicyRevision?: string;
  readonly expectedHash: string;
  readonly changes: readonly ReviewSettingsChange[];
}
