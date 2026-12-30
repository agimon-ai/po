import { t } from '@agimon-ai/po-core/web';

/** A ready-made Po offered on first run: who they are to the person, and the setup behind them. */
export interface StarterPo {
  id: 'generalist' | 'assistant' | 'coding' | 'marketing' | 'sales';
  name: string;
  /** Who this Po is to the person, such as a friend or a coding buddy. */
  role: string;
  purpose: string;
  /** The coordinator profile this Po is created as. */
  alias: string;
  /** The panda, served from the web client's public folder. */
  avatar: string;
  /** First things to ask, in this Po's line of work; a third replaces the usual question about Po. */
  starters: readonly [string, string, string?];
  /** Under the first starter: what Po will and will not do to answer it. */
  lead?: string;
  /** The web layout this Po opens in. */
  template: string;
  /** The profile plugin's persona preset id. */
  persona: string;
}

export const STARTER_POS: readonly StarterPo[] = [
  {
    id: 'generalist',
    name: 'Po',
    role: 'Friend',
    purpose: 'Here for anything, big or small. Chat, think out loud, or hand something over.',
    alias: 'po',
    avatar: '/po-avatars/po.png',
    // The first leads the first chat: concrete, and nothing on the computer changes to answer it.
    starters: ['Help me plan my week', 'What can you do for me?', 'Explain how Po works'],
    lead: 'Po only suggests. Nothing changes until you say so.',
    template: 'po-template-elegant',
    persona: 'friendly',
  },
  {
    id: 'assistant',
    name: 'Moth (Personal)',
    role: 'Assistant',
    purpose: 'Plans your days, looks things up and keeps your calendar tidy.',
    alias: 'personal-po',
    avatar: '/po-avatars/personal.png',
    starters: ['Plan my day tomorrow', 'Find a good time for a call this week'],
    template: 'po-template-elegant',
    persona: 'friendly',
  },
  {
    id: 'coding',
    name: 'Tuck (Dev)',
    role: 'Coding buddy',
    purpose: 'Builds, fixes and reviews code alongside you.',
    alias: 'dev-po',
    avatar: '/po-avatars/dev.png',
    starters: ['Help me set up my first project', 'Help me fix a failing test'],
    template: 'po-template-advanced',
    persona: 'focused',
  },
  {
    id: 'marketing',
    name: 'Pip (Marketing)',
    role: 'Creative partner',
    purpose: 'Dreams up campaigns, writes the words and makes the images.',
    alias: 'marketing-po',
    avatar: '/po-avatars/marketing.png',
    starters: ['Draft a launch post for my product', 'Make an image for my next post'],
    template: 'po-template-elegant',
    persona: 'creative',
  },
  {
    id: 'sales',
    name: 'Mira (Sales)',
    role: 'Sales sidekick',
    purpose: 'Finds the right people, drafts your outreach and never forgets a follow-up.',
    alias: 'sales-po',
    avatar: '/po-avatars/sales.png',
    starters: ['Find ten prospects like my best customer', 'Draft a friendly follow-up email'],
    template: 'po-template-elegant',
    persona: 'persuasive',
  },
];

const crewByStarter: Record<StarterPo['id'], string> = {
  generalist: 'Po',
  assistant: 'Moth',
  coding: 'Tuck',
  marketing: 'Pip',
  sales: 'Mira',
};

/** Profile aliases, not display labels or user-supplied paths, select bundled portraits. */
export function crewPortrait(alias: string | undefined, crop: 'face' | 'body', avatarUrl?: string) {
  const key = alias?.trim().toLowerCase();
  const po = STARTER_POS.find(
    (item) => item.alias === key || item.id === key || crewByStarter[item.id].toLowerCase() === key,
  );
  const name = crewByStarter[po?.id ?? 'generalist'];
  return { name, src: avatarUrl || '/po-avatars/' + name.toLowerCase() + '-' + crop + '.svg' };
}
/** The default for anyone unsure which Po to pick. */
export const START_HERE: StarterPo['id'] = 'generalist';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

/** Localized copy for a starter Po: its display name, role, purpose, starters, and optional lead line. */
export function starterPoCopy(
  po: StarterPo,
  translate: Translate = t,
): Pick<StarterPo, 'name' | 'role' | 'purpose' | 'starters' | 'lead'> {
  switch (po.id) {
    case 'generalist':
      return {
        name: po.name,
        role: translate('webDashboard.starterPo.generalist.role', 'Friend'),
        purpose: translate(
          'webDashboard.starterPo.generalist.purpose',
          'Here for anything, big or small. Chat, think out loud, or hand something over.',
        ),
        starters: [
          translate('webDashboard.starterPo.generalist.starter0', 'Help me plan my week'),
          translate('webDashboard.starterPo.generalist.starter1', 'What can you do for me?'),
          translate('webDashboard.starterPo.generalist.starter2', 'Explain how Po works'),
        ],
        lead: translate(
          'webDashboard.starterPo.generalist.lead',
          'Po only suggests. Nothing changes until you say so.',
        ),
      };
    case 'assistant':
      return {
        name: translate('webDashboard.starterPo.assistant.name', 'Moth (Personal)'),
        role: translate('webDashboard.starterPo.assistant.role', 'Assistant'),
        purpose: translate(
          'webDashboard.starterPo.assistant.purpose',
          'Plans your days, looks things up and keeps your calendar tidy.',
        ),
        starters: [
          translate('webDashboard.starterPo.assistant.starter0', 'Plan my day tomorrow'),
          translate('webDashboard.starterPo.assistant.starter1', 'Find a good time for a call this week'),
        ],
      };
    case 'coding':
      return {
        name: translate('webDashboard.starterPo.coding.name', 'Tuck (Dev)'),
        role: translate('webDashboard.starterPo.coding.role', 'Coding buddy'),
        purpose: translate('webDashboard.starterPo.coding.purpose', 'Builds, fixes and reviews code alongside you.'),
        starters: [
          translate('webDashboard.starterPo.coding.starter0', 'Help me set up my first project'),
          translate('webDashboard.starterPo.coding.starter1', 'Help me fix a failing test'),
        ],
      };
    case 'marketing':
      return {
        name: translate('webDashboard.starterPo.marketing.name', 'Pip (Marketing)'),
        role: translate('webDashboard.starterPo.marketing.role', 'Creative partner'),
        purpose: translate(
          'webDashboard.starterPo.marketing.purpose',
          'Dreams up campaigns, writes the words and makes the images.',
        ),
        starters: [
          translate('webDashboard.starterPo.marketing.starter0', 'Draft a launch post for my product'),
          translate('webDashboard.starterPo.marketing.starter1', 'Make an image for my next post'),
        ],
      };
    case 'sales':
      return {
        name: translate('webDashboard.starterPo.sales.name', 'Mira (Sales)'),
        role: translate('webDashboard.starterPo.sales.role', 'Sales sidekick'),
        purpose: translate(
          'webDashboard.starterPo.sales.purpose',
          'Finds the right people, drafts your outreach and never forgets a follow-up.',
        ),
        starters: [
          translate('webDashboard.starterPo.sales.starter0', 'Find ten prospects like my best customer'),
          translate('webDashboard.starterPo.sales.starter1', 'Draft a friendly follow-up email'),
        ],
      };
  }
}

/**
 * The first session's three starters. What the person said they are into comes first, so their
 * answer on About you is visibly used.
 * ponytail: takes the first phrase of the interests as written; let the model suggest it later.
 */
export function startersFor(po: StarterPo, interests: string, translate: Translate = t): string[] {
  const { starters } = starterPoCopy(po, translate);
  const phrase = interests.split(/[,.;\n]/u)[0]?.trim() ?? '';
  const personal = phrase
    ? translate('webDashboard.starterPo.personalStarter', 'Help me with {topic}', {
        topic: `${phrase.charAt(0).toLowerCase()}${phrase.slice(1)}`,
      })
    : undefined;
  const poQuestion = translate('webDashboard.starterPo.poQuestion', 'Which settings should I know about?');
  return [personal ?? starters[0], personal ? starters[0] : starters[1], starters[2] ?? poQuestion];
}
