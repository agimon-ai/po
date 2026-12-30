export interface StoryModel {
  readonly value: string;
  readonly input?: readonly ('text' | 'image')[];
}
export interface StoryReviewConsent {
  readonly consentRevision: string;
  readonly configSha256: string;
  readonly confirmedAt: number;
  readonly confirmedBy: string;
  readonly trigger: 'artifact' | 'on-demand';
  readonly authorizedPrimary: string;
  readonly authorizedFallbacks: readonly string[];
  readonly automaticResolvedPrimary?: string;
}
