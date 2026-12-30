export const LIST_WORKFLOWS_TOOL_NAME = 'list_workflows';
export const LAUNCH_WORKFLOW_TOOL_NAME = 'launch_workflow';
export const WORKFLOW_RUN_TOOL_NAME = 'workflow_run';
export const WORKFLOW_TOOLS_TOOL_NAME = 'workflow_tools';
export const WORKFLOW_REQUIREMENTS_TOOL_NAME = 'workflow_requirements';
export const DELETE_WORKFLOW_DEFINITION_TOOL_NAME = 'workflow_delete_definition';
export const NAMED_WORKFLOW_TOOL_NAMES: readonly string[] = [
  LIST_WORKFLOWS_TOOL_NAME,
  LAUNCH_WORKFLOW_TOOL_NAME,
  WORKFLOW_RUN_TOOL_NAME,
  WORKFLOW_TOOLS_TOOL_NAME,
  WORKFLOW_REQUIREMENTS_TOOL_NAME,
  DELETE_WORKFLOW_DEFINITION_TOOL_NAME,
];
/** Under the host home directory; its resolved path is the Node authority every run and record is scoped by. */
export const DEFAULT_WORKFLOW_HOME = '.workflow-mcp';
/**
 * One launch's own id, carried in the run's environment.
 *
 * A launch answers once its run registers; matching on this id, rather than on
 * the workflow and the time, keeps two launches of one workflow apart.
 */
export const WORKFLOW_LAUNCH_ID_ENV = 'PO_WORKFLOW_LAUNCH_ID';

/**
 * Provenance of the child session a launch creates to own and run one workflow.
 * Not 'workflow', which marks a step's session and keeps it out of the rail.
 */
export const WORKFLOW_SESSION_PROVENANCE = 'workflow-session';

/** The cause a parked run records when a Stop, or removing its workflow session, ends its wait. */
export const STOPPED_WHILE_WAITING = "Stopped while waiting for the person's approval.";

/**
 * Run env key naming the session that launched a run into its own workflow
 * session. PO_SESSION_ID names the owner; this names the launcher, which lists
 * the run, is told when it ends, and releases the workflow session after success.
 */
export const WORKFLOW_LAUNCHER_SESSION_ENV = 'PO_WORKFLOW_LAUNCHER_SESSION_ID';

/** Message a workflow session sends its launcher to be released once its run succeeded. */
export const WORKFLOW_SESSION_RELEASE_TYPE = 'po-workflow.session-release';

/** Recoveries a run's owner may start without the person; the next one needs their approval. */
export const MAX_UNATTENDED_RECOVERIES = 3;
