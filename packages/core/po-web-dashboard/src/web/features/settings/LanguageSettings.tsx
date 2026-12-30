import { DEFAULT_LOCALE, useT } from '@agimon-ai/po-core/web';
import {
  CheckIcon,
  RadioGroup,
  RadioGroupCard,
  SettingsDescription,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsSection,
  SettingsTitle,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { availableLocales, selectLocale, storedLocale } from '../../stores/localeStore';
import { useWebPluginRegistry } from '../../stores/useWebPluginRegistry';

/** Value of the radio that follows the browser; language tags never take this form. */
const FOLLOW_BROWSER = 'system';

/**
 * The language page, under This app: the choice belongs to this browser, not to any host. Follow the
 * browser, English, or a pack a computer contributes, each named in its own language.
 */
export function LanguageSettings() {
  const t = useT();
  useWebPluginRegistry();
  const [pick, setPick] = useState<string>(() => storedLocale() ?? FOLLOW_BROWSER);
  const options = [
    { value: FOLLOW_BROWSER, label: t('webDashboard.settings.language.system', 'Follow this browser') },
    { value: DEFAULT_LOCALE, label: 'English' },
    ...availableLocales().map((locale) => ({ value: locale.name, label: locale.nativeLabel })),
  ];
  return (
    <SettingsPage data-testid="language-settings">
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.settings.language.title', 'Language')}</SettingsTitle>
        <SettingsDescription>
          {t(
            'webDashboard.settings.language.description',
            'The language Po uses in this browser. It applies straight away and is remembered here.',
          )}
        </SettingsDescription>
      </SettingsHeader>
      <SettingsSection className="@container">
        <RadioGroup
          aria-label={t('webDashboard.settings.language.title', 'Language')}
          data-testid="language-list"
          className="grid grid-cols-1 gap-3 @md:grid-cols-2 @3xl:grid-cols-3"
          value={pick}
          onValueChange={(value: string) => {
            setPick(value);
            selectLocale(value === FOLLOW_BROWSER ? null : value);
          }}
        >
          {options.map((option) => (
            <RadioGroupCard
              key={option.value}
              value={option.value}
              lang={option.value === FOLLOW_BROWSER ? undefined : option.value}
              data-testid={`language-${option.value}`}
              className="flex items-center gap-2 rounded-lg p-3"
            >
              <span className="flex-1 truncate text-base font-semibold text-po-hi">{option.label}</span>
              {option.value === pick ? <CheckIcon className="size-4 shrink-0 text-po-green" /> : null}
            </RadioGroupCard>
          ))}
        </RadioGroup>
        <SettingsNote>
          {t('webDashboard.settings.language.note', 'More languages arrive with language plugins.')}
        </SettingsNote>
      </SettingsSection>
    </SettingsPage>
  );
}
