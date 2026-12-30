export type SpaceKind = 'personal' | 'provider' | 'custom';

export interface SpaceCapabilities {
  renameSpace: boolean;
  deleteSpace: boolean;
  writeFiles: boolean;
  deleteFiles: boolean;
  moveIn: boolean;
  moveOut: boolean;
}

/** One file in a space, relative to the space folder. */
export interface SpaceFile {
  path: string;
  name: string;
  size: number;
  modifiedAt: number;
  sha256?: string;
  etag?: string;
}

/** One explicit folder in a space, relative to the space folder. */
export interface SpaceFolder {
  path: string;
  name: string;
  modifiedAt: number;
}

/** A space the caller may use. */
export interface SpaceSummary {
  id: string;
  label: string;
  kind?: SpaceKind;
  capabilities?: SpaceCapabilities;
}

/** One space's files and folders, newest first. */
export interface SpaceListing {
  items: SpaceFile[];
  folders?: SpaceFolder[];
  inventoryDigest?: string;
  error?: string;
}

/** A bounded text preview of one space file. */
export interface SpacePreview {
  path: string;
  content: string;
  mimeType: string;
  sha256?: string;
  etag?: string;
  unavailable?: boolean;
  reason?: string;
}

export interface SpaceWriteResult {
  path: string;
  size: number;
  modifiedAt: number;
  sha256: string;
  etag: string;
}

export interface SpaceTrashEntry {
  entryId: string;
  kind: 'file' | 'folder' | 'space';
  spaceId: string;
  spaceLabel: string;
  originalPath?: string;
  name: string;
  deletedAt: number;
  itemCount: number;
  size: number;
}

export interface SpaceRestoreResult {
  restoredKind: 'file' | 'folder' | 'space';
  spaceId: string;
  path?: string;
  label?: string;
}

export interface SpacePickerSession {
  id: string;
  name: string;
  detail: string;
  state: 'running' | 'waiting' | 'idle';
  workspaceId?: string;
  eligible: boolean;
  ineligibleReason?: string;
}

export interface SpaceTemplate {
  set: string;
  setLabel: string;
  name: string;
  description: string;
  variablesSchema: Record<string, unknown>;
}

export interface SpaceTemplates {
  templates: SpaceTemplate[];
  writable: boolean;
  canManage: boolean;
}

export interface SpaceTemplatePin {
  sourceId: string;
  origin: string;
  digest: string;
}

export type SpaceTemplateRequest = {
  space: string;
  set: string;
  boilerplate: string;
  variables: Record<string, unknown>;
} & ({ preview: true } | { expectedPath: string; expectedPin?: SpaceTemplatePin });
