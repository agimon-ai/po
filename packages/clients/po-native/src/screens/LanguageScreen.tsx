import { DEFAULT_LOCALE, type LocaleTag, t } from '@agimon-ai/po-core/native';

import { CardOption } from './SettingsFields';
import { Group, SectionPage } from './SettingsScreen';

export interface LanguageScreenProps {
  /** The picked language; absent follows the phone. */
  locale?: LocaleTag;
  /** Language packs the person's computers contribute; English is always offered. */
  locales: readonly { readonly name: LocaleTag; readonly nativeLabel: string }[];
  onLocale: (locale: LocaleTag | undefined) => void;
}

/** The name the Settings list shows for the language this phone uses. */
export function languageLabel(locale: LocaleTag | undefined, locales: LanguageScreenProps['locales']): string {
  if (locale === undefined) return t('native.language.system', 'Use the phone language');
  if (locale === DEFAULT_LOCALE) return 'English';
  return locales.find((option) => option.name === locale)?.nativeLabel ?? locale;
}

/** The language Po uses on this phone. It belongs to the phone, not to any computer. */
export function LanguageScreen({ locale, locales, onLocale }: LanguageScreenProps) {
  const options = [
    { name: undefined, title: t('native.language.system', 'Use the phone language') },
    { name: DEFAULT_LOCALE, title: 'English' },
    ...locales.map((option) => ({ name: option.name, title: option.nativeLabel })),
  ];
  return (
    <SectionPage
      lede={t('native.language.lede', 'The language Po uses on this phone. It applies at once and is remembered here.')}
    >
      <Group
        label={t('native.language.title', 'Language')}
        hint={t('native.language.hint', 'More languages arrive with the language plugins on your computers.')}
      >
        {options.map((option, index) => (
          <CardOption
            key={option.name ?? 'system'}
            title={option.title}
            selected={option.name === locale}
            onPress={() => onLocale(option.name)}
            last={index === options.length - 1}
          />
        ))}
      </Group>
    </SectionPage>
  );
}
