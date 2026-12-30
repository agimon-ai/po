import { useT } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useState } from 'react';

import { CheckIcon, CopyIcon } from '../icons/icons';
import { cn } from '../lib/cn';
import { Button } from './Button';

/**
 * Puts a piece of text on the clipboard and says so.
 *
 * DESIGN PATTERNS:
 * - Always visible, dimmed. Half the cockpit's surfaces are touched rather
 *   than pointed at, and a control revealed by hover does not exist there.
 * - A refused clipboard is a state, not a crash: the label says the browser
 *   blocked it and the text is still there to select by hand.
 */

/** How long the control stays acknowledged before returning to its icon. */
const FEEDBACK_MS = 1500;

type CopyState = 'idle' | 'copied' | 'failed';

export interface CopyButtonProps {
  /** What lands on the clipboard. */
  text: string;
  /** The idle name, such as "Copy sign-in code", when the surface holds more than one thing to copy. */
  label?: string | undefined;
  className?: string | undefined;
}

export function CopyButton({ text, label: idleLabel, className }: CopyButtonProps) {
  const t = useT();
  const [state, setState] = useState<CopyState>('idle');

  useEffect(() => {
    if (state === 'idle') return;
    const timer = setTimeout(() => setState('idle'), FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [state]);

  const copy = useCallback(() => {
    // An insecure page or a locked-down shell has no clipboard; that is the same blocked state as a refusal.
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
      setState('failed');
      return;
    }
    void navigator.clipboard.writeText(text).then(
      () => setState('copied'),
      () => setState('failed'),
    );
  }, [text]);

  const label =
    state === 'copied'
      ? t('webComponents.copy.copied', 'copied')
      : state === 'failed'
        ? t('webComponents.copy.failed', 'copying was blocked by the browser')
        : (idleLabel ?? t('webComponents.copy.idle', 'copy'));
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      data-testid="copy-button"
      data-state={state}
      title={label}
      aria-label={label}
      onClick={copy}
      className={cn('opacity-60 hover:opacity-100', className)}
    >
      {state === 'copied' ? <CheckIcon className="size-3 text-po-green" /> : <CopyIcon className="size-3" />}
    </Button>
  );
}
