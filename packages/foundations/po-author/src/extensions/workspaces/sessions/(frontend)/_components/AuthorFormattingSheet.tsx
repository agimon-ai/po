import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-web-components';

import { authorMarkdownFormats, type AuthorMarkdownFormat } from '../_lib/authorMarkdownText';

export function AuthorFormattingSheet({
  open,
  onOpenChange,
  onFormat,
  onCloseAutoFocus,
  disabled = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onFormat: (format: AuthorMarkdownFormat) => void;
  onCloseAutoFocus?: (event: Event) => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        className="inset-x-0 bottom-0 top-auto max-h-[70dvh] w-full max-w-none rounded-t-lg border-t data-[state=open]:animate-none!"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <SheetHeader
          closeLabel={t('author.ui.closeFormatting', 'Close formatting')}
          className="[&_button]:relative [&_button]:before:absolute [&_button]:before:-inset-3"
        >
          <SheetTitle>{t('author.ui.formatting', 'Formatting')}</SheetTitle>
        </SheetHeader>
        <SheetBody className="pb-6">
          <SheetDescription>
            {t('author.ui.chooseHowToFormatTheSelectedText', 'Choose how to format the selected text.')}
          </SheetDescription>
          {authorMarkdownFormats(t).map(({ format, label }) => (
            <Button
              key={format}
              variant="ghost"
              className="min-h-11 w-full justify-start text-base"
              disabled={disabled}
              onClick={() => onFormat(format)}
            >
              {label}
            </Button>
          ))}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
