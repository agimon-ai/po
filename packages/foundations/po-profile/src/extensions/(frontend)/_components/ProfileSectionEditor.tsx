import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Input,
  Label,
  LockIcon,
  Panel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from '@agimon-ai/po-web-components';
import { type FormEvent, useCallback, useId } from 'react';

import {
  prepareSectionSave,
  profileSectionCopy,
  sectionIsDirty,
  type ProfileSectionEditorProps,
  type SectionField,
} from './profileSectionTypes';

/** Radix reserves an empty string for "no value", so the cleared choice travels under this key. */
const NONE_VALUE = '__none__';

function StatusLine({ status, message, onReload }: Pick<ProfileSectionEditorProps, 'status' | 'message' | 'onReload'>) {
  const t = useT();
  if (status === 'conflict') {
    return (
      <div className="flex flex-wrap items-center gap-3 rounded-md border border-po-edge-yellow bg-po-tint-yellow p-3 text-sm text-po-hi">
        <p className="min-w-0 flex-1 leading-relaxed">
          <span className="font-semibold">{t('profile.ui.theFileChanged', 'The file changed.')}</span>
          {message ??
            t(
              'profile.ui.changesKeptReloadBeforeSaving',
              'Your changes are kept here. Reload to see the latest version before saving.',
            )}
        </p>
        {onReload ? (
          <Button type="button" variant="outline" size="sm" className="bg-po-panel" onClick={onReload}>
            {t('profile.ui.reloadLatest', 'Reload latest')}
          </Button>
        ) : null}
      </div>
    );
  }
  if (status === 'failed') {
    return (
      <p className="text-sm text-po-red">
        {message ??
          t(
            'profile.ui.sectionSaveFailedChangesKept',
            'Po could not save this section. Your changes are still here. Try again.',
          )}
      </p>
    );
  }
  if (status === 'saving') return <p className="text-sm text-po-dim">{t('profile.ui.savingCopy', 'Saving…')}</p>;
  if (status === 'saved')
    return (
      <p className="text-sm text-po-green">
        {t('profile.ui.savedChangesApplyToNewSessions', 'Saved. Changes apply to new sessions.')}
      </p>
    );
  return (
    <p className="text-sm text-po-dim">{t('profile.ui.changesApplyToNewSessions', 'Changes apply to new sessions.')}</p>
  );
}

function FieldControl({
  field,
  id,
  value,
  invalid,
  disabled,
  describedBy,
  onChange,
}: {
  field: SectionField;
  id: string;
  value: string;
  invalid: boolean;
  disabled: boolean;
  describedBy?: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  if (field.kind === 'select') {
    return (
      <Select
        value={value === '' ? NONE_VALUE : value}
        onValueChange={(next) => onChange(next === NONE_VALUE ? '' : next)}
        disabled={disabled}
      >
        <SelectTrigger
          id={id}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          className="h-auto min-h-8 w-full py-1.5"
        >
          <SelectValue placeholder={t('profile.ui.choose', 'Choose')} />
        </SelectTrigger>
        <SelectContent>
          {field.clearLabel ? <SelectItem value={NONE_VALUE}>{field.clearLabel}</SelectItem> : null}
          {field.options?.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }
  const shared = {
    id,
    value,
    disabled,
    placeholder: field.placeholder,
    'aria-invalid': invalid,
    'aria-describedby': describedBy,
    onChange: (event: { target: { value: string } }) => onChange(event.target.value),
  };
  return field.kind === 'textarea' ? (
    <Textarea {...shared} rows={field.rows ?? 3} className="resize-y" />
  ) : (
    <Input {...shared} className="data-mono:font-mono" data-mono={field.mono ? '' : undefined} />
  );
}

/** One section's form. It draws the draft and reports intent: the caller owns saving and decides what saved means. */
export function ProfileSectionEditor({
  focusOnMount,
  ...props
}: ProfileSectionEditorProps & { focusOnMount?: boolean }) {
  const t = useT();
  const { values, baseline, errors = {}, status, message, fixedRows } = props;
  const section = profileSectionCopy(props.section, t);
  const baseId = useId();
  const focusTitle = useCallback(
    (heading: HTMLHeadingElement | null) => {
      if (focusOnMount) heading?.focus();
    },
    [focusOnMount],
  );
  const dirty = sectionIsDirty(section, values, baseline);
  const locked = status === 'saving' || status === 'conflict';

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (locked) return;
    const result = prepareSectionSave(section, values, baseline, t);
    if (result.ok) props.onSave();
    else if (Object.keys(result.errors).length > 0) props.onInvalid(result.errors);
  };

  return (
    <Panel asChild>
      <form
        noValidate
        aria-label={t('profile.ui.editSection', 'Edit {title}', { title: section.title })}
        onSubmit={submit}
        className="flex min-w-0 flex-col divide-y divide-po-border-soft"
      >
        <div className="flex flex-col gap-1 p-5">
          <h3
            ref={focusTitle}
            tabIndex={focusOnMount ? -1 : undefined}
            className="text-lg font-semibold text-po-hi outline-none focus-visible:ring-2 focus-visible:ring-po-green/70"
          >
            {section.title}
          </h3>
          <p className="text-sm leading-relaxed text-po-dim">{section.description}</p>
        </div>
        <div className="flex flex-col gap-4 p-5">
          {fixedRows?.length ? (
            <dl className="divide-y divide-po-border-soft rounded-md bg-po-deep">
              {fixedRows.map((row) => (
                <div
                  key={row.label}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-sm"
                >
                  <dt className="flex items-center gap-1.5 text-po-dim">
                    <LockIcon aria-hidden className="size-3.5 shrink-0" />
                    <span>{row.label}</span>
                  </dt>
                  <dd className="min-w-0 break-words font-medium text-po-hi">{row.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {section.fields.map((field) => {
            const id = `${baseId}-${field.key}`;
            const error = errors[field.key];
            const describedBy = error ? `${id}-error` : field.help ? `${id}-help` : undefined;
            return (
              <div key={field.key} className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor={id}>{field.label}</Label>
                <FieldControl
                  field={field}
                  id={id}
                  value={values[field.key] ?? ''}
                  invalid={error !== undefined}
                  disabled={locked}
                  describedBy={describedBy}
                  onChange={(value) => props.onChange(field.key, value)}
                />
                {error ? (
                  <p id={`${id}-error`} className="text-sm text-po-red">
                    {error}
                  </p>
                ) : field.help ? (
                  <p id={`${id}-help`} className="text-sm text-po-dim">
                    {field.help}
                  </p>
                ) : null}
              </div>
            );
          })}
          {status === 'conflict' || status === 'failed' ? (
            <div role="status" aria-live="polite" className="min-w-0">
              <StatusLine status={status} message={message} onReload={props.onReload} />
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
          <div role="status" aria-live="polite" className="min-w-0 flex-1">
            {status === 'conflict' || status === 'failed' ? null : (
              <StatusLine status={status} message={message} onReload={props.onReload} />
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={props.onCancel}>
              {t('profile.ui.cancel', 'Cancel')}
            </Button>
            <Button type="submit" variant="primary" disabled={!dirty || locked}>
              {t('profile.ui.save', 'Save')}
            </Button>
          </div>
        </div>
      </form>
    </Panel>
  );
}
