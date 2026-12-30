import { useEffect, useRef, useState } from 'react';

import { providerAccount, signInDetails } from '../../../../../../types/mcpSignIn';
import type { McpSessionSignIn } from '../../../../../../types/webMcp';

type Translate = Parameters<typeof signInDetails>[1];
type SignInClient = {
  session(id: string): {
    sessionSignIn(input: {
      query: { server: string };
    }): Promise<{ ok: true; data: McpSessionSignIn } | { ok: false; status: number }>;
    sessionSignInRemove(input: { body: { server: string; confirmation: string } }): Promise<{ ok: boolean }>;
  };
};

export function removalConfirmation(preview?: McpSessionSignIn) {
  if (!preview?.grant || preview.uncertainty || preview.grant.environmentId !== preview.environmentId) return undefined;
  return preview.confirmation;
}

export function accountDescription(preview: McpSessionSignIn, t: Translate) {
  if (preview.uncertainty === 'refresh')
    return t(
      'mcp.account.refreshUncertain',
      'Could not confirm refresh. Check status before trying again. No other account was used.',
    );
  if (preview.uncertainty === 'run')
    return t('mcp.account.run', 'The action may have run. Check the provider before doing anything else.');
  return signInDetails(preview, t)
    .map(({ label, value }) => label + ': ' + value)
    .join(' · ');
}

export function removalDescription(
  preview: McpSessionSignIn,
  t: Translate,
  environment = t('mcp.account.current', 'Current environment'),
) {
  if (preview.grant && preview.grant.environmentId !== preview.environmentId)
    return t('mcp.account.inherited', 'This sign-in is inherited and cannot be removed here.');
  const fallback = preview.fallback;
  return fallback
    ? t(
        'mcp.account.fallback',
        'Sessions in {environment} will use {account} from {source}. This does not revoke provider access.',
        { environment, account: providerAccount(fallback, t), source: 'Default' },
      )
    : t(
        'mcp.account.noFallback',
        'Sessions in {environment} may need to sign in again. This does not revoke provider access.',
        { environment },
      );
}

/** A read can be retried. A lost removal reply requires a new preview and a new decision. */
export function useMcpSignIn(
  client: SignInClient,
  sessionId: string | null,
  server: string | undefined,
  state: string | undefined,
  t: Translate,
  selection?: { environmentId?: string; environmentLabel?: string },
) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    preview?: McpSessionSignIn;
    legacy?: boolean;
    failed?: boolean;
  }>();
  const [removing, setRemoving] = useState(false);
  const lock = useRef(false);
  const expected = selection?.environmentId;
  const key = JSON.stringify([sessionId, server, state, revision, expected]);
  if (result && result.key !== key) setResult(undefined);
  useEffect(() => {
    if (!sessionId || !server) return;
    let live = true;
    const load = async () => {
      try {
        const reply = await client.session(sessionId).sessionSignIn({ query: { server } });
        if (live)
          setResult(
            reply.ok && (!expected || reply.data.environmentId === expected)
              ? { key, preview: reply.data }
              : { key, legacy: !reply.ok && !expected && reply.status === 404 },
          );
      } catch {
        // A missing workspace route can throw synchronously. Fail closed, just as for a rejected preview.
        if (live) setResult({ key, legacy: false });
      }
    };
    void load();
    return () => {
      live = false;
    };
  }, [client, expected, key, server, sessionId]);
  const current = result?.key === key ? result : undefined;
  const preview = current?.preview;
  const confirmation = removalConfirmation(preview);
  const remove = async () => {
    if (lock.current || !confirmation || !sessionId || !server) return false;
    lock.current = true;
    setRemoving(true);
    const unconfirmed = () => {
      // Drop the confirmation and show the same safe warning for a refusal or a lost reply.
      setResult((current) => (current?.key === key ? { key, failed: true } : current));
      return false;
    };
    try {
      const reply = await client.session(sessionId).sessionSignInRemove({ body: { server, confirmation } });
      return reply.ok ? true : unconfirmed();
    } catch {
      return unconfirmed();
    } finally {
      lock.current = false;
      setRemoving(false);
    }
  };
  return {
    preview,
    loading: !current,
    removing,
    remove,
    reload: () => setRevision((value) => value + 1),
    verified: Boolean(
      !preview?.uncertainty && preview?.grant?.verifiedIdentity?.subject && preview.grant.verifiedIdentity.issuer,
    ),
    canRemove: Boolean(confirmation) && !removing,
    canLogin: Boolean(current?.legacy || (preview && !preview.uncertainty)) && !removing,
    summary:
      !server || !sessionId || current?.legacy
        ? undefined
        : preview
          ? accountDescription(
              {
                ...preview,
                environmentId: t('mcp.account.current', 'Current environment'),
                grant: preview.grant && {
                  ...preview.grant,
                  environmentId:
                    preview.grant.environmentId === preview.environmentId
                      ? t('mcp.account.current', 'Current environment')
                      : 'Default',
                },
              },
              t,
            )
          : !current
            ? t('mcp.account.loading', 'Checking sign-in…')
            : current.failed
              ? t('mcp.account.notRemoved', 'Could not confirm removal. Check status before deciding again.')
              : t('mcp.account.unavailable', 'Sign-in details unavailable.'),
  };
}

export type SessionSignIn = ReturnType<typeof useMcpSignIn>;
