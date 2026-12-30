import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { sessionsStore, useDashboardRoute } from '@agimon-ai/po-web-dashboard';
import { AppearanceSettings, Composer, useSessionRail } from '@agimon-ai/po-web-dashboard/views';
import { useNavigate } from '@tanstack/react-router';
import { useStore } from '@tanstack/react-store';
import { createElement } from 'react';

function IndependentApp({ scope = 'host' }) {
  const route = useDashboardRoute();
  const navigate = useNavigate();
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  const rail = useSessionRail({});
  return createElement(
    'main',
    { 'data-testid': 'independent-template', 'data-template-scope': scope, className: 'h-full overflow-auto p-5' },
    createElement('h1', null, 'An independent dashboard, not a host layout'),
    route.kind === 'settings'
      ? createElement(
          'section',
          null,
          createElement(
            'button',
            {
              'data-testid': 'settings-close',
              onClick: () =>
                navigate(activeId ? { to: '/session/$sessionId', params: { sessionId: activeId } } : { to: '/' }),
            },
            'Close settings',
          ),
          createElement(AppearanceSettings),
        )
      : createElement(Composer),
    rail.workspaces[0]
      ? createElement(
          'button',
          {
            'data-testid': 'independent-workspace-settings',
            onClick: () => rail.actions.openWorkspaceSettings(rail.workspaces[0].id),
          },
          'Workspace settings',
        )
      : null,
  );
}

function WorkspaceIndependentApp() {
  return createElement(IndependentApp, { scope: 'workspace' });
}

function BrokenApp() {
  throw new Error('Deliberate independent template failure');
}

const templates = [
  {
    id: 'independent-reader',
    label: 'Independent reader',
    description: 'A third-party dashboard fixture loaded only through presets.yaml composition.',
    contractVersion: 3,
    app: IndependentApp,
  },
  {
    id: 'broken-reader',
    label: 'Broken reader',
    description: 'A dashboard fixture that throws so host recovery can be verified.',
    contractVersion: 3,
    app: BrokenApp,
  },
];

export const webPlugin = defineWebPlugin({
  id: 'independent-template',
  host: {
    templates,
    settingsPanels: [
      {
        id: 'reader-connection',
        label: 'Reader connection',
        detail: '',
        pluginPage: 'Independent reader',
        component: () =>
          createElement('label', null, 'Host connection panel', createElement('input', { type: 'text' })),
      },
    ],
  },
  workspace: {
    repositorySettingsPanel: {
      label: 'Reader repository',
      detail: '',
      pluginPage: 'Independent reader',
      component: ({ repository }) => createElement('p', null, repository?.id),
    },
    templates: templates.map((template) =>
      template.id === 'independent-reader' ? { ...template, app: WorkspaceIndependentApp } : template,
    ),
  },
  session: { templates },
});
