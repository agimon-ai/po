import type { PoHubSessionCreateRequest, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { definePoPluginMethod, type PoPluginRegistry } from '@agimon-ai/po-core/pluginProtocol';
import { Type, type Static } from 'typebox';

/**
 * The host methods a contained server offers its host, over the token-gated protocol socket: the host creates,
 * closes and hands over the container's sessions with them. The host's HTTP routes cover the rest (revive, restart, resume).
 */
export const CONTAINED_SESSIONS_SERVICE = 'po-contained-sessions';

const Text = Type.String({ minLength: 1 });
const Texts = Type.Array(Type.String());
/** The host-recorded starter; only the host reaches these methods, so the container may trust it. */
const Starter = Type.Object({ issuer: Text, subject: Text, org: Type.Optional(Text) }, { additionalProperties: false });
const Address = { service: CONTAINED_SESSIONS_SERVICE, scope: 'host', direction: 'client-to-server' } as const;

const WorkflowStep = Type.Object(
  { runId: Text, workflow: Text, job: Type.String(), step: Type.String(), parentJob: Type.Optional(Text) },
  { additionalProperties: false },
);

/** A session request as the host sends it. A workflow context or a reservation never crosses the boundary. */
const CreateSessionInput = Type.Object(
  {
    cwd: Text,
    name: Type.String(),
    /** Reopens this saved session of the container instead of creating one. */
    sessionId: Type.Optional(Text),
    parentSessionId: Type.Optional(Text),
    sessionProvenance: Type.Optional(Text),
    workflowStep: Type.Optional(WorkflowStep),
    requireCodeMode: Type.Optional(Type.Boolean()),
    interaction: Type.Optional(Type.Union([Type.Literal('interactive'), Type.Literal('unattended')])),
    startedBy: Type.Optional(Starter),
    selection: Type.Optional(
      Type.Object(
        {
          preset: Type.Optional(Type.String()),
          modes: Type.Optional(Texts),
          profile: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          domains: Type.Optional(Texts),
        },
        { additionalProperties: false },
      ),
    ),
    model: Type.Optional(Type.String()),
    thinking: Type.Optional(Type.String()),
    appendSystemPrompt: Type.Optional(Type.String()),
    tools: Type.Optional(Texts),
  },
  { additionalProperties: false },
);
export type ContainedCreateSessionInput = Static<typeof CreateSessionInput>;

export const containedCreateSessionMethod = definePoPluginMethod({
  ...Address,
  method: 'createSession',
  input: CreateSessionInput,
  output: Type.Object({ sessionId: Text, cwd: Text, workspaceId: Type.Optional(Text) }),
});

export const containedCloseSessionMethod = definePoPluginMethod({
  ...Address,
  method: 'closeSession',
  input: Type.Object({ sessionId: Text, keepDormant: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
  output: Type.Null(),
});

/** The open-session record of a host session whose files the host moved into the container. */
const AdoptedRecord = Type.Object(
  {
    sessionId: Text,
    workspaceId: Text,
    cwd: Text,
    repoRoot: Type.Optional(Text),
    groupingRoot: Type.Optional(Text),
    name: Type.String(),
    createdAt: Text,
    parentSessionId: Type.Optional(Text),
    sessionProvenance: Type.Optional(Text),
    workflowStep: Type.Optional(WorkflowStep),
    requireCodeMode: Type.Optional(Type.Boolean()),
    interaction: Type.Optional(Type.Union([Type.Literal('interactive'), Type.Literal('unattended')])),
    startedBy: Type.Optional(Starter),
    groups: Type.Optional(Texts),
    bot: Type.Optional(
      Type.Object(
        {
          wakePeriodMs: Type.Optional(Type.Integer({ minimum: 0 })),
          wakeMinPeriodMs: Type.Optional(Type.Integer({ minimum: 0 })),
          wakeMaxPeriodMs: Type.Optional(Type.Integer({ minimum: 0 })),
        },
        { additionalProperties: false },
      ),
    ),
    botRevision: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type ContainedAdoptedRecord = Static<typeof AdoptedRecord>;

export const containedAdoptSessionMethod = definePoPluginMethod({
  ...Address,
  method: 'adoptSession',
  input: Type.Object({ sessionId: Text, record: AdoptedRecord }, { additionalProperties: false }),
  output: Type.Null(),
});

/** The host request a contained server receives, rebuilt from what crossed the socket. */
export function containedSessionRequest(input: ContainedCreateSessionInput): PoHubSessionCreateRequest {
  const { sessionId: _sessionId, ...request } = input;
  return request;
}

/** What crosses the socket for a host request: everything but in-process capabilities and the abort signal. */
export function containedCreateInput(
  request: PoHubSessionCreateRequest,
  sessionId: string | undefined,
): ContainedCreateSessionInput {
  return {
    cwd: request.cwd,
    name: request.name,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(request.parentSessionId === undefined ? {} : { parentSessionId: request.parentSessionId }),
    ...(request.sessionProvenance === undefined ? {} : { sessionProvenance: request.sessionProvenance }),
    ...(request.workflowStep === undefined ? {} : { workflowStep: request.workflowStep }),
    ...(request.requireCodeMode ? { requireCodeMode: true } : {}),
    ...(request.interaction === undefined ? {} : { interaction: request.interaction }),
    ...(request.startedBy === undefined ? {} : { startedBy: { ...request.startedBy } }),
    ...(request.selection === undefined
      ? {}
      : {
          selection: {
            ...(request.selection.preset === undefined ? {} : { preset: request.selection.preset }),
            ...(request.selection.modes === undefined ? {} : { modes: [...request.selection.modes] }),
            ...(request.selection.profile === undefined ? {} : { profile: request.selection.profile }),
            ...(request.selection.domains === undefined ? {} : { domains: [...request.selection.domains] }),
          },
        }),
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.thinking === undefined ? {} : { thinking: request.thinking }),
    ...(request.appendSystemPrompt === undefined ? {} : { appendSystemPrompt: request.appendSystemPrompt }),
    ...(request.tools === undefined ? {} : { tools: [...request.tools] }),
  };
}

/** Mounts the contained session methods on a contained server's hub. Returns the unmount. */
export function registerContainedSessionMethods(
  registry: PoPluginRegistry,
  sessions: {
    open(request: PoHubSessionCreateRequest, sessionId?: string): Promise<PoHubSessionScope>;
    close(sessionId: string, keepDormant: boolean): Promise<void>;
    /** Lists a handed-over session as dormant. Rejects a record of another workspace or another id. */
    adopt?(record: ContainedAdoptedRecord): Promise<void>;
  },
): () => void {
  const unmountCreate = registry.register({ scope: 'host' }, containedCreateSessionMethod, async (input, caller) => {
    const opened = await sessions.open(
      { ...containedSessionRequest(input), ...(caller.signal === undefined ? {} : { signal: caller.signal }) },
      input.sessionId,
    );
    return {
      sessionId: opened.sessionId,
      cwd: opened.cwd,
      ...(opened.workspaceId === undefined ? {} : { workspaceId: opened.workspaceId }),
    };
  });
  const unmountClose = registry.register({ scope: 'host' }, containedCloseSessionMethod, async (input) => {
    await sessions.close(input.sessionId, input.keepDormant === true);
    return null;
  });
  const unmountAdopt =
    sessions.adopt === undefined
      ? () => undefined
      : registry.register({ scope: 'host' }, containedAdoptSessionMethod, async (input) => {
          if (input.record.sessionId !== input.sessionId) throw new Error('The adopted record names another session.');
          await sessions.adopt?.(input.record);
          return null;
        });
  return () => {
    unmountCreate();
    unmountClose();
    unmountAdopt();
  };
}
