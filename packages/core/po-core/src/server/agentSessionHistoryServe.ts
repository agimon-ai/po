import { poForbidden, PoProtocolError, type PoServeSelf } from '@agimon-ai/po-contract';
import type { PoProtocolServer } from '@agimon-ai/po-transport';

import { PoSessionHistoryContract } from '../exports/sessionProtocol';
import { serveSessionReceipts } from './agentSessionReceiptServe';
import type { AgentSessionRuntime, AgentSessionRuntimeOptions } from './agentSessionRuntimeSupport';
import {
  MIRROR_GONE,
  MIRROR_UNREACHABLE,
  type AgentSessionBinding,
  type contextOf as toContext,
} from './agentSessionServe';
import { serveSessionSwitch } from './agentSessionSwitchServe';

/** Turn-aligned item history, behind the same transcript-read and Desktop-claim gates as grouped pages. */
export function serveSessionHistory<P extends Record<string, unknown>>(
  server: PoProtocolServer<P>,
  resolve: (sessionId: string, principal: P) => AgentSessionBinding | undefined,
  openSidecarCore: (
    self: PoServeSelf,
    sessionId: string,
    role: string,
    binding: AgentSessionBinding,
    options: AgentSessionRuntimeOptions,
  ) => { readonly value: { runtime: AgentSessionRuntime } },
  contextOf: typeof toContext,
) {
  server.serve(PoSessionHistoryContract, ({ sessionId }, principal, self) => {
    const binding = resolve(sessionId, principal);
    if (binding === undefined) throw poForbidden(`No session ${sessionId}`);
    const canReadTranscript = binding.methods === undefined || binding.methods.has('readTranscriptPage');
    const forward = binding.forward;
    if (forward !== undefined) {
      self.subscribe(() => () => binding.onRelease?.());
      const gate = () => {
        if (!canReadTranscript) throw poForbidden('This connection may not make that call.');
        if (!binding.permitted()) throw poForbidden(MIRROR_GONE);
        if (!forward.connected() || forward.session.status !== 'live')
          throw new PoProtocolError({ code: 'unavailable', message: MIRROR_UNREACHABLE });
      };
      const missing = () =>
        new PoProtocolError({ code: 'not_found', message: `${PoSessionHistoryContract.name} is not served.` });
      return {
        readTranscriptItems: (args, ctx) => {
          gate();
          if (!forward.readTranscriptItems) throw missing();
          return forward.readTranscriptItems(args, { signal: ctx.signal });
        },
        readActivityRun: (args, ctx) => {
          gate();
          if (!forward.readActivityRun) throw missing();
          return forward.readActivityRun(args, { signal: ctx.signal });
        },
      };
    }
    const runtimeOptions = binding.options;
    if (runtimeOptions === undefined) throw poForbidden(`No session ${sessionId}`);
    const opened = openSidecarCore(self, sessionId, 'history', binding, runtimeOptions);
    self.subscribe(() => () => binding.onRelease?.());
    const gate = () => {
      if (!canReadTranscript) throw poForbidden('This connection may not make that call.');
      if (!binding.permitted()) throw poForbidden('This session belongs to Desktop.');
    };
    return {
      readTranscriptItems: (args, ctx) => {
        gate();
        return opened.value.runtime.readTranscriptItems(args, contextOf(ctx));
      },
      readActivityRun: (args, ctx) => {
        gate();
        return opened.value.runtime.readActivityRun(args, contextOf(ctx));
      },
    };
  });
}

/** The optional session sidecars share one generation and the same resolver. */
export function serveSessionSidecars<P extends Record<string, unknown>>(
  ...args: Parameters<typeof serveSessionHistory<P>>
) {
  serveSessionHistory(...args);
  serveSessionSwitch(...args);
  serveSessionReceipts(...args);
}
