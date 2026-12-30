import { useEffect, useEffectEvent, useState } from 'react';

import { providerAccount } from '../../../../types/mcpSignIn';
import type { Accounts } from '../../../../types/vaultAccounts';
import type { McpAuthorizationFlow, McpRepositoryCatalog, McpRepositoryServer } from '../../../../types/webMcp';

type Translate = Parameters<typeof providerAccount>[1];
export type { Accounts };
export function isAccounts(value: unknown): value is Accounts {
  if (!value || typeof value !== 'object') return false;
  const props = value as Partial<Accounts>;
  return (
    typeof props.workspace?.id === 'string' &&
    !!props.workspace.id.trim() &&
    typeof props.workspace.label === 'string' &&
    !!props.workspace.label.trim() &&
    typeof props.environmentId === 'string' &&
    !!props.environmentId.trim() &&
    typeof props.environmentLabel === 'string' &&
    !!props.environmentLabel.trim() &&
    typeof props.query === 'string' &&
    typeof props.readCatalog === 'function' &&
    typeof props.authorize === 'function' &&
    typeof props.readAuthorization === 'function' &&
    typeof props.cancelAuthorization === 'function'
  );
}
export function accountRows(catalog: McpRepositoryCatalog, scope: Accounts, t: Translate) {
  if (catalog.repositoryId !== scope.workspace.id || !scope.workspace.id || !scope.environmentId)
    throw new Error('Scope mismatch');
  return catalog.servers.flatMap((server) => {
    const target = server.signIn;
    if (!target) return [];
    if (target.environmentId !== scope.environmentId || !target.grant.environmentId || !server.credentialPresent)
      throw new Error('Invalid sign-in');
    const inherited = target.grant.environmentId !== scope.environmentId;
    const source = inherited
      ? t('mcp.account.fromEnvironment', 'From {environment}', {
          environment:
            target.grant.environmentId === 'default'
              ? t('mcp.ui.defaultEnvironment', 'Default')
              : target.grant.environmentId,
        })
      : t('mcp.account.savedEnvironment', 'Saved in {environment}', { environment: scope.environmentLabel });
    return [
      {
        server,
        title: server.name + ' · ' + scope.workspace.label,
        detail: providerAccount(target.grant, t) + ' · ' + source,
        canStart: inherited && catalog.sync.fresh === true,
      },
    ];
  });
}
export function checkFlow(flow: McpAuthorizationFlow, scope: Accounts, server: string, id?: string) {
  if (
    !flow.id ||
    (id && id !== flow.id) ||
    flow.repositoryId !== scope.workspace.id ||
    flow.environmentId !== scope.environmentId ||
    flow.serverName !== server
  )
    throw new Error('Scope mismatch');
  return flow;
}
async function read<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error('Unavailable');
  return (await response.json()) as T;
}
export function useVaultAccounts(scope: Accounts, t: Translate) {
  const [rows, setRows] = useState<ReturnType<typeof accountRows>>();
  const [failed, setFailed] = useState(false);
  const [selected, select] = useState<McpRepositoryServer>();
  const [flow, setFlow] = useState<McpAuthorizationFlow>();
  const [revision, reload] = useState(0);

  const [busy, setBusy] = useState(false);
  const { workspace, environmentId } = scope;
  // Host keys the mount by origin. Search edits must not restart a pending flow.
  const load = useEffectEvent(async () =>
    accountRows(await read<McpRepositoryCatalog>(await scope.readCatalog()), scope, t),
  );
  useEffect(() => {
    if (!workspace.id || !environmentId) return;
    let live = true;
    void (async () => {
      try {
        const next = await load();
        if (live) setRows(next);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [revision, workspace.id, environmentId]);
  async function update(cancel = false) {
    if (!selected || busy) return;

    setBusy(true);
    try {
      const response = flow
        ? await (cancel ? scope.cancelAuthorization(flow.id) : scope.readAuthorization(flow.id))
        : await scope.authorize(selected.name, selected.pluginOwner);
      const next = checkFlow(await read<McpAuthorizationFlow>(response), scope, selected.name, flow?.id);
      if (next.status === 'starting' || next.status === 'waiting') {
        setFlow(next);
        return;
      }
      if (next.status !== 'completed' && next.status !== 'cancelled') throw new Error('Not completed');
      setRows(undefined);
      setFlow(undefined);
      select(undefined);
      reload((n) => n + 1);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  const query = scope.query.trim().toLowerCase();
  const visible = rows?.filter(
    (row) => row.server === selected || (row.title + ' ' + row.detail).toLowerCase().includes(query),
  );
  const url = flow?.authorizationUrl;
  return {
    note: failed
      ? t('mcp.account.unavailable', 'Sign-in details unavailable.')
      : !rows
        ? t('mcp.account.loading', 'Checking sign-in…')
        : undefined,
    rows: visible?.map((row) => {
      const active = row.server === selected;
      const actions: ({ label: string; url: string } | { label: string; run: () => void })[] = [];
      if (active) {
        if (url && url.startsWith('https://'))
          actions.push({ label: t('mcp.ui.openSignInPage', 'Open sign-in page'), url });
        actions.push({
          label: flow ? t('mcp.ui.checkStatus', 'Check status') : t('mcp.account.confirmLogin', 'Continue to sign in'),
          run: () => void update(),
        });
        actions.push({
          label: t('mcp.ui.cancel', 'Cancel'),
          run: () => (flow ? void update(true) : select(undefined)),
        });
      } else if (!selected && row.canStart)
        actions.push({
          label: t('mcp.account.loginFor', 'Sign in for {environment}', { environment: scope.environmentLabel }),
          run: () => select(row.server),
        });
      return {
        ...row,
        actions,
        impact: active
          ? t(
              'mcp.account.loginImpact',
              'This changes the sign-in for {environment} sessions in {workspace} using {server}.',
              { environment: scope.environmentLabel, workspace: workspace.label, server: row.server.name },
            )
          : undefined,
      };
    }),
    busy,
  };
}
