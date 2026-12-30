import { DEFAULT_LOCALE, useLocale, useT } from '@agimon-ai/po-core/web';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@agimon-ai/po-web-components';
import { useState, type ReactElement } from 'react';

import { availableLocales, selectLocale, storedLocale } from '../stores/localeStore';
import { useWebPluginRegistry } from '../stores/useWebPluginRegistry';

/** Value of the item that follows the browser; language tags never take this form. */
const FOLLOW_BROWSER = 'system';

/**
 * A quick language switch with the same choices as the Language page: follow the browser, English,
 * or a pack a computer contributes, each named in its own language. The caller draws the trigger so
 * it matches its neighbours from the accessible label and the current language name.
 */
export function LanguageMenu({
  children,
  defaultOpen,
  followBrowser = true,
  locales,
}: {
  /** Draws the trigger from its accessible label and the current language's own name. */
  children: (label: string, language: string) => ReactElement;
  /** Start with the menu open, as a story shows it. */
  defaultOpen?: boolean | undefined;
  /** Offer "Follow this browser"; onboarding lists explicit languages only. */
  followBrowser?: boolean;
  /** Packs to list instead of the registry's, as a story shows them. */
  locales?: readonly { name: string; nativeLabel: string }[] | undefined;
}) {
  const t = useT();
  useWebPluginRegistry();
  const locale = useLocale();
  // Following the browser may leave the language unchanged, so the pick is kept here too.
  const [pick, setPick] = useState<string>(() => storedLocale() ?? FOLLOW_BROWSER);
  const options = [
    ...(followBrowser
      ? [{ value: FOLLOW_BROWSER, label: t('webDashboard.settings.language.system', 'Follow this browser') }]
      : []),
    { value: DEFAULT_LOCALE, label: 'English' },
    ...(locales ?? availableLocales()).map((entry) => ({ value: entry.name, label: entry.nativeLabel })),
  ];
  const current =
    options.find((option) => option.value !== FOLLOW_BROWSER && option.value === locale)?.label ?? 'English';
  return (
    <DropdownMenu {...(defaultOpen ? { defaultOpen, modal: false } : {})}>
      <DropdownMenuTrigger asChild>
        {children(t('webDashboard.onboarding.language', 'Language: {language}', { language: current }), current)}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid="language-menu">
        <DropdownMenuRadioGroup
          value={followBrowser ? pick : locale}
          onValueChange={(value: string) => {
            setPick(value);
            selectLocale(value === FOLLOW_BROWSER ? null : value);
          }}
        >
          {options.map((option) => (
            <DropdownMenuRadioItem
              key={option.value}
              value={option.value}
              lang={option.value === FOLLOW_BROWSER ? undefined : option.value}
              data-testid={`language-menu-${option.value}`}
            >
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
