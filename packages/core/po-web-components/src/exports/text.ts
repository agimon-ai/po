export { ansiSpans, type AnsiSpan } from '../lib/ansiSpans';
export { collapseLines } from '../lib/collapse';
export { qrMatrix } from '../lib/qrMatrix';
export {
  ageLabel,
  fileAssetPath,
  type FileFilters,
  type FileItem,
  type FileKind,
  fileKind,
  type FileLayout,
  type FileModified,
  filePreviewMode,
  type FileSort,
  type FileSortDirection,
  type FileStatus,
  type FileStatusFilter,
  type FileTextPreview,
  fileTree,
  type FileTreeRow,
  filterFiles,
  isFileLayout,
  modifiedLabel,
  newestFiles,
  sizeLabel,
  sortFiles,
} from '../lib/files';
export {
  type BoundedFileSource,
  boundedFileSource,
  type FileRangeLoader,
  rangedFileBlob,
  readMediaBytes,
} from '../lib/fileDownload';
export { type GrammarKey } from '../lib/editorLanguage';
export { fenceGrammarOf, MERMAID_LANGUAGE } from '../lib/fenceGrammar';
export { hashlineGroups, hashlineGroupsKey } from '../lib/hashlineHighlight';
export {
  hashlineBody,
  type HashlineSnippet,
  hashlineSnippet,
  type PresentedLine,
  resultTextLines,
} from '../lib/hashlineView';
export { inlineProfileIcon, parseProfileCatalog } from '../lib/profilePicker';
export { buildReviewPrompt } from '../lib/review';
export { clockRefreshMs, clockText, formatRunDuration } from '../lib/runDuration';
export { detectGrammar, highlightToLines, type SyntaxSpan, type SyntaxToken } from '../lib/syntaxHighlight';
export type { ReviewComment } from '../types/diff';
export { deviceCategories, remoteSessionLabel } from '../lib/deviceLabels';
