import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Input,
  SearchIcon,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  TerminalIcon,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useRef, useState } from 'react';

import type { Translate } from './useEnvironmentSettings';
import { checkVariable, parseVariables, tooLarge, type Variable } from './variableImport';

interface Props {
  profile: string;
  variables: Variable[];
  disabled: boolean;
  save: (variables: Variable[]) => Promise<boolean>;
  error?: string;
  t: Translate;
}

type Action = { kind: 'add' | 'import' } | { kind: 'edit' | 'delete'; item: Variable };

export function EnvironmentVariables(props: Props) {
  const { profile, variables, disabled, t } = props;
  const [query, search] = useState('');
  const [action, show] = useState<Action>();
  const trigger = useRef<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  function open(next: Action) {
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    show(next);
  }
  const add = {
    label: t('environment.variables.add', 'Add variable'),
    disabled,
    onAction: () => open({ kind: 'add' }),
  };
  const bulk = {
    label: t('environment.variables.import', 'Import .env'),
    disabled,
    onAction: () => open({ kind: 'import' }),
  };
  const hint = t(
    'environment.variables.hint',
    'New commands in this environment can read these values. Store credentials in Secrets.',
  );
  const placeholder = t('environment.variables.search', 'Search variable names');
  const matches = variables.filter((v) => v.name.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <div ref={panel} tabIndex={-1} className="flex min-w-0 flex-col gap-3">
      {!variables.length ? (
        <EmptyState
          icon={<TerminalIcon />}
          title={t('environment.variables.empty', 'No variables in') + ' ' + profile}
          description={hint}
          action={add}
          secondaryAction={bulk}
        />
      ) : (
        <>
          <SettingsNote>{hint}</SettingsNote>
          <div className="flex flex-wrap gap-2">
            <Input
              type="search"
              aria-label={placeholder}
              placeholder={placeholder}
              value={query}
              className="min-h-11 w-full sm:flex-1"
              onChange={(e) => search(e.target.value)}
            />
            <Button className="min-h-11" variant="outline" disabled={disabled} onClick={bulk.onAction}>
              {bulk.label}
            </Button>
            <Button className="min-h-11" variant="primary" disabled={disabled} onClick={add.onAction}>
              {add.label}
            </Button>
          </div>
          {matches.length ? (
            <SettingsCard>
              {matches.map((item) => (
                <SettingsRow key={item.name} className="flex-wrap">
                  <SettingsRowText className="basis-full font-mono wrap-anywhere sm:basis-0">
                    <SettingsRowTitle className="first-letter:normal-case">{item.name}</SettingsRowTitle>
                    <SettingsRowDescription className="whitespace-pre-wrap first-letter:normal-case">
                      {item.value || t('environment.settings.empty', 'Empty string')}
                    </SettingsRowDescription>
                  </SettingsRowText>
                  <Button
                    className="min-h-11"
                    variant="outline"
                    disabled={disabled}
                    onClick={() => open({ kind: 'edit', item })}
                  >
                    {t('environment.settings.edit', 'Edit')}
                  </Button>
                  <Button
                    className="min-h-11"
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => open({ kind: 'delete', item })}
                  >
                    {t('environment.variables.delete', 'Delete')}
                  </Button>
                </SettingsRow>
              ))}
            </SettingsCard>
          ) : (
            <EmptyState
              icon={<SearchIcon />}
              title={t('environment.variables.noMatch', 'No matching variables')}
              description={t('environment.variables.try', 'Try another name or clear the search.')}
            />
          )}
        </>
      )}
      <Dialog
        open={!!action}
        onOpenChange={(next) => {
          if (!next && !disabled) show(undefined);
        }}
      >
        <DialogContent
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            (trigger.current?.isConnected ? trigger.current : panel.current)?.focus();
          }}
        >
          {action && (
            <VariableEditor
              {...props}
              action={action}
              close={() => show(undefined)}
              saved={() => {
                show(undefined);
                search('');
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function VariableEditor({
  profile,
  variables,
  disabled,
  save,
  error,
  t,
  action,
  close,
  saved,
}: Props & { action: Action; close: () => void; saved: () => void }) {
  const item = 'item' in action ? action.item : undefined;
  const [name, setName] = useState(item?.name ?? '');
  const [value, setValue] = useState(item?.value ?? '');
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const deleting = action.kind === 'delete';
  const importing = action.kind === 'import';
  const others = variables.filter((v) => v !== item);
  const parsed = importing ? parseVariables(value, variables) : undefined;
  const issue = parsed
    ? 'issue' in parsed
      ? parsed.issue
      : undefined
    : deleting
      ? undefined
      : (checkVariable({ name, value }, others) ?? (tooLarge([...others, { name, value }]) ? 'size' : undefined));
  const messages = {
    invalid: t(
      'environment.variables.invalid',
      'Use up to 128 letters, digits or underscores. Start with a letter or underscore.',
    ),
    reserved: t('environment.variables.reserved', 'This name is protected. Use Secrets for credentials.'),
    duplicate: t('environment.variables.duplicate', 'Variable names must be unique, ignoring case.'),
    value: t('environment.variables.long', 'Use up to 8,192 characters without null bytes.'),
    size: t('environment.variables.size', 'Use up to 256 variables and 64 KiB in total.'),
  };
  const titles = {
    add: t('environment.variables.add', 'Add variable'),
    edit: t('environment.variables.edit', 'Edit variable'),
    delete: t('environment.variables.confirm', 'Delete variable?'),
    import: t('environment.variables.import', 'Import .env'),
  };
  const blocked = disabled || reading || failed || !!issue || (parsed && 'preview' in parsed && !parsed.preview.length);
  async function readFile(file: File) {
    setReading(true);
    setFailed(false);
    setValue('');
    try {
      if (file.size > 131072) setFailed(true);
      else setValue(await file.text());
    } catch {
      setFailed(true);
    } finally {
      setReading(false);
    }
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle>{titles[action.kind]}</DialogTitle>
      </DialogHeader>
      <DialogBody className="wrap-anywhere">
        <DialogDescription>
          {profile} ·{' '}
          {deleting
            ? name
            : t('environment.variables.public', 'Values are stored as plain text. Use Secrets for credentials.')}
        </DialogDescription>
        <form
          className="flex flex-col gap-3"
          onSubmit={async (e) => {
            e.preventDefault();
            if (blocked) return;
            setSubmitted(true);
            const next =
              parsed && 'variables' in parsed ? parsed.variables : deleting ? others : [...others, { name, value }];
            if (await save(next)) saved();
          }}
        >
          {importing ? (
            <>
              <label className="flex flex-col gap-1">
                {t('environment.variables.file', 'Choose a .env file (up to 128 KiB)')}
                <Input
                  type="file"
                  disabled={disabled || reading}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void readFile(file);
                  }}
                />
              </label>
              <label className="flex flex-col gap-1">
                {t('environment.variables.paste', 'Or paste one NAME=value per line. Values are literal.')}
                <Textarea
                  className="font-mono"
                  rows={5}
                  disabled={disabled || reading}
                  value={value}
                  onChange={(e) => {
                    setFailed(false);
                    setValue(e.target.value);
                  }}
                />
              </label>
              {failed && (
                <SettingsNote role="alert">
                  {t('environment.variables.failed', 'Could not read this file. Check its size or paste the values.')}
                </SettingsNote>
              )}
              {parsed && 'preview' in parsed && parsed.preview.length > 0 && (
                <div className="flex flex-col gap-2">
                  <SettingsNote>
                    {t('environment.variables.preview', 'Review before importing. Matching names will be replaced.')}
                  </SettingsNote>
                  {parsed.preview.map((v) => (
                    <div key={v.name} className="font-mono whitespace-pre-wrap">
                      {variables.some((other) => other.name.toUpperCase() === v.name.toUpperCase()) && (
                        <strong>{t('environment.variables.replace', 'Replace')} · </strong>
                      )}
                      {v.name}={v.value}
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            !deleting && (
              <>
                <label className="flex flex-col gap-1">
                  {t('environment.variables.name', 'Name')}
                  <Input
                    className="min-h-11 font-mono"
                    disabled={disabled}
                    autoComplete="off"
                    autoCapitalize="none"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  {t('environment.variables.value', 'Value')}
                  <Textarea
                    className="font-mono"
                    disabled={disabled}
                    autoComplete="off"
                    autoCapitalize="none"
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                  />
                </label>
              </>
            )
          )}
          {issue && (!!name || importing || issue === 'size') && (
            <SettingsNote role="alert">
              {parsed && 'line' in parsed && parsed.line ? parsed.line + ': ' : ''}
              {messages[issue]}
            </SettingsNote>
          )}
          {submitted && error && <SettingsNote role="alert">{error}</SettingsNote>}
          <DialogFooter>
            <Button className="min-h-11" type="button" variant="ghost" disabled={disabled} onClick={close}>
              {t('environment.settings.cancel', 'Cancel')}
            </Button>
            <Button
              className="min-h-11"
              type="submit"
              variant={deleting ? 'danger-outline' : 'primary'}
              disabled={blocked}
            >
              {deleting
                ? t('environment.variables.delete', 'Delete')
                : importing
                  ? titles.import
                  : t('environment.settings.save', 'Save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogBody>
    </>
  );
}
