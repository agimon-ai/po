import type { SlotDataFill } from '@agimon-ai/po-core/web';

import { HELP_GUIDE_CATEGORIES, type HelpGuideSet } from '../../../../../../types/helpGuides';

/** Preserve registry group order; sort and filter guides without mutating contributions. */
export function helpGuidesView(
  fills: readonly SlotDataFill<HelpGuideSet>[],
  query: string,
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
) {
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return fills.flatMap((original) => {
    const fill = {
      ...original,
      data: {
        ...original.data,
        label: original.data.labelKey ? t(original.data.labelKey, original.data.label) : original.data.label,
        guides: original.data.guides.map((guide) => ({
          ...guide,
          question: guide.questionKey ? t(guide.questionKey, guide.question) : guide.question,
          answer: guide.answerKey ? t(guide.answerKey, guide.answer) : guide.answer,
        })),
      },
    };

    const guides = fill.data.guides
      .filter((guide) => {
        const searchable = [fill.data.label, guide.question, guide.answer, ...(guide.keywords ?? [])]
          .join(' ')
          .toLowerCase();
        return tokens.every((token) => searchable.includes(token));
      })
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.question.localeCompare(b.question));
    return guides.length ? [{ ...fill, data: { ...fill.data, guides } }] : [];
  });
}

/** Bucket groups into the browse categories in their fixed order; unknown ones land in More and empty ones are dropped. */
export function helpGuideCategories<Group extends { data: { category?: string } }>(
  groups: readonly Group[],
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
) {
  const labels: Record<string, string> = {
    start: t('help.ui.startHere', 'Start here'),
    work: t('help.ui.planAndSteerWork', 'Plan and steer work'),
    files: t('help.ui.filesAndDocuments', 'Files and documents'),
    tools: t('help.ui.toolsPoCanUse', 'Tools Po can use'),
    build: t('help.ui.buildSoftware', 'Build software'),
    customise: t('help.ui.makePoYours', 'Make Po yours'),
    access: t('help.ui.accessAndUpkeep', 'Access and upkeep'),
    more: t('help.ui.more', 'More'),
  };
  const known: readonly string[] = HELP_GUIDE_CATEGORIES;
  return [...known, 'more'].flatMap((id) => {
    const members = groups.filter(
      (group) => (known.includes(group.data.category ?? '') ? group.data.category : 'more') === id,
    );
    return members.length ? [{ id, label: labels[id] ?? id, groups: members }] : [];
  });
}
