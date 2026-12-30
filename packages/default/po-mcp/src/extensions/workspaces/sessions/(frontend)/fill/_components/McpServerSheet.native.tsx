import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  CopyButton,
  fontOf,
  Input,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { McpOAuthCallbackMode, McpSessionAuthState } from '../../../../../../types/webMcp';
import { removalDescription, type SessionSignIn } from '../_lib/useMcpSignIn';

export interface McpServerSheetProps {
  /** The server the sheet is for; null closes it. */
  server: {
    name: string;
    state: McpSessionAuthState;
    authorizationUrl?: string;
    callbackMode?: McpOAuthCallbackMode;
    oauthEligible?: boolean;
    oauthAuthorized?: boolean;
    /** `${vault:NAME}` secrets the server waits for. */
    missingSecrets?: readonly string[];
  } | null;
  onOpenLink: (url: string) => void;
  account?: SessionSignIn;
  onReauthorize: () => void;
  onUnauthorize?: () => void;
  onDisconnect: () => void;
  onSupplySecret?: (name: string, value: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  onClose: () => void;
}

function ManageRow({ title, hint, onPress }: { title: string; hint?: string; onPress: () => void }) {
  return (
    <Pressable style={styles.manageRow} onPress={onPress} accessibilityRole="button" accessibilityLabel={title}>
      <Text style={styles.title}>{title}</Text>
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
    </Pressable>
  );
}

/**
 * The phone's half of the web authorization dialog: sign-in progress while a link is pending, and
 * Reauthorize or Disconnect once the server is connected. Disconnect keeps saved credentials.
 */
export function McpServerSheet({
  server,
  onOpenLink,
  account,
  onReauthorize,
  onUnauthorize,
  onDisconnect,
  onSupplySecret,
  onClose,
}: McpServerSheetProps) {
  const t = useT();
  const [starting, setStarting] = useState(false);
  const [previousState, setPreviousState] = useState(server?.state);
  const [removal, setRemoval] = useState<string>();
  if (server?.state !== previousState || (starting && server?.authorizationUrl)) {
    setPreviousState(server?.state);
    setStarting(false);
    setRemoval(undefined);
  }
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savingSecret, setSavingSecret] = useState<string | null>(null);
  const [secretErrors, setSecretErrors] = useState<Record<string, string>>({});
  const serverName = server?.name ?? null;

  const [prevServerName, setPrevServerName] = useState(serverName);
  if (prevServerName !== serverName) {
    setPrevServerName(serverName);
    setDrafts({});
    setSavingSecret(null);
    setSecretErrors({});
  }

  const connected = server?.state === 'connected';
  const missingSecrets = connected ? [] : (server?.missingSecrets ?? []);
  const waitsForSecret = missingSecrets.length > 0;
  const url = server?.authorizationUrl;
  const waiting = Boolean(starting || url || server?.state === 'connecting');
  const signingIn =
    (account ? waiting && account.canLogin : !connected) &&
    !waitsForSecret &&
    server !== null &&
    server.state !== 'disabled';
  const dismiss = () => {
    if (waiting && account) onDisconnect();
    onClose();
  };
  const loopbackOnly = server?.callbackMode === 'loopback';

  const submitSecret = async (name: string) => {
    const value = drafts[name] ?? '';
    if (!value || !onSupplySecret || savingSecret !== null) return;
    setSavingSecret(name);
    setSecretErrors((current) => {
      const next = { ...current };
      delete next[name];
      return next;
    });
    try {
      const result = await onSupplySecret(name, value);
      if (result.ok) {
        setDrafts((current) => {
          const next = { ...current };
          delete next[name];
          return next;
        });
      } else {
        setSecretErrors((current) => ({ ...current, [name]: result.error }));
      }
    } finally {
      setSavingSecret(null);
    }
  };
  return (
    <Sheet
      open={server !== null}
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <SheetContent>
        <SheetHeader>
          <View style={styles.headText}>
            <SheetTitle>
              {connected || waitsForSecret
                ? (server?.name ?? '')
                : t('mcp.ui.signInTo', 'Sign in to {value1}', { value1: server?.name ?? '' })}
            </SheetTitle>
            <SheetDescription>
              {connected
                ? t('mcp.ui.connectedInThisSession', 'Connected in this session.')
                : waitsForSecret
                  ? t('mcp.ui.waitingForASecretBeforeItConnects', 'Waiting for a secret before it connects.')
                  : t('mcp.ui.poConnectsAsSoonAsYouApprove', 'Po connects as soon as you approve.')}
            </SheetDescription>
          </View>
        </SheetHeader>
        <SheetBody style={styles.body}>
          {account?.summary ? (
            <Text style={styles.hint} accessibilityLiveRegion="polite">
              {account.summary}
            </Text>
          ) : null}
          {account?.preview && !account.preview.uncertainty && server ? (
            <Text style={styles.hint}>
              {t('mcp.account.impact', 'Signing in affects sessions using {server} in {environment}.', {
                server: server.name,
                environment: account.preview.environmentId,
              })}
            </Text>
          ) : null}
          {waitsForSecret ? (
            <View style={styles.ask}>
              {missingSecrets.map((name) => {
                const value = drafts[name] ?? '';
                const busy = savingSecret === name;
                const error = secretErrors[name];
                return (
                  <View key={name} style={styles.secretRow}>
                    <Text style={styles.askTitle}>
                      {t('mcp.ui.needsSecret', 'Needs secret')} <Text style={styles.askName}>{name}</Text>
                    </Text>
                    {onSupplySecret ? (
                      <>
                        <Input
                          value={value}
                          onChangeText={(next) => setDrafts((current) => ({ ...current, [name]: next }))}
                          placeholder={t('mcp.ui.pasteTheValue', 'Paste the value')}
                          secureTextEntry
                          autoCapitalize="none"
                          autoCorrect={false}
                          autoComplete="off"
                          disabled={busy}
                          accessibilityLabel={t('mcp.ui.secretValueFor', 'Secret value for {name}', { name })}
                        />
                        <Button
                          variant="primary"
                          size="md"
                          disabled={!value || savingSecret !== null}
                          onPress={() => void submitSecret(name)}
                        >
                          {busy ? t('mcp.ui.savingSecret', 'Saving...') : t('mcp.ui.saveSecret', 'Save secret')}
                        </Button>
                        {error ? (
                          <Text accessibilityRole="alert" style={styles.error}>
                            {error}
                          </Text>
                        ) : null}
                      </>
                    ) : null}
                  </View>
                );
              })}
              <Text style={styles.hint}>
                {onSupplySecret
                  ? t(
                      'mcp.ui.savedToVaultAndReconnects',
                      'Saved to your vault, never shown again, and the server reconnects.',
                    )
                  : t(
                      'mcp.ui.addItFromPoOnTheWebInThis',
                      "Add it from Po on the web, in this session's MCP servers. It is saved to your vault and the server reconnects.",
                    )}
              </Text>
            </View>
          ) : null}
          {signingIn ? (
            <>
              {loopbackOnly ? (
                <View style={styles.step}>
                  <View style={styles.stepText}>
                    <Text style={styles.title}>
                      {t('mcp.ui.finishSignInOnHostTitle', 'Finish sign-in on the host computer')}
                    </Text>
                    <Text style={styles.hint}>
                      {t(
                        'mcp.ui.loopbackOnlyPhoneHint',
                        'Sign-in for this server only finishes in a browser on the host computer. Copy the link and open it there.',
                      )}
                    </Text>
                  </View>
                </View>
              ) : (
                <View style={styles.step}>
                  <Text style={styles.stepNumber}>1</Text>
                  <View style={styles.stepText}>
                    <Text style={styles.title}>{t('mcp.ui.approvePoInYourBrowser', 'Approve Po in your browser')}</Text>
                    <Text style={styles.hint}>{t('mcp.ui.itOpensInSafari', 'It opens in Safari.')}</Text>
                  </View>
                  <Button variant="outline" size="sm" disabled={!url} onPress={() => url && onOpenLink(url)}>
                    {t('mcp.ui.open', 'Open')}
                  </Button>
                </View>
              )}
              {url ? (
                <View style={styles.link}>
                  <Text selectable numberOfLines={1} style={styles.url}>
                    {url}
                  </Text>
                  <CopyButton text={url} label={t('mcp.ui.copyLink', 'Copy link')} />
                </View>
              ) : null}
              <View style={styles.waiting}>
                <Spinner />
                <Text style={styles.hint}>
                  {url
                    ? t('mcp.ui.waitingForYouToFinishSigningIn', 'Waiting for you to finish signing in.')
                    : t('mcp.ui.preparingTheSignInLink', 'Preparing the sign-in link.')}
                </Text>
              </View>
            </>
          ) : null}
          {server && server.state !== 'disabled' ? (
            <View style={styles.manage}>
              <Text style={styles.label}>{t('mcp.ui.manage', 'Manage')}</Text>
              {!waitsForSecret &&
              !waiting &&
              (server.oauthEligible || server.state === 'needs-auth') &&
              (!account || account.canLogin) ? (
                <ManageRow
                  title={
                    account?.preview
                      ? t('mcp.account.signIn', 'Sign in for {environment}', {
                          environment: account.preview.environmentId,
                        })
                      : t('mcp.ui.reauthorize', 'Reauthorize')
                  }
                  onPress={() => {
                    setStarting(true);
                    onReauthorize();
                  }}
                />
              ) : null}
              {account ? (
                <ManageRow
                  title={t('mcp.ui.checkStatus', 'Check status')}
                  onPress={() => {
                    setRemoval(undefined);
                    account.reload();
                  }}
                />
              ) : null}
              {!waiting &&
              server.oauthAuthorized &&
              onUnauthorize &&
              account?.preview &&
              !account.preview.uncertainty ? (
                <>
                  <Text style={styles.hint}>{removalDescription(account.preview, t)}</Text>
                  {account.canRemove ? (
                    removal && removal === account.preview.confirmation ? (
                      <>
                        <Button variant="outline" onPress={() => setRemoval(undefined)}>
                          {t('mcp.ui.cancel', 'Cancel')}
                        </Button>
                        <Button variant="danger" onPress={onUnauthorize}>
                          {t('mcp.account.confirm', 'Confirm removal')}
                        </Button>
                      </>
                    ) : (
                      <ManageRow
                        title={t('mcp.account.remove', 'Remove saved sign-in')}
                        onPress={() => setRemoval(account.preview?.confirmation)}
                      />
                    )
                  ) : null}
                </>
              ) : null}
              {connected || waitsForSecret ? (
                <ManageRow
                  title={t('mcp.ui.disconnectFromThisSession', 'Disconnect from this session')}
                  hint={t('mcp.ui.savedCredentialsAreKept', 'Saved credentials are kept')}
                  onPress={onDisconnect}
                />
              ) : null}
            </View>
          ) : null}
        </SheetBody>
        <SheetFooter>
          <Button variant="ghost" onPress={dismiss}>
            {connected && !waiting ? t('mcp.ui.done', 'Done') : t('mcp.ui.cancel', 'Cancel')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => ({
  headText: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
  body: { gap: theme.spacing(4) },
  title: {
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.hi,
  },
  hint: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeightRelaxed.sm, color: theme.colors.dim },
  label: {
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.dim,
  },
  step: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  stepText: { flex: 1, minWidth: 0, gap: 2 },
  stepNumber: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    borderColor: theme.colors.green,
    textAlign: 'center',
    fontSize: theme.fontSize.sm,
    lineHeight: 19,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.green,
  },
  link: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingLeft: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
  url: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  waiting: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  manage: {
    gap: theme.spacing(1),
    paddingTop: theme.spacing(3),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
  },
  manageRow: { minHeight: 44, justifyContent: 'center', gap: 2 },
  ask: {
    gap: theme.spacing(3),
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors['edge-magenta'],
    backgroundColor: theme.colors['tint-magenta'],
  },
  secretRow: { gap: theme.spacing(2) },
  error: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeightRelaxed.sm, color: theme.colors.red },
  askTitle: {
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.magenta,
  },
  askName: { fontFamily: fontOf(theme.fontFamily.mono), fontWeight: theme.fontWeight.medium, color: theme.colors.hi },
}));
