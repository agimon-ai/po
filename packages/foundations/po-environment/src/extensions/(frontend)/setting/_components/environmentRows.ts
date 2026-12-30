import { profileKey, settingInput, type EnvironmentSettingsModel, type Translate } from './useEnvironmentSettings';
interface Action {
  label: string;
  run: () => void;
  variant?: 'primary' | 'danger-outline';
  disabled?: boolean;
}
interface Row {
  id?: string;
  title: string;
  detail?: string;
  input?: { value: string; change: (value: string) => void };
  actions?: Action[];
}
export function matchesSetting(setting: { label: string; key: string; caller: string }, query: string) {
  return [setting.label, setting.key, setting.caller].some((name) =>
    name.toLowerCase().includes(query.trim().toLowerCase()),
  );
}
export function environmentRows(m: EnvironmentSettingsModel, t: Translate): Row[] {
  const a = m.admin;
  const retry = { label: t('environment.settings.retry', 'Try again'), run: m.reload };
  if (m.state.status === 'error') return [{ title: m.state.error, actions: [retry] }];
  if (m.state.status === 'unavailable')
    return [{ title: t('environment.settings.unavailable', 'Environments are unavailable here.') }];
  if (m.state.status !== 'ready') return [{ title: t('environment.settings.loading', 'Reading environments...') }];
  const { profiles, defaultId } = m.state.settings;
  if (a?.conflict)
    return [
      {
        title: t('environment.settings.notSaved', 'Change not saved'),
        actions: [{ label: t('environment.settings.reload', 'Reload'), run: m.reload, variant: 'primary' }],
      },
    ];
  const rows: Row[] = [];
  const cancel = t('environment.settings.cancel', 'Cancel');
  const save = t('environment.settings.save', 'Save');
  const manage = t('environment.settings.manage', 'Manage environments');
  const add = t('environment.settings.add', 'Add an environment');
  const label = t('environment.settings.label', 'Label');
  const key = t('environment.settings.key', 'Key');
  if (a?.page === 'browse') {
    const selected = profiles.find((p) => p.id === a.id);

    if (!selected) return [...rows, { title: t('environment.settings.missing', 'Select an available environment.') }];
    if (!a.canManage) return rows;
    if (a.details === null)
      return [
        ...rows,
        {
          title: t('environment.settings.detailError', 'Could not read settings and plugin access.'),
          actions: [retry],
        },
      ];
    if (!a.details) return [...rows, { title: t('environment.settings.loading', 'Reading environments...') }];
    const settings = a.details.settings.filter((s) => matchesSetting(s, a.query));

    for (const s of settings) {
      const inherited = a.details.defaults.find((d) => d.caller === s.caller && d.key === s.key)?.value;
      const value = s.value ?? inherited;
      const id = JSON.stringify([s.caller, s.key]);
      const title = s.label + ' · ' + s.caller;
      if (a.editing?.setting === s) {
        const draft = a.editing.draft;
        if (a.editing.confirmReset)
          return [
            {
              id,
              title: title + ' · ' + selected.label,
              detail:
                a.id === 'default'
                  ? t(
                      'environment.settings.clearConfirm',
                      'Clear this value in Default? Environments using it will lose this fallback.',
                    )
                  : t(
                      'environment.settings.resetConfirm',
                      'Remove this override? This setting will use Default if available.',
                    ),
              actions: [
                {
                  label: t('environment.settings.confirmReset', 'Confirm reset'),
                  variant: 'danger-outline',
                  run: () => a.save(s, true),
                },
                { label: cancel, run: () => a.setEditing({ setting: s, draft }) },
              ],
            },
          ];
        const actions: Action[] = [
          {
            label: save,
            variant: 'primary',
            disabled: settingInput(s.type, draft) === undefined,
            run: () => a.save(s, false),
          },
        ];
        if (s.value !== undefined)
          actions.push({
            label:
              a.id === 'default'
                ? t('environment.settings.clear', 'Clear value')
                : t('environment.settings.reset', 'Reset to Default'),
            variant: 'danger-outline',
            run: () => a.setEditing({ setting: s, draft, confirmReset: true }),
          });
        actions.push({ label: cancel, run: () => a.setEditing(undefined) });
        return [
          {
            id,
            title: title + ' · ' + selected.label,
            detail: t('environment.settings.public', 'Not a secret. Changes apply only here.'),
            input: { value: draft, change: (next) => a.setEditing({ setting: s, draft: next }) },
            actions,
          },
        ];
      } else
        rows.push({
          id,
          title:
            s.label +
            ' · ' +
            (value === undefined
              ? t('environment.settings.unset', 'Not set')
              : value === ''
                ? t('environment.settings.empty', 'Empty string')
                : String(value)),
          detail: [
            s.caller,
            value === undefined
              ? undefined
              : s.value === undefined
                ? t('environment.settings.inherited', 'From Default')
                : selected.label,
            t('environment.settings.nonsecret', 'Not a secret'),
          ]
            .filter(Boolean)
            .join(' · '),
          actions: [
            {
              label: t('environment.settings.edit', 'Edit'),
              run: () => a.setEditing({ setting: s, draft: String(value ?? '') }),
            },
          ],
        });
    }
    const grants = a.details.grants.filter((g) =>
      matchesSetting({ label: g.namespace, key: g.key, caller: g.caller }, a.query),
    );
    if (grants.length)
      rows.push({
        title: t('environment.settings.access', 'Plugin access'),
        detail: t('environment.settings.sent', 'Revoking cannot undo requests already sent.'),
      });
    for (const g of grants)
      rows.push({
        id: g.requestId,
        title: g.caller + ' · ' + selected.label,
        detail: [
          g.namespace + '/' + g.key,
          g.purpose,
          g.destination,
          g.workspaceId,
          g.sessionId,
          new Date(g.expiresAt).toLocaleString(),
        ].join(' · '),
        actions: [
          { label: t('environment.settings.revoke', 'Revoke'), variant: 'danger-outline', run: () => a.revoke(g) },
        ],
      });
    return rows;
  }
  if (a?.page !== 'create') {
    rows.push({
      title: manage,
      detail: t('environment.settings.pinned', 'Pinned sessions keep their choice.'),
      actions: a
        ? [{ label: t('environment.settings.backVault', 'Back to Vault'), run: () => a.setPage('browse') }]
        : undefined,
    });
    for (const p of profiles) {
      const actions: Action[] = [];
      if (m.renaming?.id === p.id) {
        rows.push({
          title: label + ' · ' + p.key,
          input: { value: m.renaming.label, change: (next) => m.setRenaming({ id: p.id, label: next }) },
          actions: [
            { label: save, run: m.rename, disabled: !m.renaming.label.trim() },
            { label: cancel, run: () => m.setRenaming(undefined) },
          ],
        });
        continue;
      }
      if (m.confirmDelete === p.id) {
        rows.push({
          title: p.label,
          detail: t(
            'environment.settings.retire',
            'Retirement requires no pinned sessions, saved values or active access. Usage must be verified.',
          ),
          actions: [
            {
              label: t('environment.settings.confirm', 'Confirm retirement'),
              variant: 'danger-outline',
              run: () => m.remove(p.id),
            },
            { label: cancel, run: () => m.setConfirmDelete(undefined) },
          ],
        });
        continue;
      }
      if (a)
        actions.push({
          label: t('environment.settings.inspect', 'Inspect'),
          run: () => {
            a.onSelectEnvironment(p.id, p.label);
            a.setPage('browse');
          },
        });
      if (!a || a.canManage) {
        if (p.id !== defaultId)
          actions.push({
            label: t('environment.settings.prefer', 'Use as host preference'),
            run: () => m.makeDefault(p.id),
          });
        if (p.id !== 'default')
          actions.push({ label: t('environment.settings.rename', 'Rename'), run: () => m.setRenaming(p) });
        if (p.id !== 'default' && p.id !== defaultId)
          actions.push({
            label: t('environment.settings.remove', 'Retire'),
            variant: 'danger-outline',
            run: () => m.setConfirmDelete(p.id),
          });
      }
      const info = [key + ': ' + p.key];
      if (p.id === 'default') info.push(t('environment.settings.fallback', 'Permanent fallback for missing values'));
      if (p.id === defaultId) info.push(t('environment.settings.preference', 'Host preference'));
      rows.push({ title: p.label, detail: info.join(' · '), actions });
    }
    if (a) {
      const actions: Action[] = [];
      if (a.canManage) actions.push({ label: add, variant: 'primary', run: () => a.setPage('create') });

      return [...rows, { title: '', actions }];
    }
  }
  rows.push(
    {
      title: add,
      detail: t(
        'environment.settings.unique',
        'Use a unique name. The key stays the same if you rename the environment.',
      ),
    },
    {
      title: label,
      input: {
        value: m.newLabel,
        change: (next) => {
          m.setNewLabel(next);
          m.setNewKey(profileKey(next));
        },
      },
    },
  );
  const actions: Action[] = [
    {
      label: t('environment.settings.create', 'Create'),
      variant: 'primary',
      disabled:
        !m.newLabel.trim() ||
        !/^[a-z][a-z0-9-]{0,31}$/u.test(m.newKey) ||
        profiles.some((p) => p.key === m.newKey || p.label.toLowerCase() === m.newLabel.trim().toLowerCase()),
      run: m.create,
    },
  ];
  if (a)
    actions.push({
      label: cancel,
      run: () => {
        m.setNewLabel('');
        m.setNewKey('');
        a.setPage('catalog');
      },
    });
  return [...rows, { title: key, input: { value: m.newKey, change: m.setNewKey }, actions }];
}
