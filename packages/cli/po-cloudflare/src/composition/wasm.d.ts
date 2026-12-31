// wrangler turns a .wasm import into a compiled WebAssembly.Module.
declare module '@jitl/quickjs-wasmfile-release-sync/wasm' {
  export const wasmModule: WebAssembly.Module;
  export { wasmModule as default };
}

declare module 'virtual:po-capabilities' {
  export const composition: Pick<import('@agimon-ai/po-core').FederationCapabilities, 'packages' | 'templates'>;
  export { composition as default };
}

declare module 'virtual:po-plugin-catalog' {
  export const catalog: import('@agimon-ai/po-core/apiContracts').PluginMarketplaceCatalog;
  export { catalog as default };
}

declare module 'virtual:po-bundle' {
  export const resourceDigest: string;
  const files: Record<string, string>;
  export default files;
}

declare module 'virtual:po-package-locales' {
  export const localePaths: Readonly<Record<string, string>> | undefined;
  export const packageLocales: Readonly<
    Partial<Record<string, Readonly<Record<string, import('@agimon-ai/po-core/locale').LocaleCatalog>>>>
  >;
}

declare module 'virtual:po-server-packages' {
  export const contentRevisions: Readonly<Record<string, string | null>>;
  export const localePacks: Readonly<Partial<Record<string, string>>>;
  type MigrationEntry = Pick<
    import('@agimon-ai/po-core/serverPlugin').LiveServerPackageEntry,
    'migrations' | 'loadMigrations' | 'loadModels'
  >;
  export const importers: Readonly<Record<string, (() => Promise<unknown>) & MigrationEntry>>;
  export { importers as default };
}
declare module 'virtual:po-worker-bindings' {
  export const CALENDAR_CLOUD_ROOT_SERVICE: typeof import('../../workerBindings').CALENDAR_CLOUD_ROOT_SERVICE;
  export const CalendarAssignmentSchema: typeof import('../../workerBindings').CalendarAssignmentSchema;
  export const MANUAL_TRANSCRIPTION_MAX_AUDIO_BYTES: typeof import('../../workerBindings').MANUAL_TRANSCRIPTION_MAX_AUDIO_BYTES;
  export const MANUAL_TRANSCRIPTION_MAX_DURATION_MS: typeof import('../../workerBindings').MANUAL_TRANSCRIPTION_MAX_DURATION_MS;
  export const MANUAL_TRANSCRIPTION_MAX_TRANSCRIPT_BYTES: typeof import('../../workerBindings').MANUAL_TRANSCRIPTION_MAX_TRANSCRIPT_BYTES;
  export const ManualTranscriptionError: typeof import('../../workerBindings').ManualTranscriptionError;
  export const PO_BROWSE_REMOTE_CONTRACT: typeof import('../../workerBindings').PO_BROWSE_REMOTE_CONTRACT;
  export const PO_LOG_HOST_USAGE_CONTRACT: typeof import('../../workerBindings').PO_LOG_HOST_USAGE_CONTRACT;
  export const PO_LOG_METRICS_CONTRACT: typeof import('../../workerBindings').PO_LOG_METRICS_CONTRACT;
  export const PO_MCP_REMOTE_SERVERS_CONTRACT: typeof import('../../workerBindings').PO_MCP_REMOTE_SERVERS_CONTRACT;
  export const PO_WORKFLOW_HOST_SERVICE: typeof import('../../workerBindings').PO_WORKFLOW_HOST_SERVICE;
  export const PO_WORKFLOW_LIBRARY_SERVICE: typeof import('../../workerBindings').PO_WORKFLOW_LIBRARY_SERVICE;
  export const SPREADSHEET_ENGINE_CONTRACT: typeof import('../../workerBindings').SPREADSHEET_ENGINE_CONTRACT;
  export const SpreadsheetEngineStopped: typeof import('../../workerBindings').SpreadsheetEngineStopped;
  export const SESSION_IMAGE_ARTIFACTS_CONTRACT: typeof import('../../workerBindings').SESSION_IMAGE_ARTIFACTS_CONTRACT;
  export const validateImagePng: typeof import('../../workerBindings').validateImagePng;
  export const MODEL_GUIDANCE_TRUST: typeof import('../../workerBindings').MODEL_GUIDANCE_TRUST;
  export const VOICE_SPEECH_CONTRACT: typeof import('../../workerBindings').VOICE_SPEECH_CONTRACT;
  export const WORKFLOW_SESSION_PROVENANCE: typeof import('../../workerBindings').WORKFLOW_SESSION_PROVENANCE;
  export const calendarSetup: typeof import('../../workerBindings').calendarSetup;
  export const calendarWorkflowLauncher: typeof import('../../workerBindings').calendarWorkflowLauncher;
  export const canonicalCalendarJson: typeof import('../../workerBindings').canonicalCalendarJson;
  export const createCalendarCloudAuthority: typeof import('../../workerBindings').createCalendarCloudAuthority;
  export const createCalendarQueueWorker: typeof import('../../workerBindings').createCalendarQueueWorker;
  export const createCalendarRemoteRoot: typeof import('../../workerBindings').createCalendarRemoteRoot;
  export const openLogMetricsStore: typeof import('../../workerBindings').openLogMetricsStore;
  export const createUnsupportedLogMetricsService: typeof import('../../workerBindings').createUnsupportedLogMetricsService;
  export const createWorkflowPolicyTable: typeof import('../../workerBindings').createWorkflowPolicyTable;
  export const readSavedMcpState: typeof import('../../workerBindings').readSavedMcpState;
  export const spacePersonKey: typeof import('../../workerBindings').spacePersonKey;
  export const spaceUsersRoot: typeof import('../../workerBindings').spaceUsersRoot;
}

declare module 'virtual:po-worker-identity' {
  export const loadIdentity: typeof import('../../workerIdentity').default;
  export { loadIdentity as default };
}

declare module 'virtual:po-worker-spreadsheet' {
  export const SpreadsheetEngineStopped: typeof import('../../workerSpreadsheet').SpreadsheetEngineStopped;
  export const bindings: typeof import('../../workerSpreadsheet').default;
  export { bindings as default };
}

declare module 'virtual:po-worker-crypto' {
  export const Buffer: typeof import('../../workerCrypto').Buffer;
  export const ECDH: typeof import('../../workerCrypto').ECDH;
  export const randomBytes: typeof import('../../workerCrypto').randomBytes;
  export const timingSafeEqual: typeof import('../../workerCrypto').timingSafeEqual;
  export const createPrivateKey: typeof import('../../workerCrypto').createPrivateKey;
  export const createPublicKey: typeof import('../../workerCrypto').createPublicKey;
  export const generateKeyPairSync: typeof import('../../workerCrypto').generateKeyPairSync;
  export const createHash: typeof import('../../workerCrypto').createHash;
  export const createHmac: typeof import('../../workerCrypto').createHmac;
  export const hkdfSync: typeof import('../../workerCrypto').hkdfSync;
  export const createCipheriv: typeof import('../../workerCrypto').createCipheriv;
  export const createDecipheriv: typeof import('../../workerCrypto').createDecipheriv;
  export const createECDH: typeof import('../../workerCrypto').createECDH;
  export const sign: typeof import('../../workerCrypto').sign;
  export const verify: typeof import('../../workerCrypto').verify;
}
