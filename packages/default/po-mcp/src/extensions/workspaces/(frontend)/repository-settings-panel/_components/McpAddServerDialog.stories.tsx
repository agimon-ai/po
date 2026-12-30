/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * The dialog portals over the whole page, so each story opens one dialog.
 */
import type { McpServerTargetOption } from '../../../../../types/webMcp';
import { McpAddServerDialog, type McpAddServerDialogProps } from './McpAddServerDialog';

const existingNames = ['linear', 'github', 'sentry'];

/** What a workspace catalog offers: its own .mcp.json, then each plugin whose .mcp.json it may write. */
const workspaceTargets: McpServerTargetOption[] = [
  { kind: 'repository' },
  { kind: 'plugin', pluginId: 'a'.repeat(64), pluginName: 'design' },
  { kind: 'plugin', pluginId: 'b'.repeat(64), pluginName: 'release-notes' },
];

function Target(props: Partial<McpAddServerDialogProps>) {
  return (
    <div className="min-h-[760px] bg-po-bg">
      <McpAddServerDialog
        open
        onOpenChange={() => undefined}
        scope="repository"
        existingNames={existingNames}
        onSubmit={() => undefined}
        {...props}
      />
    </div>
  );
}

const meta = {
  title: 'Mcp/McpAddServerDialog',
  component: McpAddServerDialog,
  tags: ['style-system', 'mockup'],
};

export default meta;

/** From repository settings: a remote server, written to the repository's .mcp.json. */
export const Playground = {
  render: () => <Target defaultValues={{ name: 'notion', url: 'https://mcp.notion.com/mcp' }} />,
};

/** A workspace with writable plugins: the dialog asks where to save, the workspace first. */
export const WorkspaceTargets = {
  render: () => (
    <Target targets={workspaceTargets} defaultValues={{ name: 'notion', url: 'https://mcp.notion.com/mcp' }} />
  ),
};

/** The same dialog saving into one plugin's .mcp.json; the description names that plugin. */
export const PluginTarget = {
  render: () => (
    <Target
      targets={workspaceTargets}
      defaultValues={{ name: 'figma', url: 'https://mcp.figma.com/mcp', target: `plugin:${'a'.repeat(64)}` }}
    />
  ),
};

/** A local command waits for the trust confirmation before it can be added. */
export const LocalUntrusted = {
  render: () => (
    <Target
      defaultValues={{
        kind: 'local',
        name: 'filesystem',
        command: 'npx',
        args: '-y\n@modelcontextprotocol/server-filesystem\n.',
      }}
    />
  ),
};

export const LocalTrusted = {
  render: () => (
    <Target
      defaultValues={{
        kind: 'local',
        name: 'filesystem',
        command: 'npx',
        args: '-y\n@modelcontextprotocol/server-filesystem\n.',
        trusted: true,
      }}
    />
  ),
};

/** From host settings: the same form, written to the personal config for every repository. */
export const Host = {
  render: () => <Target scope="host" defaultValues={{ name: 'personal', url: 'https://mcp.example.com/mcp' }} />,
};

/** A taken name and the server's own refusal, both shown in place. */
export const Invalid = {
  render: () => (
    <Target
      defaultValues={{ name: 'linear', url: 'https://mcp.linear.app/mcp' }}
      error="Couldn't save .mcp.json: the file changed since it was read. Reload and try again."
    />
  ),
};

/**
 * Headers typed in: `Authorization` is kept in the vault by default, a plain header is not. The
 * config gets `${vault:notion-Authorization}` and the value goes to the vault.
 */
export const RemoteVault = {
  render: () => (
    <Target
      defaultValues={{
        name: 'notion',
        url: 'https://mcp.notion.com/mcp',
        headers: 'Authorization: Bearer ntn_9f2c41aa\nNotion-Version: 2022-06-28',
      }}
    />
  ),
};

/** Environment variables: names with key, token or secret start kept; the person turned one off. */
export const LocalVault = {
  render: () => (
    <Target
      defaultValues={{
        kind: 'local',
        name: 'brave-search',
        command: 'npx',
        args: '-y\n@modelcontextprotocol/server-brave-search',
        env: 'BRAVE_API_KEY=BSA41c9e0d7\nTOKEN_BUDGET=4000\nLOG_LEVEL=info',
        vault: { TOKEN_BUDGET: false },
        trusted: true,
      }}
    />
  ),
};
