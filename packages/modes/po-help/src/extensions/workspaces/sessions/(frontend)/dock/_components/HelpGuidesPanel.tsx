import { useT } from '@agimon-ai/po-core/web';
import type { SlotDataFill, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  ArrowRightIcon,
  Button,
  EmptyState,
  Input,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { openBrainTab } from '../../../../../(frontend)/fill/_components/BrainPage';
import { helpGuidesSlot, type HelpGuideSet } from '../../../../../../types/helpGuides';
import { helpGuideCategories, helpGuidesView } from '../_lib/helpGuidesView';

export function HelpGuidesFace(props: WebPluginSlotProps) {
  return (
    <HelpGuidesPanel
      key={props.sessionId}
      fills={props.slotData(helpGuidesSlot)}
      onOpenBrain={() => openBrainTab(props)}
    />
  );
}

/** One package's questions. Inside a category the package name steps down to a quiet label. */
function GuideGroup({
  group,
  nested,
  expanded,
}: {
  group: SlotDataFill<HelpGuideSet>;
  nested: boolean;
  expanded?: string;
}) {
  return (
    <section>
      {nested ? (
        <h4 className="text-sm font-semibold text-po-dim break-words">{group.data.label}</h4>
      ) : (
        <h2 className="mb-1 text-lg font-semibold text-po-hi break-words">{group.data.label}</h2>
      )}
      <Accordion type="single" collapsible defaultValue={expanded}>
        {group.data.guides.map((guide) => (
          <AccordionItem key={guide.id} value={guide.id}>
            <AccordionTrigger className="text-base font-medium leading-relaxed break-words">
              {guide.question}
            </AccordionTrigger>
            <AccordionContent className="whitespace-pre-wrap break-words text-base leading-relaxed text-po-text">
              {guide.answer}
            </AccordionContent>
          </AccordionItem>
        ))}
      </Accordion>
    </section>
  );
}

export function HelpGuidesPanel({
  fills,
  onOpenBrain,
  initialQuery = '',
  initialExpanded,
}: {
  fills: readonly SlotDataFill<HelpGuideSet>[];
  onOpenBrain: () => void;
  initialQuery?: string;
  initialExpanded?: readonly [string, string, string];
}) {
  const t = useT();
  const [query, setQuery] = useState(initialQuery);
  const [openCategories, setOpenCategories] = useState<string[]>();
  const groups = helpGuidesView(fills, query, t);
  const categories = helpGuideCategories(groups, t);
  // Browsing shows categories. A search, or a catalog with a single category, stays one flat list.
  const browsing = query.trim() === '' && categories.length > 1;
  const hasGuides = fills.some((fill) => fill.data.guides.length);
  const expandedIn = (group: SlotDataFill<HelpGuideSet>) =>
    initialExpanded?.[0] === group.pluginId && initialExpanded[1] === group.id ? initialExpanded[2] : undefined;
  const firstOpen = categories.find((category) => category.groups.some((group) => expandedIn(group))) ?? categories[0];
  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-po-rail text-po-text font-sans">
      <div className="flex flex-col gap-3 border-b border-po-border-soft p-3">
        <Button
          type="button"
          variant="outline"
          size="card"
          className="relative grid min-h-24 grid-cols-[minmax(0,1fr)_30%] content-center overflow-hidden rounded-lg bg-po-panel px-4"
          onClick={onOpenBrain}
        >
          <span className="flex min-w-0 flex-col gap-1">
            <span className="text-lg font-semibold text-po-hi">{t('help.brain.cardTitle', 'Po Brain')}</span>
            <span className="text-sm text-po-green">
              {t('help.brain.cardSubtitle', 'Explore services and hooks')}{' '}
              <ArrowRightIcon aria-hidden className="inline-block size-3.5 align-middle" />
            </span>
          </span>
          <svg
            aria-hidden="true"
            viewBox="0 0 128 104"
            preserveAspectRatio="xMaxYMax meet"
            className="pointer-events-none absolute right-0 bottom-0 h-full w-1/3 text-po-green"
          >
            <g fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
              <path d="M128 34 110 16H97L84 3H53L39 17H28L10 35v10l-8 8v12l12 12h12l11 11h29l16 16m17 0V91l13-13h16" />
              <path d="M3 55h17l17-17h20l19-19h17l12 12m-84 9 12-12h10l12-12h22M30 63h27l20-20h28l23 23M53 88l21-21h15l15-15h14m-52 52v-8l20-20h16l12-12h14" />
              <path className="opacity-50" d="M13 68h16l9-9h10m14-8 16-16h11m-35 45h17l15-15h8m1 19 9-9h8" />
            </g>
            <g fill="currentColor">
              <circle cx="20" cy="55" r="3" />
              <circle cx="55" cy="16" r="3" />
              <circle cx="77" cy="43" r="3" />
              <circle cx="53" cy="88" r="3" />
              <circle cx="114" cy="57" r="3" />
            </g>
          </svg>
        </Button>
        <Input
          aria-label={t('help.ui.searchHelp', 'Search help')}
          placeholder={t('help.ui.searchHelp', 'Search help')}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="w-full placeholder:text-po-dim"
        />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {groups.length === 0 ? (
          <EmptyState
            title={
              hasGuides
                ? t('help.ui.noMatchingGuides', 'No matching guides')
                : t('help.ui.noHelpGuidesYet', 'No help guides yet')
            }
            description={
              hasGuides
                ? t('help.ui.tryADifferentWordOrAPackageName', 'Try a different word or a package name.')
                : t(
                    'help.ui.guidesFromThisSessionSPluginsWillAppearHere',
                    'Guides from this session’s plugins will appear here.',
                  )
            }
          />
        ) : browsing ? (
          <Accordion
            type="multiple"
            value={openCategories ?? (firstOpen ? [firstOpen.id] : [])}
            onValueChange={setOpenCategories}
          >
            {categories.map((category) => (
              <AccordionItem key={category.id} value={category.id}>
                <AccordionTrigger className="py-3 text-lg font-semibold break-words">{category.label}</AccordionTrigger>
                <AccordionContent className="flex flex-col gap-4 pb-4 pl-3 text-base text-po-text">
                  {category.groups.map((group) => (
                    <GuideGroup
                      key={JSON.stringify([group.pluginId, group.id])}
                      group={group}
                      nested
                      expanded={expandedIn(group)}
                    />
                  ))}
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        ) : (
          <div className="flex flex-col gap-5">
            {groups.map((group) => (
              <GuideGroup
                key={JSON.stringify([group.pluginId, group.id])}
                group={group}
                nested={false}
                expanded={expandedIn(group)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
