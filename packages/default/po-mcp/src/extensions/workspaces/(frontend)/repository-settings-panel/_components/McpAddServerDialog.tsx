import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Checkbox,
  ChevronRightIcon,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsList,
  TabsTrigger,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type {
  McpServerEntry,
  McpServerScope,
  McpServerTarget,
  McpServerTargetOption,
} from '../../../../../types/webMcp';
import { mcpTargetFromKey, mcpTargetKey, mcpTargetOptions } from '../_lib/mcpServerSources';
import type { McpRequest } from '../_lib/mcpSettingsApi';
import { McpCredentialTarget, useMcpEnvironments } from './McpCredentialTarget';

/** What the dialog submits; `trusted` is the person's confirmation for a local command. */
export interface McpAddServerSubmission {
  name: string;
  entry: McpServerEntry;
  trusted: boolean;
  environmentId?: string;
  /** Header (remote) or env (local) names whose values go to Po's vault instead of the config. */
  secretFields: string[];
  /** Repository scope only: the workspace's `.mcp.json` or one writable plugin's, by id. */
  target?: McpServerTarget;
}

type Kind = 'remote' | 'local';

export interface McpAddServerDialogProps {
  request?: McpRequest;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  scope: McpServerScope;
  /**
   * Repository scope only: the files this workspace can write, from the catalog. With a writable
   * plugin among them the dialog asks where to save.
   */
  targets?: readonly McpServerTargetOption[];
  /** Names already configured in this scope; a duplicate would replace a server silently. */
  existingNames: readonly string[];
  onSubmit: (submission: McpAddServerSubmission) => void;
  pending?: boolean;
  /** The server's refusal, shown as written. */
  error?: string;
  /** The form's starting values, so a retry after a refusal keeps what was typed. */
  defaultValues?: McpAddServerDraft;
  /** Whether this host can run local command (stdio) servers. Defaults to true for older hosts. */
  allowLocalCommands?: boolean;
}

export interface McpAddServerDraft {
  kind?: Kind;
  name?: string;
  url?: string;
  command?: string;
  /** One argument per line. */
  args?: string;
  /** One header per line, as `Name: value`. */
  headers?: string;
  /** One variable per line, as `KEY=value`. */
  env?: string;
  trusted?: boolean;
  /** Per-name "keep in vault" choices that differ from the default. */
  vault?: Record<string, boolean>;
  /** The chosen target, as its select key. */
  target?: string;
}

const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
/** Names whose value is usually a credential, so the vault is the default for them. */
const SECRET_NAME_PATTERN = /key|token|secret/i;

/** Kept in the vault unless the person says otherwise: `Authorization`, and names that look like credentials. */
function vaultByDefault(name: string): boolean {
  return name.toLowerCase() === 'authorization' || SECRET_NAME_PATTERN.test(name);
}

function targetCopy(option: McpServerTargetOption, t: ReturnType<typeof useT>): string {
  return option.kind === 'repository'
    ? scopeCopy(t).repository
    : t(
        'mcp.ui.pluginTargetHint',
        "Sessions that load the {plugin} plugin can use it after you add it. It's saved to that plugin's .mcp.json in this repository.",
        { plugin: option.pluginName },
      );
}

const scopeCopy = (t: ReturnType<typeof useT>): Record<McpServerScope, string> => ({
  repository: t(
    'mcp.ui.repositoryTargetHint',
    "Sessions in this repository can use it after you add it. It's saved to .mcp.json in this repository.",
  ),
  host: t(
    'mcp.ui.hostTargetHint',
    "Sessions in every repository can use it after you add it. It's saved to your personal config, ~/.po/mcp.json.",
  ),
});

/** `KEY<separator>value` per line; blank lines are skipped. */
function parsePairs(text: string, separator: string): Record<string, string> | undefined {
  const pairs = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const at = line.indexOf(separator);
      return at > 0 ? [line.slice(0, at).trim(), line.slice(at + 1).trim()] : [line, ''];
    });
  return pairs.length > 0 ? Object.fromEntries(pairs) : undefined;
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol;
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Add one MCP server: a remote URL by default, or a local command behind an
 * explicit trust confirmation, because a stdio entry runs with the person's
 * own permissions. Validation here is for feedback only; the server checks again.
 */
export function McpAddServerDialog({
  request,
  open,
  onOpenChange,
  onCloseAutoFocus,
  scope,
  targets,
  existingNames,
  onSubmit,
  pending = false,
  error,
  defaultValues = {},
  allowLocalCommands = true,
}: McpAddServerDialogProps) {
  const t = useT();
  const profiles = useMcpEnvironments(request);
  const [environmentId, setEnvironmentId] = useState<string>();
  const targetOptions = scope === 'repository' ? mcpTargetOptions(targets) : [];
  const [targetKey, setTargetKey] = useState(defaultValues.target ?? mcpTargetKey({ kind: 'repository' }));
  const chosen = mcpTargetFromKey(targetOptions, targetKey) ?? targetOptions[0];
  const target: McpServerTarget | undefined =
    chosen?.kind === 'plugin' ? { kind: 'plugin', pluginId: chosen.pluginId } : undefined;
  const [kind, setKind] = useState<Kind>(allowLocalCommands ? (defaultValues.kind ?? 'remote') : 'remote');
  const activeKind: Kind = allowLocalCommands ? kind : 'remote';
  const [name, setName] = useState(defaultValues.name ?? '');
  const [url, setUrl] = useState(defaultValues.url ?? '');
  const [headers, setHeaders] = useState(defaultValues.headers ?? '');
  const [command, setCommand] = useState(defaultValues.command ?? '');
  const [args, setArgs] = useState(defaultValues.args ?? '');
  const [env, setEnv] = useState(defaultValues.env ?? '');
  const [trusted, setTrusted] = useState(defaultValues.trusted ?? false);
  const [vault, setVault] = useState<Record<string, boolean>>(defaultValues.vault ?? {});

  const keepsInVault = (field: string) => vault[field] ?? vaultByDefault(field);
  // Only a field with a value can be stored; the server refuses an empty one.
  const secretFieldsOf = (pairs: Record<string, string> | undefined) =>
    Object.entries(pairs ?? {})
      .filter(([field, value]) => value !== '' && keepsInVault(field))
      .map(([field]) => field);

  const trimmedName = name.trim();
  const nameError =
    trimmedName === ''
      ? undefined
      : !NAME_PATTERN.test(trimmedName)
        ? t('mcp.ui.useLettersNumbersDashesOrUnderscores', 'Use letters, numbers, dashes or underscores.')
        : existingNames.includes(trimmedName)
          ? t('mcp.ui.duplicateName', 'A server named {name} already exists here.', { name: trimmedName })
          : undefined;
  const urlError =
    url.trim() !== '' && !isHttpUrl(url.trim())
      ? t('mcp.ui.enterAnHttpOrHttpsAddress', 'Enter an http or https address.')
      : undefined;
  const ready =
    trimmedName !== '' &&
    nameError === undefined &&
    (activeKind === 'remote' ? url.trim() !== '' && urlError === undefined : command.trim() !== '' && trusted);

  const submit = () => {
    if (!ready || pending) return;
    if (activeKind === 'remote') {
      const parsedHeaders = parsePairs(headers, ':');
      onSubmit({
        ...(environmentId ? { environmentId } : {}),
        name: trimmedName,
        entry: { type: 'http', url: url.trim(), ...(parsedHeaders ? { headers: parsedHeaders } : {}) },
        trusted: false,
        secretFields: secretFieldsOf(parsedHeaders),
        ...(target ? { target } : {}),
      });
    } else {
      const parsedEnv = parsePairs(env, '=');
      onSubmit({
        ...(environmentId ? { environmentId } : {}),
        name: trimmedName,
        entry: {
          command: command.trim(),
          args: args
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean),
          ...(parsedEnv ? { env: parsedEnv } : {}),
        },
        trusted,
        secretFields: secretFieldsOf(parsedEnv),
        ...(target ? { target } : {}),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="mcp-add-server-dialog" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader className="items-start px-4 py-4 sm:px-5" dismissible>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <DialogTitle>{t('mcp.ui.addAnMCPServer', 'Add an MCP server')}</DialogTitle>
            <DialogDescription>{chosen ? targetCopy(chosen, t) : scopeCopy(t)[scope]}</DialogDescription>
          </div>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogBody className="gap-4 px-4 py-4 sm:px-5 sm:py-5">
            {targetOptions.length > 1 ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="mcp-add-target">{t('mcp.ui.saveTo', 'Save to')}</Label>
                <Select value={chosen ? mcpTargetKey(chosen) : targetKey} onValueChange={setTargetKey}>
                  <SelectTrigger id="mcp-add-target" data-testid="mcp-add-target">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {targetOptions.map((option) => (
                      <SelectItem key={mcpTargetKey(option)} value={mcpTargetKey(option)}>
                        {option.kind === 'repository'
                          ? t('mcp.ui.workspaceTarget', 'This workspace (.mcp.json)')
                          : t('mcp.ui.pluginTarget', 'Plugin {plugin} (.mcp.json)', { plugin: option.pluginName })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            {allowLocalCommands ? (
              <Tabs value={activeKind} onValueChange={(value) => setKind(value === 'local' ? 'local' : 'remote')}>
                <TabsList aria-label={t('mcp.ui.serverKind', 'Server kind')}>
                  <TabsTrigger value="remote">{t('mcp.ui.remoteURL', 'Remote (URL)')}</TabsTrigger>
                  <TabsTrigger value="local">{t('mcp.ui.localCommand', 'Local command')}</TabsTrigger>
                </TabsList>
              </Tabs>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="mcp-add-name">{t('mcp.ui.name', 'Name')}</Label>
              <Input
                id="mcp-add-name"
                className="font-mono"
                value={name}
                // no-untranslated-jsx: ignore - Example server identifier, not a person-facing label.
                placeholder="linear"
                aria-invalid={nameError !== undefined}
                aria-describedby="mcp-add-name-hint"
                onChange={(event) => setName(event.target.value)}
              />
              <p id="mcp-add-name-hint" className={`text-sm ${nameError ? 'text-po-red' : 'text-po-dim'}`}>
                {nameError ??
                  (trimmedName
                    ? t('mcp.ui.toolNameHint', 'Tools appear as {name}_tool_name.', {
                        name: trimmedName.replace(/[^A-Za-z0-9]/g, '_'),
                      })
                    : t('mcp.ui.toolsAppearWithThisNameInFront', 'Tools appear with this name in front.'))}
              </p>
            </div>

            {activeKind === 'remote' ? (
              <>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-add-url">{t('mcp.ui.serverURL', 'Server URL')}</Label>
                  <Input
                    id="mcp-add-url"
                    type="url"
                    className="font-mono"
                    value={url}
                    // no-untranslated-jsx: ignore - Example MCP endpoint URL must keep its syntax.
                    placeholder="https://mcp.example.com/mcp"
                    aria-invalid={urlError !== undefined}
                    onChange={(event) => setUrl(event.target.value)}
                  />
                  {urlError ? <p className="text-sm text-po-red">{urlError}</p> : null}
                </div>
                <Collapsible className="flex flex-col gap-1.5" defaultOpen={headers !== ''}>
                  <CollapsibleTrigger asChild>
                    <Button type="button" variant="ghost" size="sm" className="group self-start gap-1.5">
                      <ChevronRightIcon className="size-3 transition-transform group-data-[state=open]:rotate-90" />
                      {t('mcp.ui.headersOptional', 'Headers (optional)')}
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="flex flex-col gap-1.5">
                    <Textarea
                      aria-label={t('mcp.ui.headers', 'Headers')}
                      className="font-mono"
                      rows={3}
                      value={headers}
                      // no-untranslated-jsx: ignore - HTTP authorization header example must retain its syntax.
                      placeholder="Authorization: Bearer ..."
                      onChange={(event) => setHeaders(event.target.value)}
                    />
                    <p className="text-sm text-po-dim">
                      {t('mcp.ui.oneHeaderPerLineAsNameValue', 'One header per line, as Name: value.')}
                    </p>
                    <VaultFields
                      serverName={trimmedName}
                      fields={Object.keys(parsePairs(headers, ':') ?? {})}
                      keepsInVault={keepsInVault}
                      onChange={(field, keep) => setVault((current) => ({ ...current, [field]: keep }))}
                    />
                  </CollapsibleContent>
                </Collapsible>
                <p className="text-sm text-po-dim">
                  {t(
                    'mcp.ui.authorizeAfterAddingHint',
                    'If the server uses sign-in, you can authorize it right after adding.',
                  )}
                </p>
              </>
            ) : (
              <>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-add-command">{t('mcp.ui.command', 'Command')}</Label>
                  <Input
                    id="mcp-add-command"
                    className="font-mono"
                    value={command}
                    // no-untranslated-jsx: ignore - Executable name must not be translated.
                    placeholder="npx"
                    onChange={(event) => {
                      setCommand(event.target.value);
                      setTrusted(false);
                    }}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mcp-add-args">{t('mcp.ui.arguments', 'Arguments')}</Label>
                  <Textarea
                    id="mcp-add-args"
                    className="font-mono"
                    rows={3}
                    value={args}
                    // no-untranslated-jsx: ignore - Runnable command arguments must retain their exact syntax.
                    placeholder={'-y\n@modelcontextprotocol/server-filesystem\n.'}
                    onChange={(event) => {
                      setArgs(event.target.value);
                      setTrusted(false);
                    }}
                  />
                  <p className="text-sm text-po-dim">
                    {t(
                      'mcp.ui.oneArgumentPerLineSoPathsWithSpacesStayWhole',
                      'One argument per line, so paths with spaces stay whole.',
                    )}
                  </p>
                </div>
                <Collapsible className="flex flex-col gap-1.5" defaultOpen={env !== ''}>
                  <CollapsibleTrigger asChild>
                    <Button type="button" variant="ghost" size="sm" className="group self-start gap-1.5">
                      <ChevronRightIcon className="size-3 transition-transform group-data-[state=open]:rotate-90" />
                      {t('mcp.ui.environmentVariablesOptional', 'Environment variables (optional)')}
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent className="flex flex-col gap-1.5">
                    <Textarea
                      aria-label={t('mcp.ui.environmentVariables', 'Environment variables')}
                      className="font-mono"
                      rows={3}
                      value={env}
                      // no-untranslated-jsx: ignore - Environment variable example must retain its syntax.
                      placeholder="API_KEY=..."
                      onChange={(event) => {
                        setEnv(event.target.value);
                        setTrusted(false);
                      }}
                    />
                    <p className="text-sm text-po-dim">
                      {t('mcp.ui.oneVariablePerLineAsKEYvalue', 'One variable per line, as KEY=value.')}
                    </p>
                    <VaultFields
                      serverName={trimmedName}
                      fields={Object.keys(parsePairs(env, '=') ?? {})}
                      keepsInVault={keepsInVault}
                      onChange={(field, keep) => setVault((current) => ({ ...current, [field]: keep }))}
                    />
                  </CollapsibleContent>
                </Collapsible>
                <div className="flex flex-col gap-2 rounded-md border border-po-edge-magenta bg-po-tint-magenta px-3 py-3">
                  <p className="text-base font-semibold text-po-hi">
                    {t('mcp.ui.thisRunsOnYourMachine', 'This runs on your machine')}
                  </p>
                  <p className="text-sm leading-relaxed text-po-dim">
                    {t(
                      'mcp.ui.localCommandTrustHint',
                      "Po starts this command with your user's permissions whenever a session uses it. Only add commands you trust.",
                    )}
                  </p>
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="mcp-add-trust"
                      checked={trusted}
                      onCheckedChange={(checked) => setTrusted(checked === true)}
                    />
                    <Label htmlFor="mcp-add-trust">{t('mcp.ui.iTrustThisCommand', 'I trust this command')}</Label>
                  </div>
                </div>
              </>
            )}

            {error ? (
              <p role="alert" className="text-sm text-po-red">
                {error}
              </p>
            ) : null}
            {request &&
            secretFieldsOf(activeKind === 'remote' ? parsePairs(headers, ':') : parsePairs(env, '=')).length > 0 ? (
              <McpCredentialTarget
                profiles={profiles}
                value={environmentId}
                onChange={setEnvironmentId}
                disabled={pending}
              />
            ) : null}
          </DialogBody>
          <DialogFooter className="border-t border-po-border-soft px-4 py-3 sm:px-5">
            <Button type="button" variant="ghost" size="md" onClick={() => onOpenChange(false)}>
              {t('mcp.ui.cancel', 'Cancel')}
            </Button>
            <Button type="submit" variant="primary" size="md" disabled={!ready || pending}>
              {pending ? t('mcp.ui.adding', 'Adding...') : t('mcp.ui.addServer', 'Add server')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * One "keep in vault" choice per header or variable. A kept value is stored in Po's vault and the
 * config gets a `${vault:...}` reference, so the file never holds the secret.
 */
function VaultFields({
  serverName,
  fields,
  keepsInVault,
  onChange,
}: {
  serverName: string;
  fields: readonly string[];
  keepsInVault: (field: string) => boolean;
  onChange: (field: string, keep: boolean) => void;
}) {
  const t = useT();
  if (fields.length === 0) return null;
  // The same slug the server writes: `<server>-<field>`, with characters outside the name set as `_`.
  const sample = (fields.find(keepsInVault) ?? fields[0] ?? '').replace(/[^A-Za-z0-9._-]/g, '_');
  const example = `\${vault:${serverName || 'server'}-${sample}}`;
  return (
    <div className="flex flex-col gap-1.5">
      <ul
        aria-label={t('mcp.ui.keepInVault', 'Keep in vault')}
        className="flex flex-col divide-y divide-po-border-soft rounded-md border border-po-border-soft"
      >
        {fields.map((field, index) => {
          const id = `mcp-add-vault-${index}`;
          return (
            <li key={field} className="flex min-w-0 items-center gap-2 px-3 py-1.5">
              <span className="min-w-0 flex-1 truncate font-mono text-sm text-po-text">{field}</span>
              <Checkbox
                id={id}
                checked={keepsInVault(field)}
                onCheckedChange={(checked) => onChange(field, checked === true)}
              />
              <Label htmlFor={id}>{t('mcp.ui.keepInVault', 'Keep in vault')}</Label>
            </li>
          );
        })}
      </ul>
      <p className="text-sm text-po-dim">
        {t(
          'mcp.ui.vaultReferenceHint',
          'Only a Vault reference, such as {reference}, is saved in the configuration. Each session uses its own environment.',
          { reference: example },
        )}
      </p>
    </div>
  );
}
