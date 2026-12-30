import { useT } from '@agimon-ai/po-core/native';
import { setStringAsync } from 'expo-clipboard';
import { useEffect, useState } from 'react';
import type { StyleProp, ViewStyle } from 'react-native';

import { CheckIcon, CopyIcon } from '../icons/icons';
import { Button } from './Button';

/** How long the control stays acknowledged before returning to its icon. */
const FEEDBACK_MS = 1500;

type CopyState = 'idle' | 'copied' | 'failed';

function stateLabel(state: CopyState, t: ReturnType<typeof useT>): string {
  if (state === 'copied') return t('nativeComponents.copyButton.copied', 'copied');
  if (state === 'failed') return t('nativeComponents.copyButton.failed', 'copying failed');
  return t('nativeComponents.copyButton.copy', 'copy');
}

export interface CopyButtonProps {
  /** The text the press puts on the clipboard. */
  text: string;
  /** What is copied, announced before the state, such as `path`. */
  label?: string;
  style?: StyleProp<ViewStyle>;
}

/** A quiet icon button that copies text and says, briefly, whether it worked. */
export function CopyButton({ text, label, style }: CopyButtonProps) {
  const [state, setState] = useState<CopyState>('idle');
  const t = useT();
  const action = stateLabel(state, t);

  useEffect(() => {
    if (state === 'idle') return undefined;
    const timer = setTimeout(() => setState('idle'), FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [state]);

  return (
    <Button
      variant="ghost"
      size="icon"
      accessibilityLabel={
        label === undefined ? action : t('nativeComponents.copyButton.withLabel', '{action} {label}', { action, label })
      }
      onPress={() => {
        setStringAsync(text).then(
          (saved) => setState(saved ? 'copied' : 'failed'),
          () => setState('failed'),
        );
      }}
      style={style}
    >
      {state === 'copied' ? <CheckIcon size={12} color="green" /> : <CopyIcon size={12} color="faint" />}
    </Button>
  );
}
