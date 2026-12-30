import type { WorkflowValidateInput } from '../../schemas/workflowTools';
import type { WorkflowParserService } from '../WorkflowParserService';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

export type WorkflowDiagnosticLevel = 'error' | 'warning';

/** One thing wrong with a workflow, found before anything runs it. */
export interface WorkflowDiagnostic {
  level: WorkflowDiagnosticLevel;
  /** Stable name for the kind of problem, such as `unknown-run-config-key`. */
  code: string;
  message: string;
  /** Where in the workflow, such as `jobs.develop › Develop`; absent for the whole workflow. */
  location?: string;
}

export interface WorkflowDeferredBinding {
  location: string;
  reference: string;
  reason: string;
}

export interface WorkflowDoctorReport {
  path: string;
  diagnostics: WorkflowDiagnostic[];
  deferred?: WorkflowDeferredBinding[];
  /** Declared checkout isolation, reported for launchers. The engine never acts on it. */
  isolation?: 'checkout';
  /** Trimmed nonblank declared workflow name, reported for launchers. */
  name?: string;
}

export interface WorkflowDoctorOptions {
  runtime: WorkflowRuntimeContext;
  /**
   * The runConfig keys the host running the workflow reads itself, such as
   * Po's `preset`. With them, any other key a step's command does not
   * read is an error; without them, only templated steps are checked, as warnings.
   */
  runConfigKeys?: readonly string[];
  /** Keys the host renamed, by their replacement, so an old key names its new one instead of reading as a typo. */
  renamedRunConfigKeys?: Readonly<Record<string, string>>;
  parser?: WorkflowParserService;
  selection?: Pick<WorkflowValidateInput, 'job' | 'runner' | 'command'>;
  bindings?: WorkflowValidateInput;
  signal?: AbortSignal;
}
