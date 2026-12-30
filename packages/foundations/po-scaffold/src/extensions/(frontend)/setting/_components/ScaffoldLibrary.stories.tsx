/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed.
 */
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { useEffect, type ReactNode } from 'react';

import type { ScaffoldSetView, ScaffoldTemplate } from '../../../../types/scaffold';
import { ScaffoldLibraryView } from './ScaffoldLibraryView';

const meta = {
  title: 'Scaffold/ScaffoldLibrary',
  component: ScaffoldLibraryView,
  tags: ['style-system', 'mockup', 'web'],
};

export default meta;

const template = (
  name: string,
  kind: ScaffoldTemplate['kind'],
  description: string,
  properties: string[],
  required: string[] = properties,
): ScaffoldTemplate => ({
  name,
  kind,
  description,
  variablesSchema: {
    type: 'object',
    properties: Object.fromEntries(properties.map((key) => [key, { type: 'string' }])),
    required,
  },
  fileCount: 1,
});

/** A built-in set the Space page offers, so its switch names Space as well as agents. */
const DOCUMENTS: ScaffoldSetView = {
  id: 'documents',
  label: 'Documents',
  description: 'Reports and decision records.',
  origin: 'builtin',
  owner: '@agimon-ai/po-scaffold',
  enabled: true,
  templates: [
    {
      ...template('report', 'boilerplate', 'A findings report.', ['title', 'question']),
      destinations: ['artifact', 'space', 'workspace'],
    },
  ],
};

const SETS: ScaffoldSetView[] = [
  {
    id: 'po-extension',
    label: 'Po extension',
    description: 'Po plugin packages and the features they add: tools, hooks, APIs, settings, cockpit views.',
    origin: 'builtin',
    owner: '@agimon-ai/po-scaffold',
    enabled: true,
    templates: [
      template('scaffold-po-extension', 'boilerplate', 'A new Po plugin package.', [
        'packageName',
        'packageDescription',
      ]),
      template('scaffold-po-tool', 'feature', 'A native tool with a typed schema and card.', [
        'toolName',
        'toolDescription',
      ]),
      template('scaffold-po-settings-panel', 'feature', 'A settings page the package draws.', [
        'panelId',
        'panelLabel',
      ]),
    ],
  },
  {
    id: 'slides',
    label: 'Slide decks',
    description: 'Presentations from an outline.',
    origin: 'plugin',
    owner: '@acme/po-slides',
    enabled: true,
    templates: [template('deck', 'boilerplate', 'A deck with a title slide.', ['title', 'audience'], ['title'])],
  },
  {
    id: 'weekly-report',
    label: 'Weekly report',
    description: 'The report I send on Fridays.',
    origin: 'host',
    path: '/Users/sam/.po/scaffolds/weekly-report',
    enabled: false,
    templates: [template('report', 'boilerplate', 'This week, next week, risks.', ['week'])],
    files: ['README.md.liquid', 'scaffold.yaml'],
  },
  {
    id: 'meeting-notes',
    label: 'meeting-notes',
    description: '',
    origin: 'host',
    path: '/Users/sam/.po/scaffolds/meeting-notes',
    enabled: true,
    templates: [],
    files: ['scaffold.yaml'],
    error: '/Users/sam/.po/scaffolds/meeting-notes has an invalid scaffold.yaml: boilerplate must be a list.',
  },
];

const WORKSPACE_SETS: ScaffoldSetView[] = [
  {
    id: 'po-extension',
    label: 'Po extension (repository)',
    description: 'This repository’s own plugin layout.',
    origin: 'workspace',
    path: '.po/scaffolds/po-extension',
    enabled: true,
    overrides: 'builtin',
    templates: [template('scaffold-po-extension', 'boilerplate', 'A plugin under layers/.', ['packageName'])],
    files: ['scaffold.yaml', 'package.json.liquid', 'src/index.ts.liquid'],
  },
  SETS[1]!,
  { ...SETS[2]!, enabled: true },
];

function Surface({ dark = true, children }: { dark?: boolean; children: ReactNode }) {
  useEffect(() => {
    applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, document.documentElement);
  }, [dark]);
  return <div className="w-[880px] bg-po-bg p-6">{children}</div>;
}

export const Playground = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" sets={SETS} />
    </Surface>
  ),
};

export const Library = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" sets={SETS} />
    </Surface>
  ),
};

export const SetDetails = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" sets={SETS} selected="po-extension" />
    </Surface>
  ),
};

export const UserSetDetails = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" sets={SETS} selected="weekly-report" />
    </Surface>
  ),
};

export const ConfirmRemove = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView
        scope="host"
        sets={SETS}
        selected="weekly-report"
        removal={{ id: 'weekly-report', outcome: 'none' }}
      />
    </Surface>
  ),
};

export const Repository = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="workspace" sets={WORKSPACE_SETS} />
    </Surface>
  ),
};

export const Loading = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" />
    </Surface>
  ),
};

export const Empty = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" sets={[]} />
    </Surface>
  ),
};

export const ChangeFailed = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView
        scope="host"
        sets={SETS}
        error="Po could not change this template set. Try again in a moment."
      />
    </Surface>
  ),
};

export const Light = {
  render: () => (
    <Surface dark={false}>
      <ScaffoldLibraryView scope="host" sets={SETS} />
    </Surface>
  ),
};

/** A hosted service: the host level is the signed-in person's org, and they have sets and choices of their own. */
const HOSTED_SETS: ScaffoldSetView[] = [
  // The org turned it off; this person turned it back on for their own sessions.
  { ...SETS[0]!, enabled: true, hostEnabled: false },
  {
    id: 'release-notes',
    label: 'Release notes',
    description: 'How the team writes release notes.',
    origin: 'host',
    enabled: true,
    hostEnabled: true,
    templates: [template('notes', 'boilerplate', 'One release, its changes and its thanks.', ['version'])],
    files: ['NOTES.md.liquid', 'scaffold.yaml'],
  },
  {
    id: 'standup',
    label: 'My standup',
    description: 'Yesterday, today, and what is in the way.',
    origin: 'personal',
    overrides: 'host',
    enabled: true,
    hostEnabled: true,
    templates: [template('standup', 'boilerplate', 'A dated standup note.', ['date'])],
    files: ['scaffold.yaml', 'standup.md.liquid'],
  },
  // On for the org; this person turned it off for themselves.
  { ...SETS[1]!, enabled: false, hostEnabled: true },
];

export const HostedLibrary = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" host="org" personal sets={HOSTED_SETS} />
    </Surface>
  ),
};

export const HostedSetDetails = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" host="org" personal sets={HOSTED_SETS} selected="po-extension" />
    </Surface>
  ),
};

export const HostedPersonalSet = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" host="org" personal sets={HOSTED_SETS} selected="standup" />
    </Surface>
  ),
};

export const HostedConfirmRemove = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView
        scope="host"
        host="org"
        personal
        sets={HOSTED_SETS}
        selected="release-notes"
        removal={{ id: 'release-notes', outcome: 'none' }}
      />
    </Surface>
  ),
};

/** Sets the Space page offers say so on their switch; a repository page names only its own agents. */
export const SpaceTemplates = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" sets={[SETS[0]!, DOCUMENTS]} />
    </Surface>
  ),
};

export const SpaceTemplateDetails = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" sets={[SETS[0]!, DOCUMENTS]} selected="documents" />
    </Surface>
  ),
};

export const RepositorySpaceTemplateDetails = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="workspace" sets={[SETS[0]!, DOCUMENTS]} selected="documents" />
    </Surface>
  ),
};

/** The list could not be read: an error with Retry, never the empty state. */
export const LoadFailed = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView scope="host" error="Could not load template sets from this computer." loadFailed />
    </Surface>
  ),
};

/** A refused switch says so on its own row. */
export const ToggleFailed = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView
        scope="host"
        sets={SETS}
        error="Po could not change this template set. Try again in a moment."
        errorAt="slides"
      />
    </Surface>
  ),
};

const OVERRIDING: ScaffoldSetView[] = [
  {
    ...DOCUMENTS,
    origin: 'host',
    overrides: 'builtin',
    path: '/Users/sam/.po/scaffolds/documents',
    files: ['scaffold.yaml'],
  },
];

export const RemoveFallsBack = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView
        scope="host"
        sets={OVERRIDING}
        selected="documents"
        removal={{ id: 'documents', outcome: 'active', activeAfter: 'builtin' }}
      />
    </Surface>
  ),
};

export const RemoveFallbackIsOff = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView
        scope="host"
        sets={[{ ...OVERRIDING[0]!, enabled: false }]}
        selected="documents"
        removal={{ id: 'documents', outcome: 'off', activeAfter: 'builtin' }}
      />
    </Surface>
  ),
};

/** The set, or what replaces it, changed after the dialog opened: the fresh outcome, and a second confirmation. */
export const RemoveChanged = {
  render: () => (
    <Surface>
      <ScaffoldLibraryView
        scope="host"
        sets={OVERRIDING}
        selected="documents"
        removal={{ id: 'documents', outcome: 'none', changed: true }}
      />
    </Surface>
  ),
};

/** The dialog and list at phone width. */
export const Phone = {
  render: () => (
    <div className="w-[390px] bg-po-bg p-4">
      <ScaffoldLibraryView scope="host" sets={[SETS[0]!, DOCUMENTS]} />
    </div>
  ),
};

const COMPOSED_SET: ScaffoldSetView = {
  ...DOCUMENTS,
  layers: [
    {
      sourceId: 'documents',
      origin: 'builtin',
      owner: '@agimon-ai/po-scaffold',
      mode: 'base',
      enabled: true,
      templates: ['boilerplate:report', 'boilerplate:decision-record'],
    },
    {
      sourceId: 'team-docs',
      origin: 'plugin',
      owner: '@acme/po-team-docs',
      mode: 'extend',
      enabled: true,
      templates: ['boilerplate:prd'],
    },
    {
      sourceId: 'my-docs-overlay',
      origin: 'personal',
      mode: 'extend',
      enabled: true,
      templates: ['boilerplate:report'],
    },
    {
      sourceId: 'unadmitted-overlay',
      origin: 'host',
      mode: 'extend',
      enabled: false,
      templates: [],
      error: 'Replacing a built-in template requires approval.',
      errorCode: 'replaces_unadmitted',
      recoveryAction: 'Save through scaffoldAuthor so the person can approve the replacement.',
    },
  ],
};

/** Composed set Sources list with per-source toggles, badges, and remove controls at 390 px phone width. */
export const PhoneSources = {
  render: () => (
    <div className="w-[390px] bg-po-bg p-4">
      <ScaffoldLibraryView scope="host" host="org" personal sets={[COMPOSED_SET]} selected="documents" />
    </div>
  ),
};

/** Per-key removal confirmation dialog for a nested personal overlay at 390 px phone width. */
export const PhoneRemoveLayer = {
  render: () => (
    <div className="w-[390px] bg-po-bg p-4">
      <ScaffoldLibraryView
        scope="host"
        host="org"
        personal
        sets={[COMPOSED_SET]}
        selected="documents"
        removal={{
          id: 'my-docs-overlay',
          scope: 'personal',
          outcome: 'active',
          activeAfter: 'builtin',
          templateOutcomes: [{ kind: 'boilerplate', name: 'report', activeAfter: 'builtin', outcome: 'active' }],
        }}
      />
    </div>
  ),
};
