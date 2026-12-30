/** One saved browser profile, as the Browser profiles settings page lists it. */
export interface BrowserProfileSummary {
  name: string;
  createdAt: string;
  updatedAt: string;
  /** Last launch; absent when it has not been launched since Po began recording it. */
  lastUsedAt?: string;
}

/** What either Browser profiles page draws; the web and native views share it. */
export interface BrowserProfilesViewProps {
  /** Undefined while the first list is loading. */
  profiles?: BrowserProfileSummary[];
  /** The list could not be read, in plain words. */
  loadError?: string;
  /** The last delete was refused, in plain words. Survives the refresh that follows it. */
  deleteError?: string;
  onRetry?: () => void;
  /** The profile waiting for confirmation; undefined closes the dialog. */
  confirming?: string;
  /** The profile whose delete is in flight. */
  deleting?: string;
  onAskDelete?: (name: string) => void;
  onCancelDelete?: () => void;
  onConfirmDelete?: (name: string) => void;
  /** Stories only: the menu drawn open for this profile. */
  openMenu?: string;
}
