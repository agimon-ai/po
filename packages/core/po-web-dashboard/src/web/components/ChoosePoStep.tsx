import { useT } from '@agimon-ai/po-core/web';
import { ArrowRightIcon, Badge, Button, Spinner } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { START_HERE, starterPoCopy, type StarterPo } from '../lib/starterPos';

export function PoFace({ avatar, className }: { avatar: string; className: string }) {
  return <img src={avatar} alt="" aria-hidden="true" className={`shrink-0 rounded-full ${className}`} />;
}

/** The centred first-run column, with one dot per step when it is one of two. */
export function FirstRunStep({
  current,
  wide = false,
  dots = true,
  children,
}: {
  current: 0 | 1;
  wide?: boolean;
  dots?: boolean;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-4 py-10">
      <section className={`flex w-full flex-col gap-6 ${wide ? 'max-w-4xl' : 'max-w-xl'}`}>
        {children}
        {dots ? (
          <ol aria-label={t('webDashboard.onboarding.steps', 'Setup steps')} className="flex justify-center gap-2">
            {[0, 1].map((index) => (
              <li
                key={index}
                aria-current={index === current ? 'step' : undefined}
                className={`size-1.5 rounded-full ${index === current ? 'bg-po-selected' : 'bg-po-border-soft'}`}
              />
            ))}
          </ol>
        ) : null}
      </section>
    </div>
  );
}

// Three cards on the first row and two centred under them, so no Po sits alone.
const GRID_PLACE = ['', '', '', 'sm:col-start-2', ''];

/** Step 1 of 2, or the whole choice when `standalone`. One click on a Po sets everything up; there is nothing else to confirm. */
export function ChoosePoStep({
  pos,
  settingUpId,
  failed,
  failedAction,
  standalone = false,
  onChoose,
}: {
  pos: readonly StarterPo[];
  settingUpId?: string;
  /** The Po that could not get ready; its card says why and can be clicked again. */
  failed?: { id: string; error: string };
  /** Recovery action shown below the grid when a Po could not start (e.g. Settings > Providers). */
  failedAction?: { label: string; onClick: () => void };
  /** The choice on its own, outside the two-step sign-up: no step count. */
  standalone?: boolean;
  onChoose: (po: StarterPo) => void;
}) {
  const t = useT();
  return (
    <FirstRunStep current={0} wide dots={!standalone}>
      <header className="flex flex-col items-center gap-2 text-center">
        {standalone ? null : (
          <span className="text-sm text-po-dim">{t('webDashboard.onboarding.choose.step', 'Step 1 of 2')}</span>
        )}
        <h1 className="text-2xl font-semibold text-po-hi">
          {t('webDashboard.onboarding.choose.title', 'Who would you like by your side?')}
        </h1>
        <p className="text-base text-po-dim">
          {t('webDashboard.onboarding.choose.description', 'Each Po is ready to go. You can meet the others any time.')}
        </p>
      </header>
      <ul className="grid gap-3 sm:grid-cols-6">
        {pos.map((po, index) => {
          const copy = starterPoCopy(po, t);
          const settingUp = po.id === settingUpId;
          const error = po.id === failed?.id ? failed.error : undefined;
          return (
            <li key={po.id} className={`sm:col-span-2 ${GRID_PLACE[index] ?? ''}`}>
              <Button
                variant="outline"
                size="card"
                aria-busy={settingUp}
                aria-label={t('webDashboard.onboarding.choose.label', 'Choose {name}, your {role}', {
                  name: copy.name,
                  role: copy.role.toLowerCase(),
                })}
                disabled={settingUpId !== undefined && !settingUp}
                onClick={() => {
                  if (settingUpId === undefined) onChoose(po);
                }}
                // Extra top padding leaves headroom for the hop, which rises a quarter of the avatar.
                className={`group relative h-full items-center gap-2 rounded-lg px-4 pb-5 pt-8 text-center hover:bg-po-selected/5 focus-visible:bg-po-selected/5 ${
                  settingUp ? 'border-po-selected bg-po-selected/5' : error ? 'border-po-edge-red' : ''
                }`}
              >
                {po.id === START_HERE ? (
                  <Badge tone="green" size="xs" className="absolute right-3 top-3">
                    {t('webDashboard.onboarding.choose.startHere', 'Start here')}
                  </Badge>
                ) : null}
                {/* Po lifts on hover and hops while getting ready; both stop under reduced motion. */}
                <PoFace
                  avatar={po.avatar}
                  className={`size-20 transition-transform duration-200 motion-safe:group-hover:-translate-y-1 motion-safe:group-hover:scale-105 ${
                    settingUp ? 'motion-safe:animate-bounce' : ''
                  }`}
                />
                <span className="text-lg font-semibold text-po-hi">{copy.name}</span>
                <Badge size="sm">{copy.role}</Badge>
                <span className="text-sm text-po-dim">{copy.purpose}</span>
                {settingUp ? (
                  <span className="mt-1 flex items-center gap-1.5 text-sm font-medium text-po-green">
                    <Spinner
                      label={t('webDashboard.onboarding.choose.gettingReadyLabel', 'Getting {name} ready', {
                        name: copy.name,
                      })}
                      className="size-3.5"
                    />
                    {t('webDashboard.onboarding.choose.gettingReady', 'Getting {name} ready…', { name: copy.name })}
                  </span>
                ) : error ? (
                  <span role="alert" className="mt-1 text-sm text-po-red">
                    {error}
                  </span>
                ) : (
                  // Always shown, so a tap on a phone is as obvious as a hover with a mouse.
                  <span
                    aria-hidden="true"
                    className="mt-1 flex items-center gap-1.5 text-sm font-medium text-po-dim transition-colors group-hover:text-po-green group-focus-visible:text-po-green"
                  >
                    {t('webDashboard.onboarding.choose.choose', 'Choose {name}', { name: copy.name })}
                    <ArrowRightIcon className="size-3.5" />
                  </span>
                )}
              </Button>
            </li>
          );
        })}
      </ul>
      {failed && failedAction ? (
        <div className="flex justify-center">
          <Button variant="primary" size="md" onClick={failedAction.onClick}>
            {failedAction.label}
            <ArrowRightIcon className="size-3.5" />
          </Button>
        </div>
      ) : null}
    </FirstRunStep>
  );
}
