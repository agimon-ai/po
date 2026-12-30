import type { PoCodemodeCall } from '@agimon-ai/po-core/codemode';
import type { PoApi, PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import { Hono } from 'hono';

import {
  CODEMODE_API_BASE_PATH,
  MAX_INSPECT_RESPONSE_BYTES,
  SCRIPT_ID_PARAM,
  SCRIPT_REV_PARAM,
} from '../../constants/backgroundScripts';
import { routes } from '../../types/apiRoutes';
import type {
  BackgroundScriptDetail,
  BackgroundScriptDetailFull,
  BackgroundScriptSummaryView,
  InspectApprovalView,
  InspectFailureView,
  InspectRecordedCall,
  InspectRejectionView,
} from '../../types/backgroundScripts';

const encoder = new TextEncoder();

const MAX_LABEL_BYTES = 256;
const MAX_LOG_PATH_BYTES = 1024;
const MAX_FAILURE_KIND_BYTES = 64;
const MAX_FAILURE_REASON_BYTES = 2048;
const MAX_APPROVALS = 20;
const MAX_REJECTIONS = 20;
const MAX_APPROVAL_ID_BYTES = 128;
const MAX_APPROVAL_NAME_BYTES = 128;
const MAX_APPROVAL_REASON_BYTES = 256;
const MAX_REJECTION_OP_BYTES = 128;
const MAX_REJECTION_CODE_BYTES = 64;
const MAX_CALL_NAME_BYTES = 128;
const MAX_CALL_ARGS_BYTES = 2048;
const MAX_CALL_RESULT_BYTES = 4096;
const MAX_CALL_ERROR_BYTES = 1024;
const MAX_CONSOLE_LINES = 200;
const MAX_CONSOLE_LINE_BYTES = 1024;
const MAX_CODE_BYTES = 32_768;
const MAX_OUTPUT_BYTES = 32_768;

export interface ScriptDetailSourceInput {
  readonly rev: number;
  readonly phase: 'live' | 'terminal';
  readonly script: BackgroundScriptSummaryView;
  readonly code: string;
  readonly consoleLines?: readonly string[];
  readonly outputText?: string;
  readonly calls: readonly PoCodemodeCall[];
  readonly totalCalls: number;
  readonly topLevelImageCount: number;
  readonly logPath?: string;
  readonly approvals?: readonly InspectApprovalView[];
  readonly rejections?: readonly InspectRejectionView[];
  readonly failure?: InspectFailureView;
}

export interface ScriptInspectReader {
  readScriptDetail(sessionId: string, scriptId: string, sinceRev?: number): BackgroundScriptDetail | undefined;
}

export function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

/**
 * Slices a string to at most `maxBytes` UTF-8 bytes on a Unicode code-point boundary
 * without splitting surrogate pairs.
 */
export function trimUtf8Safe(value: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: value.length > 0 };
  if (utf8Bytes(value) <= maxBytes) return { text: value, truncated: false };
  let low = 0;
  let high = value.length;
  while (low < high) {
    let mid = (low + high + 1) >> 1;
    // Never cut between a high surrogate (0xD800-0xDBFF) and its low surrogate (0xDC00-0xDFFF).
    if (mid < value.length) {
      const prev = value.charCodeAt(mid - 1);
      const curr = value.charCodeAt(mid);
      if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
        mid -= 1;
      }
    }
    if (mid <= low) break;
    if (utf8Bytes(value.slice(0, mid)) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let end = low;
  if (end > 0 && end < value.length) {
    const prev = value.charCodeAt(end - 1);
    const curr = value.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) end -= 1;
  }
  return { text: value.slice(0, end), truncated: true };
}

function stripImagesAndCollectText(content: unknown): { text: string; imageCount: number } {
  if (!Array.isArray(content)) return { text: '', imageCount: 0 };
  const parts: string[] = [];
  let imageCount = 0;
  for (const item of content) {
    if (typeof item !== 'object' || item === null) continue;
    const block = item as Record<string, unknown>;
    if (block.type === 'image') {
      imageCount += 1;
    } else if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return { text: parts.join('\n'), imageCount };
}

function stripImagesFromArgs(value: unknown, depth = 0): { value: unknown; imageCount: number } {
  if (depth > 4 || value === null || value === undefined || typeof value !== 'object') {
    return { value, imageCount: 0 };
  }
  if (Array.isArray(value)) {
    let imageCount = 0;
    const out: unknown[] = [];
    for (const item of value) {
      const stripped = stripImagesFromArgs(item, depth + 1);
      imageCount += stripped.imageCount;
      out.push(stripped.value);
    }
    return { value: out, imageCount };
  }
  const record = value as Record<string, unknown>;
  if (record.type === 'image' && typeof record.data === 'string') {
    return { value: '[image omitted]', imageCount: 1 };
  }
  let imageCount = 0;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const stripped = stripImagesFromArgs(entry, depth + 1);
    imageCount += stripped.imageCount;
    out[key] = stripped.value;
  }
  return { value: out, imageCount };
}

function boundArgs(value: unknown, maxBytes: number): { args?: unknown; imageCount: number; truncated: boolean } {
  if (value === undefined) return { imageCount: 0, truncated: false };
  const stripped = stripImagesFromArgs(value);
  try {
    const json = JSON.stringify(stripped.value);
    if (json === undefined) return { imageCount: stripped.imageCount, truncated: false };
    if (utf8Bytes(json) <= maxBytes) {
      return { args: JSON.parse(json) as unknown, imageCount: stripped.imageCount, truncated: false };
    }
    return { imageCount: stripped.imageCount, truncated: true };
  } catch {
    return { imageCount: stripped.imageCount, truncated: true };
  }
}

function boundSummary(summary: BackgroundScriptSummaryView): BackgroundScriptSummaryView {
  return {
    ...summary,
    label: trimUtf8Safe(summary.label, MAX_LABEL_BYTES).text,
    ...(summary.lastCall === undefined ? {} : { lastCall: trimUtf8Safe(summary.lastCall, MAX_CALL_NAME_BYTES).text }),
  };
}

/**
 * Projects a raw live or terminal script record into an allowlisted, image-stripped,
 * UTF-8 byte-bounded inspector payload guaranteed <= MAX_INSPECT_RESPONSE_BYTES (196,608 B).
 * Never mutates the caller's live job or completion result objects.
 */
export function projectScriptDetail(
  input: ScriptDetailSourceInput,
  maxBytes = MAX_INSPECT_RESPONSE_BYTES,
): BackgroundScriptDetailFull {
  const script = boundSummary(input.script);
  let totalImages = Math.max(0, input.topLevelImageCount);

  const boundedCode = trimUtf8Safe(input.code, MAX_CODE_BYTES);
  let code = boundedCode.text;
  let codeTruncated = boundedCode.truncated;

  let outputTruncated = false;
  let consoleTail: string[] | undefined;
  let outputText: string | undefined;
  if (input.phase === 'live') {
    const rawLines = input.consoleLines ?? [];
    if (rawLines.length > MAX_CONSOLE_LINES) outputTruncated = true;
    consoleTail = rawLines.slice(-MAX_CONSOLE_LINES).map((line) => {
      const trimmed = trimUtf8Safe(line, MAX_CONSOLE_LINE_BYTES);
      if (trimmed.truncated) outputTruncated = true;
      return trimmed.text;
    });
  } else if (input.outputText !== undefined) {
    const trimmed = trimUtf8Safe(input.outputText, MAX_OUTPUT_BYTES);
    outputText = trimmed.text;
    outputTruncated = trimmed.truncated;
  }

  let callsTruncated = input.totalCalls > input.calls.length;
  let omittedCallsCount = Math.max(0, input.totalCalls - input.calls.length);
  const calls: InspectRecordedCall[] = input.calls.map((call) => {
    const strippedResult = stripImagesAndCollectText(call.result?.content);
    const boundedArg = boundArgs(call.args, MAX_CALL_ARGS_BYTES);
    const callImages = strippedResult.imageCount + boundedArg.imageCount;
    totalImages += callImages;
    const trimmedResult =
      strippedResult.text === '' ? undefined : trimUtf8Safe(strippedResult.text, MAX_CALL_RESULT_BYTES);
    const trimmedError = call.error === undefined ? undefined : trimUtf8Safe(call.error, MAX_CALL_ERROR_BYTES);
    const resultTruncated =
      boundedArg.truncated || trimmedResult?.truncated === true || trimmedError?.truncated === true;
    if (resultTruncated) callsTruncated = true;
    return {
      name: trimUtf8Safe(call.name, MAX_CALL_NAME_BYTES).text,
      ...(call.tool === undefined ? {} : { tool: trimUtf8Safe(call.tool, MAX_CALL_NAME_BYTES).text }),
      ...(boundedArg.args === undefined ? {} : { args: boundedArg.args }),
      ok: call.ok,
      ms: call.ms,
      ...(trimmedError === undefined ? {} : { error: trimmedError.text }),
      ...(trimmedResult === undefined ? {} : { resultText: trimmedResult.text }),
      ...(resultTruncated ? { resultTruncated: true } : {}),
      ...(callImages > 0 ? { imageCount: callImages } : {}),
    };
  });

  const rawApprovals = input.approvals ?? [];
  let approvals: InspectApprovalView[] | undefined =
    rawApprovals.length > 0
      ? rawApprovals.slice(0, MAX_APPROVALS).map((entry) => ({
          approvalId: trimUtf8Safe(entry.approvalId, MAX_APPROVAL_ID_BYTES).text,
          name: trimUtf8Safe(entry.name, MAX_APPROVAL_NAME_BYTES).text,
          ...(entry.repeat ? { repeat: true } : {}),
          ...(entry.reason === undefined ? {} : { reason: trimUtf8Safe(entry.reason, MAX_APPROVAL_REASON_BYTES).text }),
        }))
      : undefined;
  let omittedApprovalsCount = rawApprovals.length > MAX_APPROVALS ? rawApprovals.length - MAX_APPROVALS : 0;

  const rawRejections = input.rejections ?? [];
  let rejections: InspectRejectionView[] | undefined =
    rawRejections.length > 0
      ? rawRejections.slice(0, MAX_REJECTIONS).map((entry) => ({
          operation: trimUtf8Safe(entry.operation, MAX_REJECTION_OP_BYTES).text,
          ...(entry.code === undefined ? {} : { code: trimUtf8Safe(entry.code, MAX_REJECTION_CODE_BYTES).text }),
          ran: entry.ran,
        }))
      : undefined;
  let omittedRejectionsCount = rawRejections.length > MAX_REJECTIONS ? rawRejections.length - MAX_REJECTIONS : 0;

  let failure: InspectFailureView | undefined = input.failure
    ? {
        kind: trimUtf8Safe(input.failure.kind, MAX_FAILURE_KIND_BYTES).text,
        reason: trimUtf8Safe(input.failure.reason, MAX_FAILURE_REASON_BYTES).text,
      }
    : undefined;

  let logPath = input.logPath === undefined ? undefined : trimUtf8Safe(input.logPath, MAX_LOG_PATH_BYTES).text;

  const build = (): BackgroundScriptDetailFull => ({
    unchanged: false,
    rev: input.rev,
    phase: input.phase,
    script,
    code,
    codeTruncated,
    ...(consoleTail === undefined ? {} : { consoleTail }),
    ...(outputText === undefined ? {} : { outputText }),
    outputTruncated,
    calls,
    totalCalls: input.totalCalls,
    omittedCallsCount,
    callsTruncated,
    imageCount: totalImages,
    ...(logPath === undefined ? {} : { logPath }),
    ...(approvals && approvals.length > 0 ? { approvals } : {}),
    ...(omittedApprovalsCount > 0 ? { omittedApprovalsCount } : {}),
    ...(rejections && rejections.length > 0 ? { rejections } : {}),
    ...(omittedRejectionsCount > 0 ? { omittedRejectionsCount } : {}),
    ...(failure === undefined ? {} : { failure }),
  });

  const fits = (candidate: BackgroundScriptDetailFull): boolean => utf8Bytes(JSON.stringify(candidate)) <= maxBytes;

  let detail = build();
  if (fits(detail)) return detail;

  // Pass 1: drop args and shrink call resultText / error across calls.
  for (const call of calls) {
    if (call.args !== undefined) {
      delete call.args;
      call.resultTruncated = true;
      callsTruncated = true;
    }
    if (call.resultText !== undefined && utf8Bytes(call.resultText) > 256) {
      call.resultText = trimUtf8Safe(call.resultText, 256).text;
      call.resultTruncated = true;
      callsTruncated = true;
    }
    if (call.error !== undefined && utf8Bytes(call.error) > 256) {
      call.error = trimUtf8Safe(call.error, 256).text;
      call.resultTruncated = true;
      callsTruncated = true;
    }
  }
  detail = build();
  if (fits(detail)) return detail;

  // Pass 2: drop oldest calls until budget holds or calls are empty.
  while (calls.length > 0 && !fits(detail)) {
    calls.shift();
    omittedCallsCount += 1;
    callsTruncated = true;
    detail = build();
  }
  if (fits(detail)) return detail;

  // Pass 3: binary-search trim code.
  if (code.length > 0) {
    const overhead = utf8Bytes(JSON.stringify({ ...detail, code: '', codeTruncated: true }));
    const room = Math.max(0, maxBytes - overhead);
    const trimmed = trimUtf8Safe(code, room);
    code = trimmed.text;
    codeTruncated = true;
    detail = build();
    if (fits(detail)) return detail;
  }

  // Pass 4: drop oldest consoleTail lines or binary-search trim outputText.
  if (consoleTail !== undefined) {
    while (consoleTail.length > 0 && !fits(detail)) {
      consoleTail.shift();
      outputTruncated = true;
      detail = build();
    }
    if (fits(detail)) return detail;
  }
  if (outputText !== undefined && outputText.length > 0) {
    const overhead = utf8Bytes(JSON.stringify({ ...detail, outputText: '', outputTruncated: true }));
    const room = Math.max(0, maxBytes - overhead);
    const trimmed = trimUtf8Safe(outputText, room);
    outputText = trimmed.text;
    outputTruncated = true;
    detail = build();
    if (fits(detail)) return detail;
  }

  // Pass 5: drop approvals/rejections/logPath and trim failure.reason.
  if (approvals && approvals.length > 0) {
    omittedApprovalsCount += approvals.length;
    approvals = undefined;
    detail = build();
    if (fits(detail)) return detail;
  }
  if (rejections && rejections.length > 0) {
    omittedRejectionsCount += rejections.length;
    rejections = undefined;
    detail = build();
    if (fits(detail)) return detail;
  }
  if (logPath !== undefined) {
    logPath = undefined;
    detail = build();
    if (fits(detail)) return detail;
  }
  if (failure !== undefined) {
    failure = { kind: failure.kind, reason: trimUtf8Safe(failure.reason, 128).text };
    detail = build();
    if (fits(detail)) return detail;
  }

  // Emergency minimal fallback (<= 2 KiB, always well below 196,608 B).
  const minimalScript: BackgroundScriptSummaryView = {
    id: trimUtf8Safe(script.id, 64).text,
    label: trimUtf8Safe(script.label, 64).text,
    startedAt: script.startedAt,
    status: script.status,
    ...(script.stopping ? { stopping: true } : {}),
    ...(script.endedAt === undefined ? {} : { endedAt: script.endedAt }),
    ...(script.expiresAt === undefined ? {} : { expiresAt: script.expiresAt }),
    ...(script.outcome === undefined ? {} : { outcome: script.outcome }),
    callsCount: script.callsCount,
    inspectable: script.inspectable,
  };
  return {
    unchanged: false,
    rev: input.rev,
    phase: input.phase,
    script: minimalScript,
    code: '',
    codeTruncated: input.code.length > 0,
    ...(input.phase === 'live' ? { consoleTail: [] } : { outputText: '' }),
    outputTruncated: true,
    calls: [],
    totalCalls: input.totalCalls,
    omittedCallsCount: input.totalCalls,
    callsTruncated: input.totalCalls > 0,
    imageCount: totalImages,
    ...(rawApprovals.length > 0 ? { omittedApprovalsCount: rawApprovals.length } : {}),
    ...(rawRejections.length > 0 ? { omittedRejectionsCount: rawRejections.length } : {}),
  };
}

export function createScriptInspectHono(reader: ScriptInspectReader, sessionId: string): Hono {
  const app = new Hono();

  app.use('*', async (context, next) => {
    await next();
    context.header('Cache-Control', 'no-store');
  });

  app.get(routes.scriptDetail.path, (context) => {
    const scriptId = context.req.param(SCRIPT_ID_PARAM)?.trim();
    if (!scriptId) {
      return context.json({ error: 'Expected a script id.', code: 'bad_request' }, 400);
    }
    const rawRev = context.req.query(SCRIPT_REV_PARAM);
    let sinceRev: number | undefined;
    if (rawRev !== undefined && rawRev !== '') {
      if (!/^\d+$/u.test(rawRev)) {
        return context.json({ error: 'Expected a non-negative integer rev.', code: 'bad_rev' }, 400);
      }
      const parsed = Number(rawRev);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return context.json({ error: 'Expected a non-negative safe integer rev.', code: 'bad_rev' }, 400);
      }
      sinceRev = parsed;
    }

    const detail = reader.readScriptDetail(sessionId, scriptId, sinceRev);
    if (detail === undefined) {
      return context.json({ error: 'Script details are no longer available.', code: 'not_found' }, 404);
    }
    return context.json(detail, 200);
  });

  return app;
}

export function createScriptInspectApi(reader: ScriptInspectReader): PoApi {
  return {
    basePath: CODEMODE_API_BASE_PATH,
    start(context: PoApiContext): PoApiHandler {
      const app = createScriptInspectHono(reader, context.sessionId ?? '');
      return {
        fetch: (request) => app.fetch(request),
        close: () => undefined,
      };
    },
  };
}
