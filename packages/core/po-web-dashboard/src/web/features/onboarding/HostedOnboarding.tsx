import { useT } from '@agimon-ai/po-core/web';
import { ArrowRightIcon, Button, CheckIcon, Input, Textarea } from '@agimon-ai/po-web-components';

import { FirstRunStep, PoFace } from '../../components/ChoosePoStep';
import { starterPoCopy, type StarterPo } from '../../lib/starterPos';

/** Step 2 of 2. Both fields are optional, and choosing a different Po goes back to step 1. */
export function AboutYouStep({
  po,
  name,
  interests,
  busy = false,
  error,
  onNameChange,
  onInterestsChange,
  onBack,
  onContinue,
}: {
  po: StarterPo;
  name: string;
  interests: string;
  busy?: boolean;
  error?: string;
  onNameChange: (name: string) => void;
  onInterestsChange: (interests: string) => void;
  onBack: () => void;
  onContinue: () => void;
}) {
  const t = useT();
  const copy = starterPoCopy(po, t);
  return (
    <FirstRunStep current={1}>
      <div className="flex flex-col gap-6 rounded-lg border border-po-border-soft bg-po-panel p-8 shadow-sm">
        <header className="flex flex-col items-center gap-2 text-center">
          <span className="relative">
            <PoFace avatar={po.avatar} className="size-20" />
            <span
              aria-hidden="true"
              className="absolute -bottom-0.5 -right-0.5 flex size-6 items-center justify-center rounded-full bg-po-selected text-po-on-selected ring-2 ring-po-panel"
            >
              <CheckIcon className="size-3.5" />
            </span>
          </span>
          <span className="mt-1 text-sm font-medium text-po-dim">
            {t('webDashboard.onboarding.about.ready', '{name} is ready', { name: copy.name })}
          </span>
          <h1 className="text-2xl font-semibold text-po-hi">
            {t('webDashboard.onboarding.about.title', 'Tell {name} about you', { name: copy.name })}
          </h1>
          <p className="text-base text-po-dim">
            {t(
              'webDashboard.onboarding.about.description',
              'Share a little about yourself so you start off as friends, not strangers.',
            )}
          </p>
        </header>
        <label htmlFor="onboarding-name" className="flex flex-col gap-1.5">
          <span className="text-base font-medium text-po-text">{t('webDashboard.onboarding.about.name', 'Name')}</span>
          <Input
            id="onboarding-name"
            value={name}
            maxLength={80}
            placeholder={t('webDashboard.onboarding.about.namePlaceholder', 'What should Po call you?')}
            onChange={(event) => onNameChange(event.target.value)}
          />
        </label>
        <label htmlFor="onboarding-interests" className="flex flex-col gap-1.5">
          <span className="text-base font-medium text-po-text">
            {t('webDashboard.onboarding.about.interests', 'What are you interested in?')}
          </span>
          <Textarea
            id="onboarding-interests"
            value={interests}
            maxLength={400}
            placeholder={t(
              'webDashboard.onboarding.about.interestsPlaceholder',
              'Your work, your hobbies, what you would like help with.',
            )}
            aria-describedby="onboarding-interests-hint"
            onChange={(event) => onInterestsChange(event.target.value)}
            className="min-h-20 resize-none"
          />
          <span id="onboarding-interests-hint" className="text-sm text-po-dim">
            {t(
              'webDashboard.onboarding.about.interestsHint',
              'Optional. {name} uses it to suggest where to start. You can change it later in Settings.',
              { name: copy.name },
            )}
          </span>
        </label>
        {error ? (
          <p role="alert" className="text-sm text-po-red">
            {error}
          </p>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          <Button variant="ghost" size="lg" disabled={busy} onClick={onBack}>
            {t('webDashboard.onboarding.about.back', 'Choose a different Po')}
          </Button>
          <Button variant="primary" size="lg" disabled={busy} onClick={onContinue}>
            {busy ? t('webDashboard.common.saving', 'Saving…') : t('webDashboard.common.continue', 'Continue')}
            <ArrowRightIcon className="size-3.5" />
          </Button>
        </div>
      </div>
    </FirstRunStep>
  );
}
