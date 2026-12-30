import { useT, type OnboardingProps } from '@agimon-ai/po-core/web';
import { Button, SetupRow } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { CODEX_PROVIDER } from '../../../../constants/imagegen';

/**
 * Image maker's own setup body. The host draws the frame, status and destination around it; this
 * only explains the one thing Image maker needs and hands the sign-in to the host's own flow.
 */
export function ImageMakerSetup({ signIn, onComplete }: OnboardingProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  const start = async (): Promise<void> => {
    setBusy(true);
    setFailed(false);
    const outcome = await signIn(CODEX_PROVIDER);
    setBusy(false);
    if (outcome === 'signed-in') onComplete();
    else setFailed(outcome === 'failed');
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-base leading-relaxed text-po-text">
        {t(
          'imageGen.setup.explanation',
          'Image maker uses your ChatGPT account to make pictures. Each picture counts toward your ChatGPT plan.',
        )}
      </p>
      <p className="text-sm leading-relaxed text-po-dim">
        {t(
          'imageGen.setup.codex',
          'Image maker uses your OpenAI Codex sign-in. You do not need to select a chat model.',
        )}
      </p>
      <SetupRow
        title={t('imageGen.setup.title', 'OpenAI Codex')}
        description={t('imageGen.setup.consent', "Nothing is shared until you agree on ChatGPT's own page.")}
      >
        <Button variant="primary" disabled={busy} onClick={() => void start()}>
          {t('imageGen.setup.signIn', 'Sign in with ChatGPT')}
        </Button>
      </SetupRow>
      {failed ? (
        <p role="status" className="text-sm text-po-dim">
          {t('imageGen.setup.failed', "The sign-in didn't finish. Try again whenever you're ready.")}
        </p>
      ) : null}
    </div>
  );
}
