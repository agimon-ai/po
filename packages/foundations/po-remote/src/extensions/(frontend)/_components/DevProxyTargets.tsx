import { useT } from '@agimon-ai/po-core/web';
import { Button, Input, SectionLabel } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect } from 'react';

import { DEV_PROXY_PREFIX } from '../../../types/devProxy';
import {
  createDevProxyTarget,
  deleteDevProxyTarget,
  devProxyStore,
  refreshDevProxyTargets,
} from '../_lib/devProxyStore';
import { useUiState } from '../_lib/uiState';

/**
 * Local dev servers reachable through the cockpit's own address.
 *
 * The `base` line is shown rather than described. A sub-path proxy needs the
 * application to know its base path, exactly as it would behind nginx, and a
 * developer who has to work that out from prose will conclude the feature is
 * broken when their assets 404.
 *
 * Adding a target is host-only, so on a phone the form is replaced by the
 * reason rather than rendered as a button that would be refused.
 */
export function DevProxyTargets() {
  const t = useT();
  const state = useStore(devProxyStore);
  const [name, setName] = useUiState('dev-proxy/name', '');
  const [port, setPort] = useUiState('dev-proxy/port', '');

  useEffect(() => {
    void refreshDevProxyTargets();
  }, []);

  const submit = async (): Promise<void> => {
    if (await createDevProxyTarget(name.trim(), Number(port))) {
      setName((current) => (current === name ? '' : current));
      setPort((current) => (current === port ? '' : current));
    }
  };

  return (
    <div className="flex w-full flex-col gap-1.5">
      <SectionLabel>{t('remote.ui.devSites', 'dev sites')}</SectionLabel>
      <span className="text-sm text-po-dim">
        {t(
          'remote.ui.reachALocalDevServerFromAPairedDeviceOnThisSameAddress',
          'Reach a local dev server from a paired device, on this same address.',
        )}
      </span>

      {state.targets.map((target) => (
        <div
          key={target.name}
          data-testid={`dev-proxy-target-${target.name}`}
          className="flex items-center justify-between gap-3 rounded border border-po-border px-2.5 py-1.5"
        >
          <span className="flex min-w-0 flex-col">
            <a
              // The proxy serves paired devices through the tunnel. At the host, the dev server
              // already answers on its own port under the same base path.
              href={
                state.canRegister
                  ? `http://localhost:${String(target.port)}${DEV_PROXY_PREFIX}${target.name}/`
                  : `${DEV_PROXY_PREFIX}${target.name}/`
              }
              target="_blank"
              rel="noreferrer"
              className="truncate text-sm text-po-hi underline"
              data-testid={`dev-proxy-open-${target.name}`}
            >
              {DEV_PROXY_PREFIX}
              {target.name}/
            </a>
            <span className="truncate text-sm text-po-dim">
              {t('remote.ui.devTargetHint', "port {port} \u00b7 set base: '{base}' in the dev server", {
                port: target.port,
                base: `${DEV_PROXY_PREFIX}${target.name}/`,
              })}
            </span>
          </span>
          {state.canRegister ? (
            <Button
              variant="ghost"
              size="sm"
              data-testid={`dev-proxy-remove-${target.name}`}
              onClick={() => void deleteDevProxyTarget(target.name)}
            >
              {t('remote.ui.remove', 'Remove')}
            </Button>
          ) : null}
        </div>
      ))}

      {state.canRegister ? (
        <div className="flex items-center gap-2">
          <Input
            aria-label={t('remote.ui.devSiteName', 'dev site name')}
            data-testid="dev-proxy-name"
            placeholder={t('remote.ui.storefront', 'storefront')}
            className="min-w-0 flex-1"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <Input
            aria-label={t('remote.ui.devSitePort', 'dev site port')}
            data-testid="dev-proxy-port"
            type="number"
            min={1}
            max={65_535}
            placeholder="3000"
            className="w-24"
            value={port}
            onChange={(event) => setPort(event.target.value)}
          />
          <Button
            variant="outline"
            size="sm"
            data-testid="dev-proxy-add"
            disabled={state.busy || name.trim() === '' || port === ''}
            onClick={() => void submit()}
          >
            {t('remote.ui.add', 'Add')}
          </Button>
        </div>
      ) : (
        <span className="text-sm text-po-dim">
          {t(
            'remote.ui.addADevSiteOnTheHostAPairedDeviceCanOpenTheOnesAlreadyListedButNotNameNewOnes',
            'Add a dev site on the host. A paired device can open the ones already listed, but not name new ones.',
          )}
        </span>
      )}

      {state.error === undefined ? null : (
        <span data-testid="dev-proxy-error" className="text-sm text-po-yellow">
          {state.error}
        </span>
      )}
    </div>
  );
}
