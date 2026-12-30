import type { WakeRecovery, RecoveryOwner } from '@agimon-ai/po-wake';
import { sql } from 'drizzle-orm';

import { recover } from '../blockerRecovery';
import type { RecoveryOptions } from '../blockerRecovery/type';
import { resume, resumptionAttemptCap } from '../blockerResumption';
import { queries } from '../blockerStore/queries';

export function createWakeProvider(options: RecoveryOptions): WakeRecovery {
  return {
    onChanged: options.onChanged,
    async deadlines() {
      const rows = await queries(options.database).rows<RecoveryOwner & { at: number }>(
        sql`SELECT workspace_id AS "workspaceId",session_id AS "sessionId",MIN(deadline) AS "at" FROM ( SELECT workspace_id,origin_session_id AS session_id,CASE WHEN next_escalation_at IS NULL OR next_retry_at<next_escalation_at THEN next_retry_at ELSE next_escalation_at END AS deadline FROM ${queries(options.database).tables.items} WHERE state='open' AND purged_at IS NULL UNION ALL SELECT workspace_id,session_id,COALESCE(next_retry_at,0) FROM ${queries(options.database).tables.resumptions} WHERE state='pending' AND retry_count<${resumptionAttemptCap} ) AS deadlines WHERE deadline IS NOT NULL GROUP BY workspace_id,session_id`,
      );
      return rows.filter((owner) => options.enabled(owner));
    },
    async due(owner, admit) {
      if (!options.enabled(owner)) return;
      if (await resume(options, owner, admit)) return;
      if (options.enabled(owner)) await recover(options, owner, admit);
    },
  };
}
