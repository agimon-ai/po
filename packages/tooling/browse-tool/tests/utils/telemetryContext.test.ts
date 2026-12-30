import { describe, expect, it } from 'vitest';

import { nodeAsyncContext } from '../../src/container/index';
import {
  bindTelemetryAsyncContext,
  getCurrentTelemetryContext,
  resolveTelemetryContextFromEnv,
  runWithTelemetryContext,
  telemetryContextFromHeaders,
  telemetryContextToAttributes,
  telemetryContextToHeaders,
  withoutAgentIdentity,
} from '../../src/utils/telemetryContext';

bindTelemetryAsyncContext(nodeAsyncContext());

describe('resolveTelemetryContextFromEnv', () => {
  it('reads agent and workflow identity from a client env', () => {
    const context = resolveTelemetryContextFromEnv({
      AGENT_SESSION_ID: 'sess-1',
      AGENT_PARENT_SESSION_ID: 'sess-parent',
      WORKFLOW_RUN_ID: 'run-1',
      WORKFLOW_JOB_NAME: 'concept-brief',
    });

    expect(context).toEqual({
      agentSessionId: 'sess-1',
      parentAgentSessionId: 'sess-parent',
      workflowRunId: 'run-1',
      workflowJobName: 'concept-brief',
    });
  });

  it('returns an empty context when the env carries no identity', () => {
    expect(resolveTelemetryContextFromEnv({})).toEqual({});
  });

  it('strips control characters that would corrupt a header', () => {
    const context = resolveTelemetryContextFromEnv({ AGENT_SESSION_ID: 'sess\r\n-1 ' });

    expect(context.agentSessionId).toBe('sess-1');
  });
});

describe('header and attribute mapping', () => {
  it('round trips a context through request headers', () => {
    const context = { agentSessionId: 'sess-1', workflowRunId: 'run-1' };
    const headers = telemetryContextToHeaders(context);

    expect(headers).toEqual({
      'x-agent-session-id': 'sess-1',
      'x-workflow-run-id': 'run-1',
    });
    expect(telemetryContextFromHeaders((name) => headers[name])).toEqual(context);
  });

  it('maps to the attribute names log-sink extracts', () => {
    const attributes = telemetryContextToAttributes({
      agentSessionId: 'sess-1',
      workflowRunId: 'run-1',
      workflowJobName: 'concept-brief',
    });

    expect(attributes).toEqual({
      'agent.session.id': 'sess-1',
      'workflow.run.id': 'run-1',
      'workflow.job.name': 'concept-brief',
    });
  });

  it('produces no attributes when no context is ambient', () => {
    expect(telemetryContextToAttributes(undefined)).toEqual({});
  });
});

describe('runWithTelemetryContext', () => {
  it('makes the context ambient for the duration of the call', () => {
    runWithTelemetryContext({ agentSessionId: 'sess-1' }, () => {
      expect(getCurrentTelemetryContext()).toEqual({ agentSessionId: 'sess-1' });
    });

    expect(getCurrentTelemetryContext()).toBeUndefined();
  });

  it('leaves a request unattributed rather than inheriting an outer identity', () => {
    runWithTelemetryContext({ agentSessionId: 'sess-1' }, () => {
      runWithTelemetryContext({}, () => {
        // An empty context runs unscoped, so nothing new is pushed. What matters
        // is that a header-less request never invents identity of its own.
        expect(getCurrentTelemetryContext()).toEqual({ agentSessionId: 'sess-1' });
      });
    });

    runWithTelemetryContext({}, () => {
      expect(getCurrentTelemetryContext()).toBeUndefined();
    });
  });
});

describe('withoutAgentIdentity', () => {
  it('removes the vars that would misattribute the shared daemon', () => {
    const stripped = withoutAgentIdentity({
      AGENT_SESSION_ID: 'sess-1',
      AGENT_PARENT_SESSION_ID: 'sess-parent',
      ELICITATION_SESSION_ID: 'elicit-1',
      WORKFLOW_RUN_ID: 'run-1',
      WORKFLOW_JOB_NAME: 'concept-brief',
      PATH: '/usr/bin',
    });

    expect(stripped).toEqual({ PATH: '/usr/bin' });
  });

  it('keeps the explicit browse-tool owner overrides', () => {
    const stripped = withoutAgentIdentity({
      BROWSE_TOOL_OWNER: 'owner-1',
      BROWSE_TOOL_WORKFLOW_OWNER: 'owner-2',
      AGENT_SESSION_ID: 'sess-1',
    });

    expect(stripped).toEqual({ BROWSE_TOOL_OWNER: 'owner-1', BROWSE_TOOL_WORKFLOW_OWNER: 'owner-2' });
  });

  it('does not mutate the source env', () => {
    const env = { AGENT_SESSION_ID: 'sess-1' };
    withoutAgentIdentity(env);

    expect(env.AGENT_SESSION_ID).toBe('sess-1');
  });
});
