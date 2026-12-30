import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';

import { authorMarkdownFormats, type AuthorMarkdownFormat } from '../_lib/authorMarkdownText';

export function AuthorFormattingSheet({
  open,
  onOpenChange,
  onFormat,
  onDismiss,
  disabled = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onFormat: (format: AuthorMarkdownFormat) => void;
  onDismiss?: () => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent onDismiss={onDismiss}>
        <SheetHeader closeLabel={t('author.ui.closeFormatting', 'Close formatting')}>
          <SheetTitle>{t('author.ui.formatting', 'Formatting')}</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <SheetDescription>
            {t('author.ui.chooseHowToFormatTheSelectedText', 'Choose how to format the selected text.')}
          </SheetDescription>
          {authorMarkdownFormats(t).map(({ format, label }) => (
            <Button key={format} variant="ghost" size="card" disabled={disabled} onPress={() => onFormat(format)}>
              {label}
            </Button>
          ))}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
