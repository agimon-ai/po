import type { Static, TSchema } from 'typebox';

import type { PoHeadlessExecutionContext } from '../../schemas/headlessSession';

export interface ToolContractOversized<TParameters extends TSchema> {
  /** Arguments that make the tool produce more model-facing text than its budget. */
  readonly args: Static<TParameters>;
  /** Characters a direct call may hand the model, marker included. */
  readonly modelBudgetChars: number;
  /** Characters a code-mode call may return. Defaults to 2 MiB. */
  readonly safetyCapChars?: number;
  /** Text only the untrimmed output contains, such as the fixture's last line. */
  readonly fullMarker?: string;
}

/** Fixtures for one direct tool. Pass exactly one of `oversized` and `boundedOutput`. */
export interface ToolContractFixtures<TParameters extends TSchema> {
  /** A direct-call context: `invocation` absent. */
  readonly context: PoHeadlessExecutionContext;
  readonly oversized?: ToolContractOversized<TParameters>;
  /** Why the tool's output is small by construction, so no oversized fixture exists. */
  readonly boundedOutput?: string;
  /** Valid arguments, required with `boundedOutput`. */
  readonly args?: Static<TParameters>;
  /** Why an already-aborted signal cannot stop this tool, such as an approval-only tool the host gates first. */
  readonly abortExempt?: string;
}

export interface ToolContractReport {
  readonly tool: string;
  readonly oversized: boolean;
  readonly directChars: number;
  readonly codemodeChars: number;
}
