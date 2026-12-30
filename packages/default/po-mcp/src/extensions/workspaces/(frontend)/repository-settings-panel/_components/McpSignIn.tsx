import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { McpRepositoryServer, McpSignInGrant } from '../../../../../types/webMcp';
import { mcpServerSourceSummary } from '../_lib/mcpServerSources';
import { type McpRequest, readMcpCatalog, removeMcpSignIn } from '../_lib/mcpSettingsApi';
import { McpCredentialTarget, useMcpEnvironments } from './McpCredentialTarget';

export function GrantSummary({ grant }: { grant: McpSignInGrant }) {
  const t = useT();
  const identity = grant.verifiedIdentity;
  return (
    <span className="break-all">
      {identity
        ? t('mcp.ui.verifiedSubject', '{subject} at {issuer}', { subject: identity.subject, issuer: identity.issuer })
        : t('mcp.ui.unverified', 'Account not verified')}{' '}
      ·{' '}
      {grant.holder === 'device'
        ? t('mcp.ui.thisComputer', 'This computer')
        : t('mcp.ui.accountVault', 'Account Vault')}
    </span>
  );
}

interface SignInProps {
  initialEnvironment?: { id: string; label: string };
  request: McpRequest;
  requestWithStepUp: McpRequest;
  server: McpRepositoryServer;
  repositoryId: string;
  onCloseAutoFocus?: (event: Event) => void;
  onCancel: () => void;
  onConfirm: (environmentId?: string) => void;
  onRemoved: () => void;
}

export function McpSignIn(props: SignInProps) {
  const { request, server, onCancel } = props;
  const t = useT();
  const profiles = useMcpEnvironments(request);
  const [environmentId, setEnvironmentId] = useState(props.initialEnvironment?.id);
  const [removalTitle, reviewRemoval] = useState<string>();
  const [pending, setPending] = useState(false);
  const label =
    profiles?.find((profile) => profile.id === environmentId)?.label ??
    (environmentId ? (props.initialEnvironment?.label ?? environmentId) : t('mcp.ui.defaultEnvironment', 'Default'));
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) onCancel();
      }}
    >
      <DialogContent onCloseAutoFocus={props.onCloseAutoFocus}>
        <DialogHeader dismissible={!pending}>
          <div className="min-w-0 break-words">
            <DialogTitle>
              {removalTitle ??
                t('mcp.ui.signInFor', 'Sign in to {server} for {environment}', {
                  server: server.name,
                  environment: label,
                })}
            </DialogTitle>
            <DialogDescription>
              {removalTitle
                ? t('mcp.account.removalScope', '{server} in {environment}', {
                    server: server.name,
                    environment: label,
                  }) + ' · '
                : null}
              {mcpServerSourceSummary(server.management)} {server.management?.target}
            </DialogDescription>
          </div>
        </DialogHeader>
        {!removalTitle && (
          <DialogBody className="space-y-4">
            <McpCredentialTarget
              profiles={profiles}
              value={environmentId}
              onChange={setEnvironmentId}
              disabled={pending}
            />
          </DialogBody>
        )}
        <Preview
          removing={!!removalTitle}
          reviewRemoval={reviewRemoval}
          label={label}
          key={environmentId ?? 'default'}
          {...props}
          environmentId={environmentId}
          pending={pending}
          setPending={setPending}
        />
      </DialogContent>
    </Dialog>
  );
}

function Preview({
  request,
  requestWithStepUp,
  server,
  repositoryId,
  onConfirm,
  onCancel,
  onRemoved,
  environmentId,
  pending,
  setPending,
  removing,
  reviewRemoval,
  label,
}: SignInProps & {
  removing: boolean;
  reviewRemoval: (title: string) => void;
  label: string;
  environmentId?: string;
  pending: boolean;
  setPending: (pending: boolean) => void;
}) {
  const t = useT();
  const [preview, setPreview] = useState<McpRepositoryServer>();
  const [failed, setFailed] = useState(false);

  const [uncertain, setUncertain] = useState(false);
  useEffect(() => {
    let current = true;
    void readMcpCatalog(request, repositoryId, environmentId).then(
      (result) => {
        if (!current) return;
        const row =
          'value' in result &&
          result.value?.sync?.fresh &&
          result.value.repositoryId === repositoryId &&
          Array.isArray(result.value.servers)
            ? result.value.servers.find((item) => item.name === server.name)
            : undefined;
        if (
          !row ||
          row.management?.owner !== server.management?.owner ||
          row.management?.revision !== server.management?.revision ||
          row.management?.target !== server.management?.target ||
          row.pluginOwner?.pluginId !== server.pluginOwner?.pluginId ||
          (row.signIn && row.signIn.environmentId !== (environmentId ?? 'default'))
        )
          setFailed(true);
        else setPreview(row);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [request, repositoryId, server, environmentId]);
  const signIn = preview?.signIn;
  const inherited = signIn && signIn.grant.environmentId !== signIn.environmentId;
  const confirmation = inherited ? undefined : signIn?.confirmation;
  const remove = async () => {
    if (!confirmation || pending || uncertain) return;
    setPending(true);
    try {
      const result = await removeMcpSignIn(requestWithStepUp, {
        repositoryId,
        serverName: server.name,
        environmentId: environmentId ?? 'default',
        confirmation,
      });
      if ('value' in result && result.value?.removed === true) onRemoved();
      else setUncertain(true);
    } catch {
      setUncertain(true);
    } finally {
      setPending(false);
    }
  };
  return (
    <>
      <DialogBody className="space-y-3 text-sm text-po-text">
        {failed ? (
          <p role="alert">
            {t('mcp.ui.previewFailed', 'Could not confirm the server and credentials. Refresh the catalog.')}
          </p>
        ) : !preview ? (
          <output>{t('mcp.ui.readingTheCatalog', 'Reading the catalog')}</output>
        ) : (
          <>
            {signIn ? (
              <p>
                <GrantSummary grant={signIn.grant} />{' '}
                {inherited ? t('mcp.ui.fromDefault', 'Inherited from Default. Remove it only in Default.') : null}
              </p>
            ) : null}
            {removing ? (
              <>
                <p>
                  {t(
                    'mcp.ui.removeImpact',
                    'Remove this sign-in from Po? Server configuration and provider access will not change.',
                  )}
                </p>
                <p>
                  {signIn?.fallback ? (
                    <>
                      {t('mcp.ui.useDefault', 'Sessions will use Default instead:')}{' '}
                      <GrantSummary grant={signIn.fallback} />
                    </>
                  ) : (
                    t('mcp.ui.noFallback', 'Sessions using this sign-in will need to sign in again.')
                  )}
                </p>
              </>
            ) : (
              <p>
                {environmentId
                  ? t(
                      'mcp.ui.overrideImpact',
                      'Only sessions using this environment will use the new sign-in. Default stays unchanged.',
                    )
                  : t('mcp.ui.defaultImpact', 'Sessions using Default or inheriting this sign-in may change accounts.')}
              </p>
            )}
            {uncertain ? (
              <p role="alert">
                {t(
                  'mcp.ui.removalFailed',
                  'Could not remove the sign-in. Check the current sign-in before trying again.',
                )}
              </p>
            ) : null}
          </>
        )}
      </DialogBody>
      <DialogFooter className="flex-wrap px-4 py-3">
        <Button variant="ghost" disabled={pending} onClick={onCancel}>
          {removing && environmentId
            ? t('mcp.account.keep', 'Keep {environment}', { environment: label })
            : t('mcp.ui.cancel', 'Cancel')}
        </Button>
        {confirmation ? (
          <Button
            variant="danger-outline"
            disabled={pending || uncertain || failed}
            onClick={() =>
              removing
                ? void remove()
                : reviewRemoval(
                    signIn?.fallback
                      ? t('mcp.account.useDefault', 'Use Default instead?')
                      : t('mcp.account.remove', 'Remove saved sign-in'),
                  )
            }
          >
            {removing
              ? environmentId
                ? t('mcp.account.removeOverride', 'Remove override')
                : t('mcp.ui.confirmRemoveSignIn', 'Confirm removal')
              : t('mcp.ui.removeSignIn', 'Remove sign-in')}
          </Button>
        ) : null}
        {!removing ? (
          <Button variant="primary" disabled={!preview || failed} onClick={() => onConfirm(environmentId)}>
            {t('mcp.ui.continue', 'Continue')}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}
