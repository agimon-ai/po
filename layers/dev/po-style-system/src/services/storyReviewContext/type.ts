export interface StoryReviewInput {
  storyPath?: string;
  storyExport?: string;
  componentName?: string;
  storyName?: string;
  appPath?: string;
  selector?: string;
  width?: number;
  height?: number;
  darkMode?: boolean;
  args?: Record<string, unknown>;
}

export interface StoryReviewContext {
  readonly checkoutRoot: string;
  readonly sourceProjectPath: string;
  readonly renderHostPath: string;
  readonly componentPath?: string;
  readonly storyPath: string;
  readonly storyExport: string;
  readonly componentTitle: string;
  readonly mockup: boolean;
  readonly subsystemId: string;
  readonly subsystemLabel: string;
  readonly brand?: string;
  readonly platform: 'web' | 'native-rnw';
  readonly presets: readonly string[];
  readonly colorScheme: 'light' | 'dark';
  readonly viewport: { readonly width: number; readonly height: number };
  readonly selector?: string;
  readonly args: Readonly<Record<string, unknown>>;
  readonly guidelines: readonly { readonly path: string; readonly text: string }[];
  readonly rubric: readonly { readonly id: string; readonly rule: string; readonly severity?: 'warn' | 'error' }[];
  readonly rubricMode: 'extend' | 'replace';
  readonly themeVerification: 'verified' | 'unverified';
  readonly warnings: readonly string[];
  readonly fileDigests: Readonly<Record<string, string>>;
  readonly fixtureArgsDigest: string;
  readonly renderContextFingerprint: string;
}
export type StoryReviewResolution =
  | { status: 'ready'; context: StoryReviewContext }
  | {
      status:
        | 'missing-story'
        | 'ambiguous-story'
        | 'ambiguous-subsystem'
        | 'missing-subsystem'
        | 'incompatible-host'
        | 'unresolved-role';
      warning: string;
      candidates: readonly (
        | { storyPath: string; storyExport: string; subsystemId: string }
        | { appPath: string; subsystemId: string; brand?: string }
      )[];
    };
