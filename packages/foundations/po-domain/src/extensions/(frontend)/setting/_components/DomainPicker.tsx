import { useT } from '@agimon-ai/po-core/web';
import { Checkbox, Input, Label } from '@agimon-ai/po-web-components';

import type { DomainSummary } from '../../../../types/webDomainSettings';

export interface DomainPickerProps {
  domains: readonly DomainSummary[];
  selected: readonly string[];
  /** A domain typed here is created when the dialog saves. */
  newDomain: string;
  newDomainError?: string;
  onToggle: (domain: string, checked: boolean) => void;
  onNewDomainChange: (value: string) => void;
}

/**
 * Which domains admit a plugin. A domain shows its purpose beside its name, so the choice
 * does not depend on remembering what each name means.
 */
export function DomainPicker({
  domains,
  selected,
  newDomain,
  newDomainError,
  onToggle,
  onNewDomainChange,
}: DomainPickerProps) {
  const t = useT();
  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 text-base font-semibold text-po-hi">{t('domain.ui.domains', 'Domains')}</legend>
      <p className="-mt-2 text-sm text-po-dim">
        {t(
          'domain.ui.leaveEveryDomainUncheckedToKeepItStandalone',
          'Leave every domain unchecked to keep it standalone: it then loads in every session.',
        )}
      </p>
      {domains.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {domains.map((domain) => {
            const id = `domain-picker-${domain.name}`;
            return (
              <li key={domain.name} className="flex items-start gap-2.5">
                <Checkbox
                  id={id}
                  className="mt-0.5"
                  checked={selected.includes(domain.name)}
                  onCheckedChange={(checked) => onToggle(domain.name, checked === true)}
                />
                <Label htmlFor={id} className="flex min-w-0 flex-col items-start gap-0.5 font-normal">
                  <span className="font-mono text-base text-po-text">{domain.name}</span>
                  {domain.description ? <span className="text-sm text-po-dim">{domain.description}</span> : null}
                </Label>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-sm text-po-dim">
          {t('domain.ui.noDomainsYetNameOneBelowOrLeave', 'No domains yet. Name one below, or leave it standalone.')}
        </p>
      )}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="domain-picker-new">{t('domain.ui.newDomain', 'New domain')}</Label>
        <Input
          id="domain-picker-new"
          className="font-mono"
          value={newDomain}
          placeholder={t('domain.ui.writing', 'writing')}
          aria-invalid={newDomainError !== undefined}
          aria-describedby="domain-picker-new-hint"
          onChange={(event) => onNewDomainChange(event.target.value)}
        />
        <p id="domain-picker-new-hint" className={newDomainError ? 'text-sm text-po-red' : 'text-sm text-po-dim'}>
          {newDomainError ??
            t('domain.ui.optionalNameHint', 'Optional. Letters, numbers, dots, dashes or underscores, with no spaces.')}
        </p>
      </div>
    </fieldset>
  );
}
