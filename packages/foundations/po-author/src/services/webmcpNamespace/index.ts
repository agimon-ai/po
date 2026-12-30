import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import { AUTHOR_DESCRIBE_TOOL_NAME, AUTHOR_USE_TOOL_NAME } from '../../constants/author';
import {
  parseDescribeAuthorToolsInput,
  parseOpenAuthoringFileInput,
  parseUseAuthorToolInput,
} from '../../schemas/authorTools';
import { parseResolveAnnotationsInput } from '../../schemas/captureLedger';
import { OPEN_AUTHORING_FILE_TOOL_NAME } from '../../types/author';
import type { AuthorCatalog } from '../authorCatalog/type';
import type { AuthorFeedbackLedger } from '../authorFeedbackLedger/type';

// ponytail: typed per-canvas members need a synchronous catalog reader and a shared schema converter in po-core.
const DECLARATIONS = `interface AuthorViewportCatalogSnapshot {
  catalogToken: string;
  tools: { name: string; label: string; description: string; inputSchema: Readonly<Record<string, unknown>> }[];
  canvases?: { alias: string; path: string; status: 'opening' | 'ready' | 'unavailable' }[];
  alias?: string;
  path?: string;
  status?: 'opening' | 'ready' | 'unavailable';
  nextStep?: string;
}
declare const webmcp: {
  /** Open or reuse a canvas for a relative repository file or a session artifact. The returned alias is canonical; its catalog may still be opening. */
  open(input: { path: string; alias?: string }): Promise<{ path: string; byteLength: number; alias?: string; status?: 'opening' | 'ready' | 'unavailable'; reused?: boolean }>;
  /** Ready canvases, or one canvas's tools and its catalog token. */
  describe(input?: { alias?: string }): Promise<AuthorViewportCatalogSnapshot>;
  /** Call one tool with an explicit current token. Await same-canvas calls sequentially. */
  call(input: { alias?: string; catalogToken: string; name: string; arguments: Record<string, unknown> }): Promise<unknown>;
`;

const LEDGER_TYPES = `interface AuthorPendingAnnotations {
  openCount: number;
  captures: { captureId: string; path: string; alias?: string; receivedAt: number; open: { regionId: string; ordinal: number; comment: string }[] }[];
}
`;
const LEDGER_MEMBERS = `  /** Annotations the person sent in Author captures that you have not resolved yet. */
  pendingAnnotations(): Promise<AuthorPendingAnnotations>;
  /** Record how you answered annotations of one capture. Every annotation needs a note; open ones are warned about when you settle. */
  resolveAnnotations(input: { captureId: string; resolutions: { regionId: string; status: 'addressed' | 'unclear' | 'impossible'; note: string; evidenceRef?: string }[] }): Promise<{ captureId: string; resolved: number; remaining: string[] }>;
`;

function copy<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

export function createWebmcpNamespace(
  catalog: AuthorCatalog,
  sessionId: string,
  assertAvailable: () => void,
  ledger?: AuthorFeedbackLedger,
): PoCodemodeNamespace {
  return {
    name: 'webmcp',
    access: {
      effect: 'write',
      members: {
        describe: { effect: 'read' },
        pendingAnnotations: { effect: 'read' },
        open: { effect: 'session' },
        resolveAnnotations: { effect: 'session' },
      },
    },
    guide: 'codemode-how-to-author',
    summary: 'Author canvases: open a file the person sees, then call its tools.',
    declarations: ledger === undefined ? DECLARATIONS + '};' : LEDGER_TYPES + DECLARATIONS + LEDGER_MEMBERS + '};',
    bind(run) {
      if (run.sessionId !== sessionId) throw new Error('Author WebMCP namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = () => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Author WebMCP run is disposed.');
        assertAvailable();
      };
      // Every call is reported to exec, which draws it with the matching Author tool card.
      const recorded = async <T>(
        member: string,
        tool: string,
        input: unknown,
        work: () => Promise<{ details: unknown; value: T }>,
      ): Promise<T> => {
        const started = Date.now();
        let args: Record<string, unknown> = {};
        try {
          if (typeof input === 'object' && input !== null && !Array.isArray(input))
            args = copy(input as Record<string, unknown>);
        } catch {
          // Arguments that are not JSON stay out of the record; the call still validates them.
          args = {};
        }
        const base = { name: `webmcp.${member}`, tool, args };
        let outcome: { details: unknown; value: T };
        try {
          outcome = await work();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          run.record?.({
            ...base,
            ok: false,
            ms: Date.now() - started,
            error: message,
            result: { content: [{ type: 'text', text: message }] },
          });
          throw error instanceof Error ? error : new Error(message, { cause: error });
        }
        run.record?.({
          ...base,
          ok: true,
          ms: Date.now() - started,
          result: {
            content: [{ type: 'text', text: JSON.stringify(outcome.details ?? null, null, 2) }],
            details: outcome.details,
          },
        });
        return outcome.value;
      };
      const members: Record<string, unknown> = Object.create(null);
      members.open = (input: unknown) =>
        recorded('open', OPEN_AUTHORING_FILE_TOOL_NAME, input, async () => {
          check();
          const { path, alias } = parseOpenAuthoringFileInput(copy(input));
          const result = copy(await catalog.open(path, run.signal, alias));
          check();
          return { details: result, value: result };
        });
      members.describe = (input?: unknown) =>
        recorded('describe', AUTHOR_DESCRIBE_TOOL_NAME, input, async () => {
          check();
          const { alias } = parseDescribeAuthorToolsInput(copy(input === undefined ? {} : input));
          const result = copy(await catalog.describe(run.signal, alias));
          check();
          return { details: result, value: result };
        });
      members.call = (input: unknown) =>
        recorded('call', AUTHOR_USE_TOOL_NAME, input, async () => {
          check();
          const parsed = parseUseAuthorToolInput(copy(input));
          const result = copy(await catalog.execute(parsed, run.signal));
          check();
          // The direct tool shows the whole execution; the script gets only the canvas tool's answer.
          return { details: result, value: result.result };
        });
      if (ledger !== undefined) {
        members.pendingAnnotations = async () => {
          check();
          return ledger.pending();
        };
        // The ledger records the person's feedback for the session, so only the session's own agent settles it.
        members.resolveAnnotations = async (input: unknown) => {
          check();
          if (run.caller === 'child') throw new Error('Only the main agent can resolve Author annotations.');
          return ledger.resolve(parseResolveAnnotationsInput(copy(input)));
        };
      }
      return members;
    },
  };
}
