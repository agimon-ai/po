import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
} from '@agimon-ai/po-web-components';

export interface NewDomainDialogProps {
  open: boolean;
  name: string;
  description: string;
  /** Why the name can't be used, such as a domain that already has it. */
  nameError?: string;
  onOpenChange: (open: boolean) => void;
  onNameChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onSubmit: () => void;
}

/** Settings > Plugins > New domain: name a domain and say what it is for. Plugins are added after. */
export function NewDomainDialog({
  open,
  name,
  description,
  nameError,
  onOpenChange,
  onNameChange,
  onDescriptionChange,
  onSubmit,
}: NewDomainDialogProps) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent width="sm" aria-describedby="new-domain-description">
        <DialogHeader dismissible closeLabel={t('domain.ui.close', 'Close')}>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <DialogTitle>{t('domain.ui.newDomain', 'New domain')}</DialogTitle>
            <DialogDescription id="new-domain-description">
              {t(
                'domain.ui.aSessionThatPicksThisDomainLoadsIts',
                'A session that picks this domain loads its plugins. You add plugins next.',
              )}
            </DialogDescription>
          </div>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          <DialogBody className="gap-4 px-4 py-4 sm:px-5 sm:py-5">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="new-domain-name">{t('domain.ui.name', 'Name')}</Label>
              <Input
                id="new-domain-name"
                className="font-mono"
                value={name}
                placeholder={t('domain.ui.writing', 'writing')}
                required
                aria-invalid={nameError !== undefined}
                aria-describedby="new-domain-name-hint"
                onChange={(event) => onNameChange(event.target.value)}
              />
              <p id="new-domain-name-hint" className={nameError ? 'text-sm text-po-red' : 'text-sm text-po-dim'}>
                {nameError ?? t('domain.ui.nameHint', 'Letters, numbers, dots, dashes or underscores, with no spaces.')}
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="new-domain-description-input">{t('domain.ui.description', 'Description')}</Label>
              <Input
                id="new-domain-description-input"
                value={description}
                placeholder={t('domain.ui.draftingAndEditingLongFormText', 'Drafting and editing long-form text')}
                aria-describedby="new-domain-description-hint"
                onChange={(event) => onDescriptionChange(event.target.value)}
              />
              <p id="new-domain-description-hint" className="text-sm text-po-dim">
                {t(
                  'domain.ui.optionalShownWhenSomeonePicksADomainFor',
                  'Optional. Shown when someone picks a domain for a session.',
                )}
              </p>
            </div>
          </DialogBody>
          <DialogFooter variant="bar" className="justify-end">
            <div className="flex shrink-0 items-center gap-2 py-1.5">
              <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                {t('domain.ui.cancel', 'Cancel')}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={name.trim() === '' || nameError !== undefined}
              >
                {t('domain.ui.createDomain', 'Create domain')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
