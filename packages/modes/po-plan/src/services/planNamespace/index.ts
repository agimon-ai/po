import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';

const DECLARATIONS = `/** Plan mode only. */
declare const plan: {
  /** Main agent only. Save the plan. Omit markdown to save the visible Markdown you wrote in chat before this exec call. Saving does not approve implementation. */
  writePlan(markdown?: string): Promise<SavedPlan>;
  /** Main agent only. Record one structured decision for the saved plan, bound to its current revision. Pass supersedesId to replace an earlier decision. complete_plan pins every decision into the approval. */
  recordDecision(input: DecisionInput): Promise<Decision>;
  /** Every decision for the saved plan, including person corrections, plus the ones still in force. */
  decisions(): Promise<Decisions>;
};
interface DecisionInput {
  topic: string;
  decision: string;
  rationale: string;
  alternatives?: string[];
  supersedesId?: string;
}
interface Decision extends DecisionInput {
  id: string;
  author: 'agent' | 'person';
  /** SHA-256 of the plan when recorded. */
  revision: string;
  recordedAt: string;
}
interface Decisions {
  decisions: Decision[];
  /** Not superseded by a later decision. */
  active: Decision[];
  /** SHA-256 of the plan now. */
  revision: string;
}
interface SavedPlan {
  path: string;
  written: true;
  /** Criteria found under the plan's ## Definition of Done; complete_plan hands them to Goal. */
  definitionOfDone: number;
  /** Present when the Definition of Done is missing, empty, or truncated. */
  warnings?: string[];
}`;

/** The direct tools each member runs through, so the tool and the namespace share one implementation. */
export const PLAN_NAMESPACE_TOOLS = {
  writePlan: 'write_plan',
  recordDecision: 'record_plan_decision',
  decisions: 'plan_decisions',
} as const;

export interface PlanNamespaceOptions {
  readonly sessionId: string;
  /** Whether Plan mode is still selected. */
  active(): boolean;
  /** Runs one direct plan tool by name with the exec call's id, so write_plan can find the plan shown before it. */
  execute(
    tool: string,
    toolCallId: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<PoHeadlessToolResult>;
}

function resultText(result: PoHeadlessToolResult): string {
  return result.content
    .flatMap((block) => (block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
    .join('\n');
}

/** Plan's code-mode surface. Registered only while Plan mode is selected. */
export function createPlanNamespace(options: PlanNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'plan',
    summary:
      'Plan mode only. Save the plan you presented (writePlan), record structured decisions on it (recordDecision, decisions). Ask for approval with the complete_plan tool.',
    declarations: DECLARATIONS,
    portable: true,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('The plan namespace belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const assertAvailable = () => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('This exec run has ended. Nothing ran.');
        if (!options.active()) throw new Error('Plan mode is inactive. Nothing ran.');
      };
      const call = async (member: keyof typeof PLAN_NAMESPACE_TOOLS, args: Record<string, unknown>) => {
        const tool = PLAN_NAMESPACE_TOOLS[member];
        const started = performance.now();
        const record = (ok: boolean, result: PoHeadlessToolResult, error?: string) =>
          run.record?.({
            name: `plan.${member}`,
            tool,
            args,
            ok,
            ms: performance.now() - started,
            ...(error === undefined ? {} : { error }),
            result: { content: result.content, details: result.details },
          });
        let result: PoHeadlessToolResult;
        try {
          assertAvailable();
          result = await options.execute(tool, run.toolCallId ?? '', args, run.signal);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          record(false, { content: [{ type: 'text', text: message }], details: message }, message);
          throw error;
        }
        const text = resultText(result);
        record(!result.isError, result, result.isError ? text : undefined);
        if (result.isError) throw new Error(text || `${tool} failed.`);
        return { result, text };
      };
      const mainOnly = (action: string) => {
        if (run.caller !== 'main') throw new Error(`Only the main agent may ${action}; nobody answers a subagent.`);
      };
      return Object.assign(Object.create(null) as Record<string, unknown>, {
        writePlan: async (markdown?: unknown) => {
          mainOnly('save the plan');
          if (markdown !== undefined && typeof markdown !== 'string')
            throw new Error('Pass the plan Markdown as a string, or omit it.');
          const { result } = await call('writePlan', markdown === undefined ? {} : { markdown });
          const details = result.details as
            | { path?: unknown; definitionOfDone?: unknown; warnings?: unknown }
            | undefined;
          const warnings = Array.isArray(details?.warnings)
            ? details.warnings.filter((warning): warning is string => typeof warning === 'string')
            : [];
          return {
            path: typeof details?.path === 'string' ? details.path : '',
            written: true as const,
            definitionOfDone: typeof details?.definitionOfDone === 'number' ? details.definitionOfDone : 0,
            ...(warnings.length ? { warnings } : {}),
          };
        },
        recordDecision: async (input: unknown) => {
          mainOnly('record plan decisions');
          if (typeof input !== 'object' || input === null || Array.isArray(input))
            throw new Error('Pass the decision as an object with topic, decision, and rationale.');
          const { result } = await call('recordDecision', { ...(input as Record<string, unknown>) });
          return result.details;
        },
        decisions: async () => {
          const { result } = await call('decisions', {});
          return result.details;
        },
      });
    },
  };
}
