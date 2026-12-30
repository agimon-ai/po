import type {
  ProfileBrowserBinding,
  ProfileIntegrationBinding,
  ProfileSecretReference,
} from '@agimon-ai/po-config/profiles';

export interface ValidatedPatch {
  readonly browser?: ProfileBrowserBinding;
  readonly integration?: ProfileIntegrationBinding;
  /** Only the contributed references, never the base provider's aliases. */
  readonly aliases?: Readonly<Record<string, ProfileSecretReference>>;
  readonly extensions?: Readonly<Record<string, unknown>>;
}
