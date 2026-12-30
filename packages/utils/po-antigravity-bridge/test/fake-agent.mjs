// Scripted ACP agent standing in for `agy acp` in tests. It speaks ACP over
// stdio and calls the bridge's MCP server over real HTTP, as Antigravity does.
// The last text block of each prompt picks the script:
//   call <tool> <json>  permission for call_mcp_tool on pi/<tool>, then MCP tools/call, then echo the result
//   call2 <tool>        two calls in a row, echoing both results
//   native              ask permission for a built-in write_file, report the outcome
//   hang                wait for session/cancel
//   stuck               never answer, even after session/cancel
//   think               a thought chunk, then a message
//   subagent            launch a native invoke_subagent, then end the turn (FAKE_SUBAGENT_LOOP=1: every prompt does)
//   anything else       reply "heard: <every text block joined>"
// FAKE_AGENT_LOG, when set, receives one JSON line per request the agent handles.
// FAKE_SIGNED_OUT=1 rejects session/new with ACP auth_required, as agy does with no stored sign-in.
// FAKE_NO_MODEL_OPTION=1 omits the model config option from session/new responses.
// FAKE_EMPTY_AFTER_TOOL counts empty replies starting with the reply to a tool result.
import { appendFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';

import * as acp from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const record = (method, params) => {
  if (process.env.FAKE_AGENT_LOG)
    appendFileSync(process.env.FAKE_AGENT_LOG, `${JSON.stringify({ method, params, pid: process.pid })}\n`);
};

const sessions = new Map();
let nextSession = 0;
const models = [
  { value: 'model-a', name: 'Model A' },
  { value: 'model-b', name: 'Model B' },
];
const configOptions = (state) => [
  ...(process.env.FAKE_NO_MODEL_OPTION === '1'
    ? []
    : [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: state.model, options: models }]),
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: state.thought,
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
  },
];

async function callTool(state, sessionId, tool, args) {
  record('tools/call', { sessionId, tool });
  const transport = new StreamableHTTPClientTransport(new URL(state.mcp.url), {
    requestInit: { headers: Object.fromEntries(state.mcp.headers.map((h) => [h.name, h.value])) },
  });
  const client = new Client({ name: 'fake-agent', version: '0.0.0' });
  await client.connect(transport);
  try {
    const result = await client.callTool({
      name: tool,
      arguments: args,
      _meta: { 'antigravity.google/conversation_id': sessionId },
    });
    return result.content.map((block) => block.text ?? '').join('');
  } finally {
    await client.close();
  }
}

const app = acp
  .agent({ name: 'fake-agy' })
  .onRequest('initialize', ({ params }) => {
    record('initialize', { ...params, pid: process.pid });
    return {
      protocolVersion: 1,
      agentCapabilities: {
        promptCapabilities: { image: true },
        sessionCapabilities: { close: {} },
        _meta: { antigravity: { systemPrompt: { append: process.env.FAKE_NO_APPEND !== '1' } } },
      },
      authMethods: [{ id: 'oauth-personal', name: 'Google' }],
    };
  })
  .onRequest('authenticate', ({ params }) => {
    record('authenticate', params);
    if (params.methodId !== 'oauth-personal') throw new acp.RequestError(-32000, 'not signed in');
    return {};
  })
  .onRequest('session/new', ({ params }) => {
    record('session/new', params);
    if (process.env.FAKE_SIGNED_OUT === '1') throw acp.RequestError.authRequired();
    const sessionId = `fake-${++nextSession}`;
    const state = { mcp: params.mcpServers[0], model: 'model-a', thought: 'high', cancel: undefined, emptyReplies: 0 };
    sessions.set(sessionId, state);
    return { sessionId, configOptions: configOptions(state) };
  })
  .onRequest('session/close', ({ params }) => {
    record('session/close', params);
    sessions.delete(params.sessionId);
    return {};
  })
  .onRequest('session/set_config_option', ({ params }) => {
    record('session/set_config_option', params);
    const state = sessions.get(params.sessionId);
    if (!state) throw acp.RequestError.sessionNotFound(params.sessionId);
    if (params.configId === 'model') {
      if (!models.some((m) => m.value === params.value))
        throw new acp.RequestError(-32602, `unknown model ${params.value}`);
      state.model = params.value;
    } else state.thought = params.value;
    return { configOptions: configOptions(state) };
  })
  .onNotification('session/cancel', ({ params }) => {
    record('session/cancel', params);
    sessions.get(params.sessionId)?.cancel?.();
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    record('session/prompt', params);
    const { sessionId } = params;
    const state = sessions.get(sessionId);
    if (!state) throw acp.RequestError.sessionNotFound(sessionId);
    const say = (text, kind = 'agent_message_chunk') =>
      client.notify('session/update', { sessionId, update: { sessionUpdate: kind, content: { type: 'text', text } } });
    const cancelled = new Promise((resolve) => (state.cancel = resolve));
    const usageUpdate = (used) =>
      process.env.FAKE_USAGE_UPDATE &&
      client.notify('session/update', { sessionId, update: { sessionUpdate: 'usage_update', used, size: 1_000_000 } });
    const texts = params.prompt.filter((b) => b.type === 'text').map((b) => b.text);
    const last = texts.at(-1) ?? '';
    if (last === 'fixture overflow') throw new acp.RequestError(-32603, 'context_length_exceeded');
    if (last === 'fixture quota') throw new acp.RequestError(-32603, 'quota exceeded');
    if (last === 'fixture full') await usageUpdate(1_000_000);
    if (last === 'fixture billing')
      return {
        stopReason: 'end_turn',
        usage: {
          inputTokens: 2166,
          outputTokens: 6,
          cachedReadTokens: 9204,
          cachedWriteTokens: 0,
          thoughtTokens: 4,
          totalTokens: 11376,
        },
      };

    const permit = async (name, kind, rawInput) => {
      const toolCallId = `call-${Math.random().toString(36).slice(2)}`;
      await client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId, name, title: `Run ${name}`, kind, status: 'pending' },
      });
      const answer = await client.request('session/request_permission', {
        sessionId,
        toolCall: {
          toolCallId,
          name,
          title: `Run ${name}`,
          kind,
          status: 'pending',
          ...(rawInput ? { rawInput } : {}),
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      return answer.outcome.outcome === 'selected' ? answer.outcome.optionId : 'cancelled';
    };

    if (last === 'crash') process.exit(42);
    if (last === 'stuck') {
      await say('stuck');
      return new Promise(() => {});
    }
    if (last === 'hang') {
      await say('waiting');
      await cancelled;
      return { stopReason: 'cancelled' };
    }
    if (last === 'subagent' || (process.env.FAKE_SUBAGENT_LOOP === '1' && texts.length === 1)) {
      await client.notify('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'sub-1',
          name: 'invoke_subagent',
          title: 'Subagent',
          status: 'completed',
        },
      });
      await say('launched. ');
      return { stopReason: 'end_turn' };
    }
    if (last === 'think') {
      await say('pondering', 'agent_thought_chunk');
      await say('answer');
      return { stopReason: 'end_turn' };
    }
    if (last === 'native' || process.env.FAKE_NATIVE_LOOP === '1') {
      await say(`denied:${await permit('write_file', 'edit')}`);
      return { stopReason: 'end_turn' };
    }
    const match = /^(call2?|parallel) (\S+) ?(.*)$/.exec(last);
    if (match) {
      const [, mode, tool, json] = match;
      // agy 1.5.26 asks for every MCP tool as call_mcp_tool, naming the server and tool in rawInput.
      const outcome = await permit('call_mcp_tool', 'execute', { ServerName: 'pi', ToolName: tool, Arguments: {} });
      if (outcome !== 'allow') {
        await say(`refused:${outcome}`);
        return { stopReason: 'end_turn' };
      }
      await usageUpdate(1200);
      const call = callTool(state, sessionId, tool, json ? JSON.parse(json) : {});
      const parallel = mode === 'parallel' ? callTool(state, sessionId, tool, { n: 2 }) : undefined;
      if (process.env.FAKE_USAGE_UPDATE === 'detached') {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await usageUpdate(1400);
        record('fixture/detached-usage', { sessionId });
      }
      const first = await Promise.race([call, cancelled.then(() => undefined)]);
      if (first === undefined) return { stopReason: 'cancelled' };
      let text = `result:${first}`;
      if (parallel) text += ` result2:${await parallel}`;
      if (mode === 'call2') text += ` result2:${await callTool(state, sessionId, tool, { n: 2 })}`;
      if (process.env.FAKE_EXPIRE_AFTER_TOOL === '1') sessions.delete(sessionId);
      const emptyReplies = Number(process.env.FAKE_EMPTY_AFTER_TOOL);
      if (emptyReplies > 0) state.emptyReplies = emptyReplies - 1;
      else await say(text);
      await usageUpdate(process.env.FAKE_USAGE_UPDATE === '1' ? 1500 : 0);
      if (process.env.FAKE_RESPONSE_USAGE === 'omit') return { stopReason: 'end_turn' };
      const inputTokens = process.env.FAKE_RESPONSE_USAGE === 'multi' ? 300_000 : 10;
      return {
        stopReason: 'end_turn',
        usage: {
          inputTokens,
          outputTokens: 5,
          cachedReadTokens: 2,
          cachedWriteTokens: 0,
          totalTokens: process.env.FAKE_RESPONSE_USAGE === 'zero' ? 0 : inputTokens + 7,
        },
      };
    }
    if (state.emptyReplies > 0) {
      state.emptyReplies--;
      return { stopReason: 'end_turn' };
    }
    await say(`heard: ${texts.join(' | ')}`);
    return { stopReason: 'end_turn' };
  });

app.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
