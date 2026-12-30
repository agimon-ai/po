/** Detached at capture. Source paths are checkout-relative; image paths are session artifacts. */
export interface RenderProvenance {
  readonly selector?: string;
  readonly checkoutRoot: string;
  readonly sourceProjectPath: string;
  readonly renderHostPath: string;
  readonly componentPath?: string;
  readonly storyPath: string;
  readonly storyExport: string;
  readonly componentTitle: string;
  readonly resolvedColorScheme: string;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly capturePolicy: unknown;
  readonly interactionCoverage: unknown;
  readonly incompleteEvidence: readonly (
    | string
    | { readonly kind: string; readonly url?: string; readonly impact: string }
  )[];
  readonly fixtureArgsDigest: string;
  readonly renderContextFingerprint: string;
  readonly frameManifest: readonly {
    readonly frameId: string;
    readonly path: string;
    readonly sha256: string;
    readonly targetIdentity?: unknown;
    readonly stepDescriptor?: unknown;
    readonly [key: string]: unknown;
  }[];
  readonly targetManifestPath?: string;
  readonly targetManifestDigest?: string;
  readonly sourceRoots?: readonly string[];
  readonly styleFiles?: readonly string[];
  readonly principleDocuments?: readonly string[];
  readonly fileDigests?: Readonly<Record<string, string>>;
  readonly toolingVersions?: Readonly<Record<string, string>>;
  readonly platform?: string;
  readonly subsystemId?: string;
}
