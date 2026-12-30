import { ChevronDownIcon, GlobeIcon } from '@agimon-ai/po-web-components';

import { LanguageMenu } from '../../components/LanguageMenu';

/**
 * The language switch in the top-right corner of every onboarding step: the shared language menu
 * without "Follow this browser", behind a pill showing the current language in its own name.
 */
export function LanguagePicker({
  locales,
  defaultOpen,
}: {
  /** Packs to list instead of the registry's, as a story shows them. */
  locales?: readonly { name: string; nativeLabel: string }[] | undefined;
  /** Start with the menu open, as a story shows it. */
  defaultOpen?: boolean | undefined;
}) {
  return (
    <div className="fixed top-4 right-4 z-10">
      <LanguageMenu followBrowser={false} locales={locales} defaultOpen={defaultOpen}>
        {(label, language) => (
          // prefer-shared-primitive: ignore - the onboarding pill keeps its own frosted rounded-full look, which no Button variant draws.
          <button
            type="button"
            aria-label={label}
            className="flex items-center gap-1.5 rounded-full border border-po-border-soft bg-po-panel/80 px-3 py-1.5 text-sm text-po-text backdrop-blur hover:bg-po-panel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-po-selected"
          >
            <GlobeIcon className="size-3.5 text-po-dim" />
            {language}
            <ChevronDownIcon className="size-3.5 text-po-dim" />
          </button>
        )}
      </LanguageMenu>
    </div>
  );
}
