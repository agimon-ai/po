/** How a subagent's output reached the parent session. */
export type SubagentDeliveryKind = 'background' | 'task' | 'inline' | 'intercom';

/** Input of `buildSubagentEntryMetadata`. Absent fields are omitted; every value is sanitized and clipped. */
export interface SubagentEntryMetadataInput {
  /** Writing package, such as `po-team` or `po-task`. */
  readonly source: string;
  readonly deliveryKind: SubagentDeliveryKind;
  /** The one canonical `subagent:result` copy of a run or leg. */
  readonly primaryResult: boolean;
  /** Tag of a non-primary copy: `subagent:journal` (default) or `subagent:wake`. */
  readonly secondary?: 'journal' | 'wake';
  readonly agent?: string;
  readonly status?: string;
  readonly runId?: string;
  /** Runs a batch journal stands in for; each becomes a `run:<id>` tag while tags remain. */
  readonly runIds?: readonly string[];
  readonly leg?: string | number;
  readonly taskId?: string | number;
  readonly requestId?: string;
  readonly subject?: string;
  /** `send`, `ask` or `reply` for intercom messages. */
  readonly intercomKind?: string;
  /** Sender of an intercom message. */
  readonly from?: string;
  /** Modes selected when the work was launched. */
  readonly modes?: readonly string[];
  /** Plan flavor when the work was launched in Plan mode. */
  readonly planFlavor?: string;
}
