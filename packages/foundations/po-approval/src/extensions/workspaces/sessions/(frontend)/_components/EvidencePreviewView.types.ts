/** What the preview shows. Html content is a document already built by `buildPinnedHtmlReportDocument`. */
export type EvidencePreviewBody =
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'ready';
      readonly label: string;
      readonly mimeType: string;
      readonly encoding: 'utf8' | 'base64';
      readonly content: string;
      readonly sizeBytes: number;
      readonly sha256: string;
      readonly truncated?: boolean;
    }
  | { readonly kind: 'failed'; readonly message: string };
