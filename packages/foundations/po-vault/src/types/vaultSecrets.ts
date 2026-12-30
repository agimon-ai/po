/** The host's authenticated fetch: the browser transport on web, the native one on the phone. */
export type SecretRequest = (input: string, init?: RequestInit) => Promise<Response>;

/** The composer's add form. Sites and apps are free text, split on commas, spaces or new lines. */
export interface SecretDraft {
  name: string;
  value: string;
  sites: string;
  plugin?: string;
  iosApps: string;
  macApps: string;
}

export type SecretDraftField = keyof SecretDraft;

/** A saved secret as the picker lists it: its name, never its value. */
export interface SavedSecret {
  name: string;
  shared: boolean;
}

/** What the composer's secret picker draws, on web and on the phone. */
export interface SecretPickerViewProps {
  /** Undefined while loading. */
  secrets?: readonly SavedSecret[];
  error?: string;
  /** True when a signed-in account can hold the new secret. */
  account: boolean;
  mode: 'pick' | 'add';
  draft: SecretDraft;
  draftError?: { field: SecretDraftField | 'form'; message: string };
  shareNew: boolean;
  busy: boolean;
  onPick: (name: string) => void;
  onAdd: () => void;
  onBack: () => void;
  onDraftChange: (field: SecretDraftField, value: string) => void;
  onShareNewChange: (shared: boolean) => void;
  onSubmit: () => void;
  onRetry: () => void;
}
