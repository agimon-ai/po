import { runCleanups, type PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';

import { createBlockerDesk } from '../../../services/blockerDesk';
import type { BlockerDesk } from '../../../services/blockerDesk/type';
import { createBlockerStore } from '../../../services/blockerStore';
import { createFeedbackRoot } from '../../../services/feedbackRoot';
import type { FeedbackRoot, FeedbackRootOptions } from '../../../services/feedbackRoot/type';
import { createFeedbackStore } from '../../../services/feedbackStore';
import type { FeedbackStoreOptions } from '../../../services/feedbackStore/type';

export interface FeedbackGlobalRootInput {
  readonly lifetime?: typeof PoInvocation.Service;
  readonly host: Pick<PoServerHostService['context'], 'sessionService' | 'onNotice'>;
  /** The `po/db` connection the namespace migrated. Optional: a host without `po/db` keeps no durable feedback. */
  readonly database: FeedbackStoreOptions['database'] | undefined;
  /** Connects blockers to the org chart for as long as this queue lives. */
  readonly followChart?: (blockers: BlockerDesk) => () => void;
  /** Refuse creating new blockers while keeping existing ones readable and resolvable. */
  readonly newBlockersDisabled?: boolean;
  readonly onIntervention?: FeedbackRootOptions['onIntervention'];
}

export interface FeedbackGlobalRoot {
  readonly value: FeedbackRoot | undefined;
  dispose(): Promise<void>;
}

const FEEDBACK_NOTICE_PREFIX = 'Feedback: ';

/** Builds the host's durable feedback queue over the `feedback` namespace, or nothing without `po/db`. */
export async function createFeedbackGlobalRoot({
  host,
  lifetime,
  database,
  followChart,
  newBlockersDisabled,
  onIntervention,
}: FeedbackGlobalRootInput): Promise<FeedbackGlobalRoot> {
  if (database === undefined) return { value: undefined, dispose: async () => undefined };
  try {
    const store = await createFeedbackStore({ database });
    const onError = (error: unknown) => host.onNotice(`${FEEDBACK_NOTICE_PREFIX}${String(error)}`);
    let root: FeedbackRoot;
    let blockers: BlockerDesk | undefined;
    let stopChart: (() => void) | undefined;
    try {
      blockers = await createBlockerDesk({ store: createBlockerStore({ database }), onError, newBlockersDisabled });
      root = await createFeedbackRoot({
        store,
        blockers,
        lifetime,
        sessions: host.sessionService,
        onError,
        onIntervention,
      });
      stopChart = followChart?.(blockers);
    } catch (error) {
      await blockers?.dispose();
      await store.close();
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
    let closing: Promise<void> | undefined;
    // Chart detachment emits a change. Unsubscribe the reader before it can start a final database read.
    const close = () =>
      runCleanups(
        [() => root.dispose(), () => stopChart?.(), () => blockers?.dispose(), () => store.close()],
        'Feedback shutdown failed',
      );
    return {
      value: root,
      dispose() {
        return (closing ??= close());
      },
    };
  } catch (error) {
    host.onNotice(`${FEEDBACK_NOTICE_PREFIX}${String(error)}`);
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
}
