export interface ZipLimits {
  archiveBytes?: number;
  expandedBytes?: number;
  fileBytes?: number;
  entries?: number;
}

export interface ZipMember {
  path: string;
  directory: boolean;
  bytes: Uint8Array<ArrayBuffer>;
}

export interface NormalizedAgentArchive {
  bytes: Uint8Array<ArrayBuffer>;
  name: string;
  version: string;
}
