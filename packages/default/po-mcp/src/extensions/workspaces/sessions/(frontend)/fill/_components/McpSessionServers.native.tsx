import { currentLocale, useT } from '@agimon-ai/po-core/native';
import { Button, Dot, type DotTone, fontOf, KebabIcon, Spinner, Switch } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { mcpSession } from '../../../../../../../generated/client.native';
import type { McpSessionApprovalStatus, McpSessionAuthState } from '../../../../../../types/webMcp';
import { useMcpSignIn } from '../_lib/useMcpSignIn';

/** One tool a server offers, and whether its schema is in the model's context. */
export interface McpSessionServerTool {
  name: string;
  tokens?: number;
  active: boolean;
}

export interface McpSessionServerRow {
  name: string;
  state: McpSessionAuthState;
  oauthEligible?: boolean;
  tools: readonly McpSessionServerTool[];
  /** Vault secrets the server waits for; while any is missing it reads as a gentle ask, not a failure. */
  missingSecrets?: readonly string[];
}

function AccountSummary({ sessionId, server }: { sessionId: string; server: McpSessionServerRow }) {
  const account = useMcpSignIn(mcpSession, sessionId, server.name, server.state, useT());
  return account.summary ? <Text style={styles.hint}>{account.summary}</Text> : null;
}

type Action = 'signIn' | 'connect' | 'retry';

type Ink = 'dim' | 'magenta' | 'red';

function tokenLabel(tool: McpSessionServerTool): string {
  const count = tool.tokens === undefined ? '-' : `~${tool.tokens.toLocaleString(currentLocale())}`;
  return tool.active ? count : `(${count})`;
}

export interface McpSessionServersProps {
  sessionId?: string | null;
  servers: readonly McpSessionServerRow[];
  approval?: McpSessionApprovalStatus;
  onApprovalChange?: (enabled: boolean) => void;
  /** Sign in, connect, and try again all start the server's authorization. */
  onAuthorize: (server: string) => void;
  /** The server's sheet: sign-in progress, reauthorize, disconnect. */
  onOpenServer: (server: string) => void;
  onOpenTool: (server: string, tool: string) => void;
}

/**
 * The session's MCP servers on the phone, at parity with the web Context section: every configured
 * server stays listed, including one waiting for OAuth that has no tools yet, so it can be connected.
 */
export function McpSessionServers({
  sessionId,
  servers,
  approval,
  onApprovalChange,
  onAuthorize,
  onOpenServer,
  onOpenTool,
}: McpSessionServersProps) {
  const t = useT();
  /** What each state reads as, its dot, its ink, and the one action it offers. */
  const STATE: Record<McpSessionAuthState, { label: string; dot: DotTone; ink: Ink; action?: Action }> = {
    connected: { label: t('mcp.ui.connected', 'Connected'), dot: 'green', ink: 'dim' },
    connecting: { label: t('mcp.ui.connecting', 'Connecting'), dot: 'muted', ink: 'dim' },
    degraded: { label: t('mcp.ui.degraded', 'Degraded'), dot: 'yellow', ink: 'dim' },
    'needs-auth': {
      label: t('mcp.ui.needsSignIn', 'Needs sign-in'),
      dot: 'muted',
      ink: 'magenta',
      action: 'signIn',
    },
    'not-connected': {
      label: t('mcp.ui.notConnected', 'Not connected'),
      dot: 'muted',
      ink: 'dim',
      action: 'connect',
    },
    closed: {
      label: t('mcp.ui.disconnected', 'Disconnected'),
      dot: 'muted',
      ink: 'dim',
      action: 'connect',
    },
    failed: { label: t('mcp.ui.couldnTConnect', "Couldn't connect"), dot: 'red', ink: 'red', action: 'retry' },
    disabled: { label: t('mcp.ui.disabled', 'Disabled'), dot: 'muted', ink: 'dim' },
  };

  const ACTION_LABEL: Record<Action, string> = {
    signIn: t('mcp.ui.signInLabel', 'Sign in'),
    connect: t('mcp.ui.connect', 'Connect'),
    retry: t('mcp.ui.tryAgain', 'Try again'),
  };

  /** A missing secret is the person's to give from the web panel, so there is no action here. */
  const NEEDS_SECRET: (typeof STATE)[McpSessionAuthState] = {
    label: t('mcp.ui.needsSecret', 'Needs secret'),
    dot: 'muted',
    ink: 'magenta',
  };

  const [revealedServers, setRevealedServers] = useState(1);
  const serversWithTools = servers.filter((server) => server.tools.length > 0);
  const visibleTools = new Set(serversWithTools.slice(0, revealedServers).map((server) => server.name));
  if (servers.length === 0) return null;
  const approvalLabel = t('mcp.ui.autoApproveDestructiveTools', 'Auto-approve destructive MCP tools');
  return (
    <View testID="context-mcp-auth" style={styles.section}>
      <View style={styles.head}>
        <Text style={styles.title} accessibilityRole="header">
          {t('mcp.ui.mcpServers', 'MCP servers')}
        </Text>
        <Text style={styles.hint}>
          {t(
            'mcp.ui.serversThisSessionCanUseTapAServerFor',
            'Servers this session can use. Tap a server for its tools.',
          )}
        </Text>
      </View>
      {servers.map((server, index) => {
        const waitsForSecret = server.state !== 'connected' && (server.missingSecrets?.length ?? 0) > 0;
        const view = waitsForSecret ? NEEDS_SECRET : STATE[server.state];
        const action =
          !waitsForSecret && server.state === 'not-connected' && server.oauthEligible ? 'signIn' : view.action;
        return (
          <View key={server.name} style={[styles.server, index > 0 && styles.divider]}>
            <View style={styles.row}>
              <Dot tone={view.dot} pulse={server.state === 'connecting'} />
              <Text numberOfLines={1} style={styles.name}>
                {server.name}
              </Text>
              <Text style={styles.ink(view.ink)}>{view.label}</Text>
              {server.state === 'connecting' ? <Spinner /> : null}
              {action ? (
                <Button
                  variant="outline"
                  size="sm"
                  onPress={() => onAuthorize(server.name)}
                  accessibilityLabel={`${ACTION_LABEL[action]}: ${server.name}`}
                >
                  {ACTION_LABEL[action]}
                </Button>
              ) : null}
              <Pressable
                onPress={() => onOpenServer(server.name)}
                hitSlop={12}
                accessibilityRole="button"
                accessibilityLabel={t('mcp.ui.manageServer', 'Manage {name}', { name: server.name })}
              >
                <KebabIcon size={16} />
              </Pressable>
            </View>
            {sessionId && server.oauthEligible && !waitsForSecret && server.state !== 'disabled' ? (
              <AccountSummary sessionId={sessionId} server={server} />
            ) : null}
            {server.tools.length > 0 && visibleTools.has(server.name) ? (
              <View style={styles.tools}>
                {server.tools.map((tool) => (
                  <Pressable
                    key={tool.name}
                    style={styles.tool}
                    onPress={() => onOpenTool(server.name, tool.name)}
                    accessibilityRole="button"
                    accessibilityLabel={t('mcp.ui.openSchemaFor', 'Open schema for {name}', { name: tool.name })}
                  >
                    <Text style={styles.kind}>{t('mcp.ui.toolBadge', 'T')}</Text>
                    <Text numberOfLines={1} style={[styles.toolName, !tool.active && styles.inactive]}>
                      {tool.name}
                    </Text>
                    <Text style={styles.tokens}>{tokenLabel(tool)}</Text>
                  </Pressable>
                ))}
              </View>
            ) : server.tools.length > 0 ? (
              <Text style={[styles.hint, styles.indent]}>
                {t('mcp.ui.toolCount', '{count} tools', { count: server.tools.length })}
              </Text>
            ) : server.state === 'needs-auth' ? (
              <Text style={[styles.hint, styles.indent]}>
                {t('mcp.ui.toolsAppearAfterYouSignIn', 'Tools appear after you sign in.')}
              </Text>
            ) : null}
          </View>
        );
      })}
      {revealedServers < serversWithTools.length ? (
        <View style={styles.head}>
          <Text style={styles.hint}>
            {t('mcp.ui.serverToolsProgress', "{count} of {total} servers' tools shown", {
              count: revealedServers,
              total: serversWithTools.length,
            })}
          </Text>
          <Button variant="ghost" onPress={() => setRevealedServers((count) => count + 1)}>
            {t('mcp.ui.showMoreServerTools', 'Show more server tools')}
          </Button>
        </View>
      ) : null}
      {approval ? (
        <View style={[styles.row, styles.divider, styles.server]} testID="context-mcp-approval">
          <View style={styles.approvalCopy}>
            <Text style={styles.approvalLabel}>{approvalLabel}</Text>
            <Text style={styles.hint}>
              {approval.host
                ? t(
                    'mcp.ui.lockedOnByHostMcpSettings',
                    'Locked on by this host’s MCP settings. Turn it off there to be asked again.',
                  )
                : approval.session
                  ? t(
                      'mcp.ui.thisSessionOnlyItStaysOnWhenTheSession',
                      'This session only. It stays on when the session restarts.',
                    )
                  : t(
                      'mcp.ui.poAsksBeforeEachOneHereAndOnHome',
                      'Po asks before each one, here and on Home. Read-only tools run straight away.',
                    )}
            </Text>
          </View>
          <Switch
            value={approval.host || approval.session}
            disabled={approval.host || !onApprovalChange}
            accessibilityLabel={approvalLabel}
            onValueChange={(enabled) => onApprovalChange?.(enabled)}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  section: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(3) },
  head: { gap: theme.spacing(1), paddingBottom: theme.spacing(1) },
  title: {
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  hint: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeightRelaxed.sm, color: theme.colors.dim },
  server: { gap: theme.spacing(2), paddingVertical: theme.spacing(3) },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2.5), minHeight: 44 },
  approvalLabel: {
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  approvalCopy: { flex: 1, gap: theme.spacing(1) },
  name: {
    flex: 1,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  ink: (token: Ink) => ({ fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors[token] }),
  indent: { paddingLeft: theme.spacing(5) },
  tools: { gap: theme.spacing(0.5), paddingLeft: theme.spacing(5) },
  tool: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3), minHeight: 44 },
  kind: {
    width: 12,
    fontSize: theme.fontSize['2xs'],
    lineHeight: theme.lineHeight['2xs'],
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.violet,
  },
  toolName: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.hi,
  },
  inactive: { color: theme.colors.dim },
  tokens: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
}));
