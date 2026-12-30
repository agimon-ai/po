import { useT } from '@agimon-ai/po-core/web';
import { Button, Input } from '@agimon-ai/po-web-components';
import { useState } from 'react';

export interface McpSecretPromptProps {
  server: string;
  /** The `${vault:NAME}` name the server is waiting for. */
  name: string;
  disabled?: boolean;
  pending?: boolean;
  /** The session's refusal, shown as written. */
  error?: string;
  onSubmit: (value: string) => Promise<boolean> | void;
}

/**
 * A gentle ask for one missing secret: rose, because the server waits for the person rather than
 * failing. The input is masked and is cleared once the value is handed over.
 */
export function McpSecretPrompt({
  server,
  name,
  disabled = false,
  pending = false,
  error,
  onSubmit,
}: McpSecretPromptProps) {
  const t = useT();
  const [value, setValue] = useState('');
  const inputId = `mcp-secret-${server}-${name}`;
  const hintId = `${inputId}-hint`;
  const secretKey = `${server}\0${name}`;
  const [prevSecretKey, setPrevSecretKey] = useState(secretKey);
  if (prevSecretKey !== secretKey) {
    setPrevSecretKey(secretKey);
    setValue('');
  }
  return (
    <form
      data-testid={`context-mcp-secret-${server}-${name}`}
      className="flex flex-col gap-1.5 rounded-md border border-po-edge-magenta bg-po-tint-magenta px-2.5 py-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (value === '' || disabled || pending) return;
        const submitted = value;
        const result = onSubmit(submitted);
        if (result && typeof result.then === 'function') {
          void result.then((ok) => {
            if (ok) setValue((current) => (current === submitted ? '' : current));
          });
        } else {
          setValue('');
        }
      }}
    >
      <label htmlFor={inputId} className="text-sm text-po-text">
        <span className="font-semibold text-po-magenta">{t('mcp.ui.needsSecret', 'Needs secret')}</span>{' '}
        <span className="font-mono text-po-hi">{name}</span>
      </label>
      <div className="flex min-w-0 items-center gap-2">
        <Input
          id={inputId}
          type="password"
          size="xs"
          autoComplete="off"
          spellCheck={false}
          className="min-w-0 flex-1"
          value={value}
          placeholder={t('mcp.ui.pasteTheValue', 'Paste the value')}
          aria-describedby={hintId}
          aria-invalid={error !== undefined}
          disabled={disabled || pending}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button type="submit" variant="outline" size="xs" disabled={value === '' || disabled || pending}>
          {pending ? t('mcp.ui.saving', 'saving...') : t('mcp.ui.save', 'save')}
        </Button>
      </div>
      <p id={hintId} className={`text-sm ${error ? 'text-po-red' : 'text-po-dim'}`}>
        {error ??
          t(
            'mcp.ui.poKeepsItInTheVaultNeverShowsIt',
            'Po keeps it in the vault, never shows it again, and reconnects {server}.',
            { server: server },
          )}
      </p>
    </form>
  );
}
