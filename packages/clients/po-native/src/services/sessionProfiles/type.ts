import type { parseProfileCatalog } from '@agimon-ai/po-web-components/text';

export type ProfileCatalog = NonNullable<ReturnType<typeof parseProfileCatalog>>;

export type ProfileApiFailure = { kind: 'recover' } | { kind: 'error'; message: string };
export type ProfileCatalogResult = { kind: 'ok'; catalog: ProfileCatalog } | ProfileApiFailure;
export type ProfileSelectionResult = { kind: 'ok'; profile: string | null } | ProfileApiFailure;

export interface ProfileChoiceRow {
  key: string;
  label: string;
  hint?: string;
  on: boolean;
}
