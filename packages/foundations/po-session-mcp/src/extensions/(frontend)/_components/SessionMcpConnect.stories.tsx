import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  KebabIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  Switch,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { resetUiState, uiStateFor } from '../_lib/uiState';
import { SessionMcpConnectOverlay } from './SessionMcpConnect';
import { mockStoryRequests, StoryFrame } from './Story.fixture';

// Target for Session MCP inside a session: the session menu's Connect MCP opens this dialog for that session only.
const MCP_URL =
  'https://po-host.example.test/api/workspaces/bf85e3d7-adaf-458f-839d-97d9629a9cda/sessions/1d8090bd-9796-4fff-977c-5a555f501ffc/mcp';
const MCP_APP_URL = `${MCP_URL}-app`;

type Client = { name: string; method: string; prefix?: string };
const CHATGPT: Client = { name: 'ChatGPT', method: 'Signed URL', prefix: 'session_mcp' };

function Header() {
  return (
    <div className="flex items-center gap-3 border-b border-po-border-soft px-4 py-3">
      <span className="text-base font-semibold text-po-hi">session-mcp</span>
      <span className="rounded-md bg-po-tint-green px-2 py-1 text-sm text-po-green">Conversation</span>
    </div>
  );
}

function CopyRow({ label, value }: { label: string; value: string }) {
  return (
    <SettingsRow>
      <SettingsRowText>
        <SettingsRowTitle>{label}</SettingsRowTitle>
        <code className="break-all font-mono text-sm text-po-text">{value}</code>
      </SettingsRowText>
      <Button type="button" variant="outline" size="sm" aria-label={`Copy ${label}`}>
        Copy
      </Button>
    </SettingsRow>
  );
}

function Endpoints() {
  return (
    <SettingsCard className="shrink-0">
      <CopyRow label="MCP" value={MCP_URL} />
      <CopyRow label="MCP with widgets" value={MCP_APP_URL} />
      <details>
        <summary className="cursor-pointer px-5 py-3 text-sm text-po-dim hover:text-po-hi">OAuth endpoints</summary>
      </details>
    </SettingsCard>
  );
}

function Connect({ separateByConversation }: { separateByConversation: boolean }) {
  const [separate, setSeparate] = useState(separateByConversation);
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-lg font-semibold text-po-hi">Connect a client</h3>
      <SettingsCard>
        <SettingsRow>
          <SettingsRowText>
            <SettingsRowTitle>Sign-in method</SettingsRowTitle>
            <SettingsRowDescription>A signed URL is simplest for ChatGPT.</SettingsRowDescription>
          </SettingsRowText>
          <Select value="url_token">
            <SelectTrigger aria-label="Sign-in method" className="w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="url_token">Signed URL (JWT)</SelectItem>
              <SelectItem value="api_key">API key (Bearer)</SelectItem>
              <SelectItem value="oauth">OAuth (callback required)</SelectItem>
            </SelectContent>
          </Select>
        </SettingsRow>
        <SettingsRow>
          <SettingsRowText>
            <SettingsRowTitle>Tool prefix</SettingsRowTitle>
            <SettingsRowDescription>
              Tools appear as <code className="font-mono">prefix_bash</code>.
            </SettingsRowDescription>
          </SettingsRowText>
          <Input aria-label="Tool prefix" placeholder="The session name" className="w-56 font-mono text-sm" />
        </SettingsRow>
        <SettingsRow>
          <SettingsRowText>
            <SettingsRowTitle>
              <label htmlFor="session-mcp-conversation-story">Separate session per conversation</label>
            </SettingsRowTitle>
            <SettingsRowDescription id="session-mcp-routing-story-description">
              {separate
                ? 'Requires a valid conversation ID from the client and runs each conversation in its own Po session. Calls without a valid conversation ID are rejected.'
                : 'All tool calls run in this Po session, even when the client sends a conversation ID.'}
            </SettingsRowDescription>
          </SettingsRowText>
          <Switch
            id="session-mcp-conversation-story"
            aria-describedby="session-mcp-routing-story-description"
            checked={separate}
            onCheckedChange={setSeparate}
          />
        </SettingsRow>
      </SettingsCard>
      <Button variant="primary" className="self-end">
        Create signed URL
      </Button>
    </section>
  );
}

function Clients({ clients }: { clients: readonly Client[] }) {
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-lg font-semibold text-po-hi">Clients</h3>
      <SettingsCard>
        {clients.length === 0 ? (
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle>No clients yet</SettingsRowTitle>
              <SettingsRowDescription>Clients you connect to this session are listed here.</SettingsRowDescription>
            </SettingsRowText>
          </SettingsRow>
        ) : (
          clients.map((client) => (
            <SettingsRow key={client.name}>
              <SettingsRowText>
                <SettingsRowTitle className="flex flex-wrap items-center gap-2">
                  {client.name}
                  <Badge tone="neutral">{client.method}</Badge>
                  {client.prefix ? (
                    <Badge tone="neutral" className="font-mono">
                      {client.prefix}_*
                    </Badge>
                  ) : null}
                </SettingsRowTitle>
              </SettingsRowText>
              <Button variant="ghost" size="icon" aria-label={`Actions for ${client.name}`}>
                <KebabIcon aria-hidden className="size-4" />
              </Button>
            </SettingsRow>
          ))
        )}
      </SettingsCard>
    </section>
  );
}

function ConnectDialog({
  clients,
  unavailable = false,
  separateByConversation = false,
}: {
  clients: readonly Client[];
  unavailable?: boolean;
  separateByConversation?: boolean;
}) {
  return (
    <Dialog open>
      <DialogContent width="lg">
        <DialogHeader dismissible closeLabel="Close Connect MCP">
          <div className="flex min-w-0 flex-col gap-1">
            <DialogTitle>Connect an MCP client</DialogTitle>
            <DialogDescription>Let ChatGPT or another MCP client work inside session-mcp.</DialogDescription>
          </div>
        </DialogHeader>
        <DialogBody className="gap-6">
          {unavailable ? (
            <SettingsNote>
              Turn on remote control with a public HTTPS address first. Clients connect through it.
            </SettingsNote>
          ) : (
            <>
              <Endpoints />
              <Connect separateByConversation={separateByConversation} />
            </>
          )}
          <Clients clients={clients} />
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

function Screen(props: Parameters<typeof ConnectDialog>[0]) {
  return (
    <StoryFrame className="min-h-screen w-screen bg-po-bg">
      <Header />
      <ConnectDialog {...props} />
    </StoryFrame>
  );
}

export const meta = {
  title: 'Web/SessionMcpConnect',
  component: ConnectDialog,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Playground = { render: () => <Screen clients={[CHATGPT]} /> };
export const SeparateByConversation = { render: () => <Screen clients={[CHATGPT]} separateByConversation /> };
export const NoClients = { render: () => <Screen clients={[]} /> };
export const RemoteControlOff = { render: () => <Screen clients={[]} unavailable /> };

const LIVE_SESSION = 'story-session';
const LIVE_WORKSPACE = 'story-workspace';
const LIVE_ROUTE = `/api/workspaces/${LIVE_WORKSPACE}/sessions/${LIVE_SESSION}/mcp`;

/** The production component with deterministic hub answers, for comparison with Playground. */
export const Implementation = {
  render: () => {
    resetUiState();
    mockStoryRequests({
      [`GET ${LIVE_ROUTE}/config`]: {
        mcpUrl: MCP_URL,
        mcpAppUrl: MCP_APP_URL,
        audience: MCP_URL,
        authorizationEndpoint: 'https://po-host.example.test/oauth/authorize',
        tokenEndpoint: 'https://po-host.example.test/oauth/token',
        tools: [],
        skills: [],
      },
      [`GET ${LIVE_ROUTE}/clients`]: {
        clients: [
          {
            clientId: 'chatgpt',
            name: 'ChatGPT',
            redirectUri: '',
            tokenEndpointAuthMethod: 'url_token',
            toolPrefix: 'session_mcp',
            createdAt: 0,
            scope: 'session',
            routing: 'conversation',
            tools: [],
            skills: [],
            audience: MCP_URL,
          },
        ],
      },
    });
    uiStateFor('session-mcp/connect', { sessionId: LIVE_SESSION, workspaceId: LIVE_WORKSPACE });
    return (
      <StoryFrame className="min-h-screen w-screen bg-po-bg">
        <Header />
        <SessionMcpConnectOverlay />
      </StoryFrame>
    );
  },
};
