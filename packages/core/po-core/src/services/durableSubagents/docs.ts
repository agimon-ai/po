import { defineDoc, type JsonObject } from '@agimon-ai/po-agent';

/** One child run in its parent's Harness, kept so it can be re-attached after a restart. */
export type StoredSubagent = {
  conversationId: number;
  anchorTaskId: number;
  /** Request ID of the task input given to the child. */
  inputRequestId: string;
  /** The launcher's request without its live parts; dropped once the run is reported. */
  request: JsonObject | null;
  /** Set once the run's completion reached its launcher. */
  reported: boolean;
  /** Kept from the request once it is reported, so a finished run still has a status. */
  agent?: string;
  task?: string;
  purpose?: 'background-review';
  /** How the run ended, when its launcher reported it. */
  state?: 'completed' | 'failed' | 'stopped';
};

/** This session's child runs by run ID, and the child conversations of reported runs dropped past the cap. */
export const SubagentsDoc = defineDoc({
  kind: 'po.subagents.identity',
  checkpointWhen: () => false,
  version: 1,
  scope: 'session',
  initial: () => ({ runs: {} as Record<string, StoredSubagent>, retired: [] as number[] }),
});
