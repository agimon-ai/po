import { t, useT } from '@agimon-ai/po-core/native';
import {
  Button,
  EmptyState,
  fontOf,
  Input,
  Label,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
  Textarea,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { ScrollView, Switch, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { addMcpServer, listMcpServers, type McpConfiguredServer, type McpServerEntry } from '../services/settingsApi';
import { ErrorLine, Group, Row } from './SettingsScreen';

/*
 * The person's own MCP servers at web parity (po-mcp's Settings, MCP servers page): the list, and an
 * Add server sheet that writes ~/.po/mcp.json on the computer. Headers and environment variables
 * are left to the computer, which keeps the phone form short.
 */

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

type Kind = 'remote' | 'local';

/** The sheet's starting values; a story opens it partly filled. */
export interface McpServerDraft {
  kind?: Kind;
  name?: string;
  url?: string;
  command?: string;
  /** One argument per line. */
  args?: string;
  trusted?: boolean;
}

/** "2 servers", the Settings root's line for this section. */
export function mcpServersSummary(servers: readonly McpConfiguredServer[]): string {
  return servers.length === 1
    ? t('native.mcp.summary.one', '1 server')
    : t('native.mcp.summary.many', '{count} servers', { count: String(servers.length) });
}

export interface McpServersModel {
  servers: McpConfiguredServer[] | null;
  error: string;
  adding: boolean;
  pending: boolean;
  addError: string;
  reload: () => Promise<void>;
  openAdd: () => void;
  closeAdd: () => void;
  submit: (name: string, entry: McpServerEntry, trusted: boolean) => void;
}

export function useMcpServers(hostId?: string): McpServersModel {
  const [servers, setServers] = useState<McpConfiguredServer[] | null>(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState(false);
  const [addError, setAddError] = useState('');

  const reload = useCallback(async () => {
    const result = await listMcpServers(hostId);
    if ('servers' in result) {
      setServers(result.servers);
      setError('');
    } else setError(result.error);
  }, [hostId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return {
    servers,
    error,
    adding,
    pending,
    addError,
    reload,
    openAdd: () => {
      setAddError('');
      setAdding(true);
    },
    closeAdd: () => {
      if (!pending) setAdding(false);
    },
    submit: (name, entry, trusted) => {
      if (pending) return;
      setPending(true);
      setAddError('');
      void addMcpServer(name, entry, trusted, hostId)
        .then(async (result) => {
          if ('error' in result) {
            setAddError(result.error);
            return;
          }
          setAdding(false);
          await reload();
        })
        .finally(() => setPending(false));
    },
  };
}

function Field({
  label,
  hint,
  invalid,
  children,
}: {
  label: string;
  hint?: string;
  invalid?: boolean;
  children: ReactNode;
}) {
  return (
    <View style={styles.field}>
      <Label>{label}</Label>
      {children}
      {hint ? <Text style={invalid ? styles.error : styles.hint}>{hint}</Text> : null}
    </View>
  );
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\/\S+$/iu.test(value);
}

function AddServerForm({
  existingNames,
  pending,
  error,
  draft,
  onCancel,
  onSubmit,
}: {
  existingNames: readonly string[];
  pending: boolean;
  error: string;
  draft: McpServerDraft;
  onCancel: () => void;
  onSubmit: (name: string, entry: McpServerEntry, trusted: boolean) => void;
}) {
  const t = useT();
  const { theme } = useUnistyles();
  const [kind, setKind] = useState<Kind>(draft.kind ?? 'remote');
  const [name, setName] = useState(draft.name ?? '');
  const [url, setUrl] = useState(draft.url ?? '');
  const [command, setCommand] = useState(draft.command ?? '');
  const [args, setArgs] = useState(draft.args ?? '');
  const [trusted, setTrusted] = useState(draft.trusted ?? false);

  const trimmed = name.trim();
  const nameError =
    trimmed === ''
      ? undefined
      : !NAME_PATTERN.test(trimmed)
        ? t('native.mcp.name.invalid', 'Use letters, numbers, dashes or underscores.')
        : existingNames.includes(trimmed)
          ? t('native.mcp.name.taken', 'A server named {name} already exists here.', { name: trimmed })
          : undefined;
  const urlError =
    url.trim() !== '' && !isHttpUrl(url.trim())
      ? t('native.mcp.url.invalid', 'Enter an http or https address.')
      : undefined;
  const ready =
    trimmed !== '' &&
    nameError === undefined &&
    (kind === 'remote' ? url.trim() !== '' && urlError === undefined : command.trim() !== '' && trusted);

  const submit = () => {
    if (!ready || pending) return;
    if (kind === 'remote') onSubmit(trimmed, { type: 'http', url: url.trim() }, false);
    else
      onSubmit(
        trimmed,
        {
          command: command.trim(),
          args: args
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean),
        },
        trusted,
      );
  };

  return (
    <>
      <SheetHeader>
        <SheetTitle>{t('native.mcp.add.title', 'Add an MCP server')}</SheetTitle>
      </SheetHeader>
      <SheetBody style={styles.body}>
        <SheetDescription>
          {t(
            'native.mcp.add.description',
            "Sessions in every repository can use it. It's saved to your personal config, ~/.po/mcp.json.",
          )}
        </SheetDescription>
        <SegmentedControl
          options={[
            { value: 'remote', label: t('native.mcp.kind.remote', 'Remote (URL)') },
            { value: 'local', label: t('native.mcp.kind.local', 'Local command') },
          ]}
          value={kind}
          onValueChange={(value) => setKind(value === 'local' ? 'local' : 'remote')}
          accessibilityLabel={t('native.mcp.kind.label', 'Server kind')}
        />
        <Field
          label={t('native.mcp.name.label', 'Name')}
          invalid={nameError !== undefined}
          hint={
            nameError ??
            (trimmed
              ? t('native.mcp.name.preview', 'Tools appear as {prefix}_tool_name.', {
                  prefix: trimmed.replace(/[^A-Za-z0-9]/gu, '_'),
                })
              : t('native.mcp.name.hint', 'Tools appear with this name in front.'))
          }
        >
          <Input
            value={name}
            onChangeText={setName}
            // no-untranslated-jsx: ignore - Example server identifier
            placeholder="linear"
            invalid={nameError !== undefined}
            accessibilityLabel={t('native.mcp.name.label', 'Name')}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.mono}
          />
        </Field>
        {kind === 'remote' ? (
          <>
            <Field
              label={t('native.mcp.url.label', 'Server URL')}
              invalid={urlError !== undefined}
              {...(urlError ? { hint: urlError } : {})}
            >
              <Input
                value={url}
                onChangeText={setUrl}
                // no-untranslated-jsx: ignore - Example MCP endpoint URL
                placeholder="https://mcp.example.com/mcp"
                invalid={urlError !== undefined}
                accessibilityLabel={t('native.mcp.url.label', 'Server URL')}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                style={styles.mono}
              />
            </Field>
            <Text style={styles.hint}>
              {t('native.mcp.url.signInHint', 'If the server uses sign-in, you can authorize it right after adding.')}
            </Text>
          </>
        ) : (
          <>
            <Field label={t('native.mcp.command.label', 'Command')}>
              <Input
                value={command}
                onChangeText={setCommand}
                // no-untranslated-jsx: ignore - Executable name
                placeholder="npx"
                accessibilityLabel={t('native.mcp.command.label', 'Command')}
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.mono}
              />
            </Field>
            <Field
              label={t('native.mcp.args.label', 'Arguments')}
              hint={t('native.mcp.args.hint', 'One argument per line, so paths with spaces stay whole.')}
            >
              <Textarea
                rows={3}
                value={args}
                onChangeText={setArgs}
                accessibilityLabel={t('native.mcp.args.label', 'Arguments')}
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.mono}
              />
            </Field>
            <View style={styles.trust}>
              <Text style={styles.trustTitle}>{t('native.mcp.trust.title', 'This runs on your machine')}</Text>
              <Text style={styles.hint}>
                {t(
                  'native.mcp.trust.body',
                  "Po starts this command with your user's permissions whenever a session uses it. Only add commands you trust.",
                )}
              </Text>
              <View style={styles.trustRow}>
                <Text style={styles.trustLabel}>{t('native.mcp.trust.label', 'I trust this command')}</Text>
                <Switch
                  value={trusted}
                  onValueChange={setTrusted}
                  accessibilityLabel={t('native.mcp.trust.label', 'I trust this command')}
                  trackColor={{ false: theme.colors.border, true: theme.colors.green }}
                />
              </View>
            </View>
          </>
        )}
        <ErrorLine>{error}</ErrorLine>
      </SheetBody>
      <SheetFooter>
        <Button variant="ghost" disabled={pending} onPress={onCancel}>
          {t('native.common.cancel', 'Cancel')}
        </Button>
        <Button variant="primary" disabled={!ready} loading={pending} onPress={submit}>
          {t('native.mcp.addServer', 'Add server')}
        </Button>
      </SheetFooter>
    </>
  );
}

export interface McpServersScreenProps extends Omit<McpServersModel, 'reload'> {
  onRetry: () => void;
  /** The sheet's starting values when it opens. */
  draft?: McpServerDraft;
}

export function McpServersScreen({
  servers,
  error,
  adding,
  pending,
  addError,
  openAdd,
  closeAdd,
  submit,
  onRetry,
  draft = {},
}: McpServersScreenProps) {
  const t = useT();
  return (
    <>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.lede}>
          {t(
            'native.mcp.lede',
            'Your own MCP servers, available in every repository. A repository server with the same name wins.',
          )}
        </Text>
        {servers === null && !error ? (
          <Spinner color="green" label={t('native.mcp.reading', 'Reading your servers')} />
        ) : null}
        {servers === null && error ? (
          <Group label={t('native.mcp.servers', 'Servers')}>
            <Row
              title={t('native.mcp.readFailed', "Po couldn't read your servers just now")}
              description={t('native.mcp.nothingChanged', 'Nothing has changed.')}
              last
            >
              <Button variant="outline" size="sm" onPress={onRetry}>
                {t('native.common.tryAgain', 'Try again')}
              </Button>
            </Row>
          </Group>
        ) : (
          <ErrorLine>{error}</ErrorLine>
        )}
        {servers ? (
          <Group label={t('native.mcp.servers', 'Servers')}>
            {servers.length === 0 ? (
              <EmptyState
                size="compact"
                surface="plain"
                title={t('native.mcp.empty.title', 'No servers yet')}
                description={t(
                  'native.mcp.empty.description',
                  'Servers you add here are available in every repository.',
                )}
              />
            ) : (
              servers.map((server, index) => (
                <Row
                  key={server.name}
                  title={server.name}
                  description={
                    <Text style={styles.hint} numberOfLines={1}>
                      {server.kind === 'remote'
                        ? t('native.mcp.kind.remoteShort', 'Remote')
                        : t('native.mcp.kind.local', 'Local command')}{' '}
                      · <Text style={styles.mono}>{server.target}</Text>
                    </Text>
                  }
                  last={index === servers.length - 1}
                />
              ))
            )}
          </Group>
        ) : null}
        {servers ? (
          <Button variant="outline" onPress={openAdd}>
            {t('native.mcp.addServer', 'Add server')}
          </Button>
        ) : null}
      </ScrollView>
      <Sheet
        open={adding}
        onOpenChange={(open) => {
          if (!open) closeAdd();
        }}
      >
        <SheetContent>
          {/* Mounted only while open, so it never reopens half filled. */}
          {adding ? (
            <AddServerForm
              existingNames={(servers ?? []).map((server) => server.name)}
              pending={pending}
              error={addError}
              draft={draft}
              onCancel={closeAdd}
              onSubmit={submit}
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    content: {
      gap: theme.spacing(5),
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(4),
      paddingBottom: theme.spacing(10),
    },
    lede: {
      ...text('base', theme.colors.dim),
      lineHeight: theme.lineHeightRelaxed.base,
      paddingHorizontal: theme.spacing(1),
    },
    mono: { fontFamily: fontOf(theme.fontFamily.mono) },
    body: { gap: theme.spacing(4) },
    field: { gap: theme.spacing(1.5) },
    hint: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    error: { ...text('sm', theme.colors.red), lineHeight: theme.lineHeightRelaxed.sm },
    trust: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors['edge-magenta'],
      backgroundColor: theme.colors['tint-magenta'],
    },
    trustTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    trustRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: theme.spacing(3) },
    trustLabel: text('base', theme.colors.text),
  };
});
