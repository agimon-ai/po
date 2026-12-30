import type { SlotDeclaration } from '@agimon-ai/po-core/web';

export interface HelpGuide {
  id: string;
  question: string;
  questionKey?: string;
  // ponytail: v1 answers are plain text; add shared Markdown rendering only when a guide needs rich content.
  answer: string;
  answerKey?: string;
  keywords?: string[];
  order?: number;
}

/** Browse categories in display order. A set with no known category is listed under More. */
export const HELP_GUIDE_CATEGORIES = ['start', 'work', 'files', 'tools', 'build', 'customise', 'access'] as const;

export interface HelpGuideSet {
  version: 1;
  label: string;
  labelKey?: string;
  category?: string;
  guides: HelpGuide[];
}

const messageKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 240 && /^[a-z][\w-]*(?:\.[\w-]+)+$/.test(value);

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown, limit: number): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= limit ? trimmed : null;
};

/** Reject the whole fill so the registry can identify the faulty contributor. */
export function parseHelpGuideSet(input: unknown): HelpGuideSet | null {
  if (!record(input) || input.version !== 1) return null;
  const label = text(input.label, 80);
  if (input.labelKey !== undefined && !messageKey(input.labelKey)) return null;
  if (!label || !Array.isArray(input.guides) || input.guides.length > 64) return null;
  const category = input.category === undefined ? undefined : text(input.category, 40);
  if (category === null) return null;
  const guides: HelpGuide[] = [];
  const ids = new Set<string>();
  for (const raw of input.guides) {
    if (!record(raw)) return null;
    const id = text(raw.id, 80);
    const question = text(raw.question, 240);
    const answer = text(raw.answer, 4000);
    if (!id || !question || !answer || ids.has(id)) return null;
    if (raw.order !== undefined && (typeof raw.order !== 'number' || !Number.isFinite(raw.order))) return null;
    let keywords: string[] | undefined;
    if (raw.keywords !== undefined) {
      if (!Array.isArray(raw.keywords) || raw.keywords.length > 16) return null;
      keywords = [];
      for (const keyword of raw.keywords) {
        const parsed = text(keyword, 64);
        if (!parsed) return null;
        keywords.push(parsed);
      }
    }
    if (raw.questionKey !== undefined && !messageKey(raw.questionKey)) return null;
    if (raw.answerKey !== undefined && !messageKey(raw.answerKey)) return null;
    ids.add(id);
    guides.push({
      id,
      question,
      answer,
      ...(raw.questionKey === undefined ? {} : { questionKey: raw.questionKey as string }),
      ...(raw.answerKey === undefined ? {} : { answerKey: raw.answerKey as string }),
      ...(keywords === undefined ? {} : { keywords }),
      ...(raw.order === undefined ? {} : { order: raw.order as number }),
    });
  }
  return {
    version: 1,
    label,
    guides,
    ...(input.labelKey === undefined ? {} : { labelKey: input.labelKey as string }),
    ...(category === undefined ? {} : { category }),
  };
}

export const helpGuidesSlot: SlotDeclaration<HelpGuideSet> = {
  slot: 'help.guides',
  description: 'Contribute a labelled set of searchable plain-text questions and answers to the Help panel.',
  parse: parseHelpGuideSet,
};
