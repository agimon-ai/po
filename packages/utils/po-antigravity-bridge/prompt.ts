// Pi messages to ACP prompt content. A fresh Antigravity session receives Pi's
// history as labelled text; a live session receives only what it has not seen.

import type { ContentBlock } from '@agentclientprotocol/sdk';
import type { Context } from '@earendil-works/pi-ai';

import { MCP_SERVER_NAME } from './mcp-server.js';

type Message = Context['messages'][number];
type Block = {
  type: string;
  text?: string;
  thinking?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
};

export const BRIDGE_INSTRUCTIONS = [
  `You are running inside Pi. Pi's tools are on the \`${MCP_SERVER_NAME}\` MCP server (named mcp_${MCP_SERVER_NAME}_*).`,
  'Use them for every file change, command and action.',
  'Your built-in tools for writing files and running commands are refused by the host, and a refused call ends your turn.',
  `Never use your built-in invoke_subagent: its subagents cannot reach Pi, and Pi stops the task when your turn ends. To delegate, use a subagent tool on the \`${MCP_SERVER_NAME}\` server when one is offered.`,
  'Use Antigravity’s built-in read_file only to view video. Never use native tools to read text or edit files.',
  'Use Pi for text reads and edits. For hashline edits, use the file hash and line anchors from the latest Pi read of that file.',
  'Call only tools listed by the current MCP server. A missing tool is unavailable, not a permission denial. Report calls and results only when you observed them.',
].join(' ');

export const CONTINUE_PROMPT = 'Continue the task using the tool results above.';
/** Sent when Antigravity ends its turn after launching a subagent whose report will not reach Pi. */
export const SUBAGENT_PROMPT =
  'Your built-in subagent cannot use Pi tools and its report will not reach Pi. Do the remaining work now with the mcp_pi_* tools, delegating through an mcp_pi_* subagent tool if one is offered, then answer.';
/** Sent when Antigravity ends its turn after the host refused one of its built-in tools. */
export const REFUSED_PROMPT =
  'The host refused that built-in tool. Do the remaining work now with the mcp_pi_* tools, then answer.';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

const textEncoder = new TextEncoder();

function sha256HexSync(input: string): string {
  const bytes = textEncoder.encode(input);
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, bitLenHi, false);
  view.setUint32(paddedLength - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, '0')).join('');
}

/** Stable identity of a message as Antigravity saw it, ignoring timestamps and usage. */
export function fingerprint(message: Message): string {
  const m = message as { role: string; content?: unknown; toolCallId?: string };
  return sha256HexSync(JSON.stringify([m.role, m.content, m.toolCallId]));
}

function blocks(content: unknown): Block[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? (content as Block[]) : [];
}

function textOf(content: unknown): string {
  return blocks(content)
    .map((block) => (block.type === 'text' ? (block.text ?? '') : block.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n');
}

/** One message as transcript text. */
export function messageText(message: Message): string {
  const m = message as { role: string; content?: unknown; toolName?: string; isError?: boolean };
  if (m.role === 'assistant') {
    return blocks(m.content)
      .map((block) => {
        if (block.type === 'text') return `[assistant]: ${block.text ?? ''}`;
        if (block.type === 'toolCall')
          return `[assistant called tool ${String(block.name)}]: ${JSON.stringify(block.arguments ?? {})}`;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (m.role === 'toolResult') {
    return `[tool result from ${m.toolName ?? 'tool'}${m.isError ? ', error' : ''}]: ${textOf(m.content)}`;
  }
  return `[${m.role}]: ${textOf(m.content)}`;
}

function isUserInput(message: Message): boolean {
  const role = (message as { role: string }).role;
  return role === 'user' || role === 'developer';
}

/** Trailing user messages become native blocks, with images; the rest is labelled text. */
export function promptBlocks(
  messages: Message[],
  options: { history: boolean; instructions?: string },
): ContentBlock[] {
  let split = messages.length;
  while (split > 0 && isUserInput(messages[split - 1]!)) split--;
  const earlier = messages.slice(0, split);
  const current = messages.slice(split);

  const out: ContentBlock[] = [];
  if (options.instructions)
    out.push({ type: 'text', text: `<system_instructions>\n${options.instructions}\n</system_instructions>` });
  if (earlier.length > 0) {
    const transcript = earlier.map(messageText).filter(Boolean).join('\n\n');
    out.push({
      type: 'text',
      text: options.history ? `<conversation_history>\n${transcript}\n</conversation_history>` : transcript,
    });
  }
  for (const message of current) {
    for (const block of blocks((message as { content?: unknown }).content)) {
      if (block.type === 'text' && block.text) out.push({ type: 'text', text: block.text });
      else if (block.type === 'image' && block.data && block.mimeType)
        out.push({ type: 'image', data: block.data, mimeType: block.mimeType });
    }
  }
  if (current.length === 0 && earlier.length > 0) out.push({ type: 'text', text: CONTINUE_PROMPT });
  return out;
}

const EXEC_INSTRUCTIONS = `The \`${MCP_SERVER_NAME}\` exec tool runs a script body inside a sandboxed VM, not a Node module. Load modules only with dynamic \`await import('node:fs/promises')\` (node:fs, node:path and npm packages also work). Static import statements, require, process, fetch, setTimeout, eval and Function do not exist there. Call only the namespaces and methods listed in the exec tool description and the system prompt.`;
const FILE_INSTRUCTIONS =
  'For text files, use pi/exec (code mode) to call files.read and files.edit when available. These are methods inside exec, not standalone MCP tools.';
export function systemPromptText(systemPrompt: unknown, summary = false, hasExec = false): string {
  const parts = Array.isArray(systemPrompt) ? systemPrompt : systemPrompt ? [systemPrompt] : [];
  const instructions = summary
    ? 'Respond only with text. No tools are available.'
    : hasExec
      ? `${BRIDGE_INSTRUCTIONS} ${FILE_INSTRUCTIONS} ${EXEC_INSTRUCTIONS}`
      : BRIDGE_INSTRUCTIONS;
  return [instructions, ...parts.map(String)].filter(Boolean).join('\n\n');
}
