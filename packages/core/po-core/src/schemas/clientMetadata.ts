/** Self-reported display and arbitration hints, never authentication. */
export interface PoClientMetadata {
  version: 1;
  deviceId: string;
  instanceId?: string;
  clientKind: 'web' | 'desktop' | 'ios' | 'android';
  browser?: string;
  platform?: string;
  deviceName: string;
  nameUpdatedAt: number;
}

export type PoClientMetadataResult =
  | { status: 'ok'; metadata: PoClientMetadata }
  | { status: 'absent' | 'invalid' | 'unsupported' };

export type PoClientMetadataSource = { header?: string | null } | { query: URLSearchParams } | { preface: unknown };
