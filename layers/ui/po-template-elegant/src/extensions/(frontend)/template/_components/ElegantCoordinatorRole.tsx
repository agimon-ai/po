import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  RadioGroup,
  RadioGroupItem,
} from '@agimon-ai/po-web-components';
import { type CSSProperties, useState } from 'react';

export function ElegantCoordinatorRole({
  name,
  coordinator,
  assistant,
  initialRole,
  style,
  blocked,
  close,
  review,
}: {
  name: string;
  coordinator: boolean;
  assistant: boolean;
  initialRole?: string;
  style?: CSSProperties;
  blocked?: boolean;
  close: () => void;
  review: (role: string) => void;
}) {
  const t = useT();
  const current = coordinator ? 'coordinator' : assistant ? 'assistant' : 'session';
  const [selected, select] = useState(initialRole ?? current);
  const title = t('templateElegant.card.changeRole', 'Change role');
  const unchanged = selected === current && !(coordinator && !assistant);
  const options = [
    {
      value: 'session',
      label: t('templateElegant.card.sessionBadge', 'Session'),
      description: t(
        'templateElegant.card.disableRoles',
        'Turn off both Coordinator and Assistant. Stop scheduled Assistant wakes.',
      ),
    },
    {
      value: 'assistant',
      label: t('templateElegant.card.assistantBadge', 'Assistant'),
      description:
        coordinator && assistant
          ? t(
              'templateElegant.card.keepAssistant',
              'Stop coordinating. Keep Assistant on and preserve its wake settings.',
            )
          : coordinator
            ? t('templateElegant.card.switchToAssistant', 'Stop coordinating and turn on Assistant.')
            : assistant
              ? t('templateElegant.card.stayAssistant', 'Keep Assistant on and preserve its wake settings.')
              : t('templateElegant.card.enableAssistant', 'Turn on Assistant without changing the coordinator.'),
    },
    {
      value: 'coordinator',
      label: t('templateElegant.card.coordinatorBadge', 'Coordinator'),
      description: coordinator
        ? assistant
          ? t('templateElegant.card.keepCoordinator', 'Keep coordinating this workspace with Assistant on.')
          : t('templateElegant.card.restoreCoordinator', 'Keep coordinating this workspace and turn on Assistant.')
        : t('templateElegant.card.takeCoordinator', 'Coordinate this workspace with Assistant on.'),
    },
  ];
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent width="sm" style={style}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {coordinator
              ? t('templateElegant.card.isCoordinator', '{name} is the coordinator.', { name })
              : t('templateElegant.card.roleSession', 'Session: {name}', { name })}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <RadioGroup aria-label={title} value={selected} onValueChange={select}>
            {options.map(({ value, label, description }) => (
              <label key={value} className="flex cursor-pointer items-center gap-3 border-b border-po-border py-3">
                <RadioGroupItem value={value} aria-label={label} />
                <span>
                  {label}
                  <span className="block text-sm text-po-dim">{description}</span>
                </span>
              </label>
            ))}
          </RadioGroup>
          <DialogFooter>
            <Button variant="ghost" onClick={close}>
              {t('templateElegant.card.cancel', 'Cancel')}
            </Button>
            <Button variant="primary" disabled={blocked || unchanged} onClick={() => review(selected)}>
              {t('templateElegant.card.reviewChange', 'Review change')}
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
