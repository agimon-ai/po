import { createApiClient, sessionApiAddress, useT, type WebPluginRuntime } from '@agimon-ai/po-core/web';
import { Button, Dot, Switch } from '@agimon-ai/po-web-components';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { useState } from 'react';

import { voiceMediaPageRuntime } from '../../_lib/voiceMediaWakeStore';
import { modeRoutes } from '../_lib/modeRoutes';

const modes = createApiClient(modeRoutes, {
  scopes: ['session'] as const,
  basePath: 'modes',
  transport: (input, init) => browserTransport.fetch(input, init),
  sessionAddress: sessionApiAddress,
});

export type FastComputerUseState = 'off' | 'asking' | 'on' | 'working' | 'no-model';

/** Reads the session status: the state, then what the model is doing. */
export function fastComputerUseState(status: string | undefined): { state: FastComputerUseState; detail?: string } {
  const [word = '', ...rest] = (status ?? '').split(' ');
  if (word === 'asking' || word === 'on' || word === 'no-model') return { state: word };
  if (word === 'working') return { state: 'working', ...(rest.length ? { detail: rest.join(' ') } : {}) };
  return { state: 'off' };
}

export function FastComputerUseView({
  state,
  detail,
  pending = false,
  error,
  onChange,
  onChooseModels,
}: {
  state: FastComputerUseState;
  detail?: string;
  pending?: boolean;
  error?: string;
  onChange: (on: boolean) => void;
  onChooseModels?: () => void;
}) {
  const t = useT();
  const title = t('voice.fast.title', 'Fast computer use');
  const line = {
    off: t('voice.fast.off', 'Allow Po to see, hear and control this Mac for this Live call only.'),
    asking: t('voice.fast.asking', 'Waiting for you to accept the request.'),
    on: t('voice.fast.on', 'On · Whole desktop'),
    working: detail ?? t('voice.fast.working', 'Looking at the screen'),
    'no-model': t('voice.fast.noModel', 'None of your models can see pictures and use tools.'),
  }[state];
  return (
    <div className="flex flex-col gap-2 border-t border-po-border-soft pt-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <strong>{title}</strong>
          <output className="flex items-center gap-2 text-sm text-po-dim">
            {state === 'working' && <Dot tone="green" pulse />}
            <span className="min-w-0">{line}</span>
          </output>
        </div>
        <Switch
          aria-label={title}
          checked={state !== 'off' && state !== 'no-model'}
          disabled={pending}
          onCheckedChange={onChange}
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-po-yellow">
          {error}
        </p>
      )}
      {state === 'no-model' && onChooseModels && (
        <Button variant="outline" size="sm" className="self-start" onClick={onChooseModels}>
          {t('voice.fast.chooseModels', 'Choose models')}
        </Button>
      )}
    </div>
  );
}

export function FastComputerUse({
  sessionId,
  status,
  openSettings,
}: {
  sessionId: string;
  status: string | undefined;
  openSettings?: (section: string) => void;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const change = async (on: boolean) => {
    setPending(true);
    setError(undefined);
    try {
      if (on) {
        const runtime = voiceMediaPageRuntime.store.state as
          | { invoke?: WebPluginRuntime['invokeServerMethod'] }
          | undefined;
        if (!runtime?.invoke) throw new Error('Voice is not connected.');
        const mount = { scope: 'session', sessionId } as const;
        await runtime.invoke({ mount, service: 'voice', method: 'fastSwitch', input: {} });
        return;
      }
      const result = await modes.session(sessionId).action({
        body: { mode: 'voice-auto', action: 'fast-off' },
      });
      if (!result.ok) throw new Error(result.error);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  };
  return (
    <FastComputerUseView
      {...fastComputerUseState(status)}
      pending={pending}
      error={error}
      onChange={(on) => void change(on)}
      onChooseModels={openSettings ? () => openSettings('voice') : undefined}
    />
  );
}
