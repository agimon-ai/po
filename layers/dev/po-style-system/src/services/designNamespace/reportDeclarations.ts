export const REPORT_DECLARATIONS = `  interface MetadataResult {
    storyPath: string; appPath: string;
    projectResolution: 'explicit' | 'config' | 'package' | 'workspace';
    exports: { exportName: string; label?: string }[];
  }
  interface Finding {
    kind: 'policy-violation' | 'unsupported-token' | 'unresolved';
    code: string; message: string; filePath?: string; line?: number; value?: string;
  }
  interface Target {
    version: 1; appPath: string; storyPath: string; storyExport: string;
    sourceRoots?: string[]; styleFiles?: string[]; principleDocuments?: string[];
    managedTokens?: string[]; managedTokenPrefixes?: string[];
  }
  interface CheckReport {
    version: 1; status: 'ready' | 'not-ready' | 'incomplete'; target: Target;
    fingerprints: { path: string; sha256: string; bytes: number }[];
    violations: Finding[]; unresolved: Finding[];
    recognized: { value: string; filePath: string; line: number }[];
    coverage: {
      filesChecked: number; bytesChecked: number;
      limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number };
      classValidation: 'static-extraction-only';
      tokenValidation: 'declared-contract' | 'prefixes-only' | 'not-configured';
    };
  }
  interface VerificationResult { current: boolean; stalePaths: string[]; report: CheckReport; }`;
