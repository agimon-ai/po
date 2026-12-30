/** What the report body shows. `ready` carries a document already built by `buildPinnedHtmlReportDocument`. */
export type ApprovalReportBody =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly html: string; readonly omittedImages: readonly string[] }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'failed'; readonly message: string };

/** Where the request stands while the report is open. */
export type ApprovalReportStatus =
  | { readonly kind: 'pending' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'decided'; readonly label: string };
