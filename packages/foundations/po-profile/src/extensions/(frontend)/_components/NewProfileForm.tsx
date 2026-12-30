import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Input,
  Label,
  Panel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@agimon-ai/po-web-components';
import { useId } from 'react';

import { PERSONA_PRESETS } from '../../../constants/personaPresets';
import {
  canCreateProfile,
  type NewProfileFormProps,
  PROFILE_ALIAS_MAX,
  PROFILE_ALIAS_PATTERN,
  PROFILE_NAME_MAX,
} from './profileCreateTypes';

export function NewProfileForm({ value, pending, error, onChange, onCreate, onCancel }: NewProfileFormProps) {
  const t = useT();
  const id = useId();
  const choice = PERSONA_PRESETS.find(({ id: preset }) => preset === value.preset);
  return (
    <Panel asChild>
      <form
        className="flex min-w-0 flex-col divide-y divide-po-border-soft"
        onSubmit={(event) => {
          event.preventDefault();
          if (!pending && canCreateProfile(value)) onCreate();
        }}
      >
        <div className="flex flex-col gap-1 p-5">
          <h2 className="text-lg font-semibold text-po-hi">
            {t('profile.ui.newCoordinatorProfile', 'New coordinator profile')}
          </h2>
          <p className="text-sm leading-relaxed text-po-dim">
            {t(
              'profile.ui.saveAPersonalProfileOnThisComputerThisDoes',
              'Save a personal profile on this computer. This does not start a session or change your default.',
            )}
          </p>
        </div>
        <div className="flex flex-col gap-4 p-5">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-name`}>{t('profile.ui.displayName', 'Display name')}</Label>
            <Input
              id={`${id}-name`}
              required
              // no-untranslated-jsx: ignore - Example profile names and handles are content, not interface labels.
              placeholder="Rhea"
              maxLength={PROFILE_NAME_MAX}
              value={value.displayName}
              disabled={pending}
              onChange={(event) => onChange({ ...value, displayName: event.target.value })}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-alias-input`}>{t('profile.ui.profileId', 'Profile ID')}</Label>
            <Input
              id={`${id}-alias-input`}
              required
              // no-untranslated-jsx: ignore - Example profile names and handles are content, not interface labels.
              placeholder="rhea"
              maxLength={PROFILE_ALIAS_MAX}
              pattern={PROFILE_ALIAS_PATTERN}
              value={value.alias}
              disabled={pending}
              onChange={(event) => onChange({ ...value, alias: event.target.value })}
              aria-describedby={`${id}-alias`}
              className="font-mono"
            />
            <span id={`${id}-alias`} className="text-sm text-po-dim">
              {t('profile.ui.lowercaseLettersNumbersAndHyphens', 'Lowercase letters, numbers, and hyphens.')}
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${id}-preset`}>{t('profile.ui.personality', 'Personality')}</Label>
            <Select
              value={value.preset}
              disabled={pending}
              onValueChange={(nextId) => {
                const preset = PERSONA_PRESETS.find((item) => item.id === nextId);
                if (preset) onChange({ ...value, preset: preset.id });
              }}
            >
              <SelectTrigger
                id={`${id}-preset`}
                aria-describedby={`${id}-preset-help`}
                className="h-auto min-h-8 w-full py-1.5"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PERSONA_PRESETS.map(({ id: presetId, label }) => (
                  <SelectItem key={presetId} value={presetId}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {choice ? (
              <p id={`${id}-preset-help`} className="text-sm text-po-dim">
                {choice.description}
              </p>
            ) : null}
          </div>
          {error ? (
            <p role="alert" className="text-sm text-po-red">
              {error}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap justify-end gap-2 px-5 py-3.5">
          <Button type="button" variant="outline" onClick={onCancel} disabled={pending}>
            {t('profile.ui.cancel', 'Cancel')}
          </Button>
          <Button type="submit" variant="primary" disabled={pending || !canCreateProfile(value)} aria-busy={pending}>
            {pending ? t('profile.ui.creating', 'Creating…') : t('profile.ui.createProfile', 'Create profile')}
          </Button>
        </div>
      </form>
    </Panel>
  );
}
