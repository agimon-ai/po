import type { FileKind } from '@agimon-ai/po-web-components/text';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

/** A file kind as the reader's language names it; the kind itself stays the filter value. */
export function fileKindLabel(kind: FileKind, t: Translate): string {
  switch (kind) {
    case 'Markdown':
      return t('nativeComponents.fileKind.markdown', 'Markdown');
    case 'Image':
      return t('nativeComponents.fileKind.image', 'Image');
    case 'Code':
      return t('nativeComponents.fileKind.code', 'Code');
    case 'Web page':
      return t('nativeComponents.fileKind.webPage', 'Web page');
    case 'Data':
      return t('nativeComponents.fileKind.data', 'Data');
    case 'Document':
      return t('nativeComponents.fileKind.document', 'Document');
    case 'Other':
      return t('nativeComponents.fileKind.other', 'Other');
    default:
      return kind;
  }
}
