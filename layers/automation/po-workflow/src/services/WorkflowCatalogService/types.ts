/**
 * WorkflowCatalogService - Types
 *
 * What a surface needs to show a repository's workflows and to ask for the
 * values one of them must be launched with.
 *
 * CODING STANDARDS:
 * - Named exports only
 * - Optional fields are absent rather than undefined-valued, so a JSON payload
 *   carries only what the workflow actually declared
 */

import type { PoWorkflowIdentityRequirements } from '@agimon-ai/po-core/workflow';

/** One workflow file, as a picker lists it. */
export interface WorkflowCatalogEntry {
  /** Absolute path, which is also the stable identity of the row. */
  path: string;
  /** Path relative to the directory the catalog was read from. */
  relativePath: string;
  name: string;
  description: string;
  tags: string[];
}

/** One `workflow_dispatch` input, as a launch form renders it. */
export interface WorkflowInputSummary {
  name: string;
  description?: string;
  required?: boolean;
  default?: string;
  /** Declared type, which a form uses to pick its control. */
  type?: string;
  options?: string[];
}

export interface WorkflowJobSummary {
  name: string;
  runsOn?: string;
  steps: string[];
  /** All roles this job requires on one explicitly assigned profile. */
  identity?: { roles: string[] };
}

/** One declared run-directory entry, as the workflow names it. */
export interface WorkflowArtifactSummary {
  path: string;
  kind: 'file' | 'directory';
  description: string;
  producedBy: string[];
}

/**
 * The parsed detail a catalog shows beside its list.
 *
 * `runners` is absent when the workflow names no runner map at all, which is
 * not the same as naming an empty one: the first means every runner is fine,
 * the second means none is.
 */
export interface WorkflowSummaryDetail {
  triggers: string[];
  inputs: WorkflowInputSummary[];
  jobs: WorkflowJobSummary[];
  /** Reusable invocation definitions, separate from scheduled jobs. */
  childJobs?: WorkflowJobSummary[];
  /** Workflow-defined repair triage, separate from scheduled jobs. */
  repair?: WorkflowJobSummary;
  /** Shared effective-graph role union and same-profile groups; absent on role-less workflows. */
  identity?: Pick<PoWorkflowIdentityRequirements, 'roles' | 'groups'>;
  artifacts: WorkflowArtifactSummary[];
  runners?: string[];
  /** Commands every templated step offers, for `--command`; absent when no step is templated. */
  commands?: string[];
  /** Declared choices, for `--choice`; `default` is used when a launch names none. */
  choices?: string[];
  /** Set when the file could not be parsed, so one bad file cannot empty a board. */
  error?: string;
}
