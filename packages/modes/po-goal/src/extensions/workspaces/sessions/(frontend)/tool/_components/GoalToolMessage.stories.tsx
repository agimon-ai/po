/*
 * Plain CSF objects: the style-system renderer parses this file statically and
 * mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { GoalToolMessage } from './GoalToolMessage';

const props = (overrides: Parameters<typeof toolMessagePropsFixture>[0]) => toolMessagePropsFixture(overrides).props;

const completeResult = {
  content: [{ type: 'text', text: 'goal recorded as complete' }],
  details: null,
};

const blockedResult = {
  content: [{ type: 'text', text: 'goal marked blocked after 3 turns' }],
  details: null,
};

const refusedResult = {
  content: [{ type: 'text', text: 'no goal is active in this session' }],
  details: { error: true },
};

const meta = {
  title: 'Goal/GoalToolMessage',
  component: GoalToolMessage,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">running</span>
        <GoalToolMessage
          {...props({
            toolName: 'goal_complete',
            args: { goal_id: 'g-41', summary: 'shipped the plan panel' },
            running: true,
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">goal_complete · expandable</span>
        <GoalToolMessage
          {...props({
            toolName: 'goal_complete',
            args: { goal_id: 'g-41', summary: 'shipped the plan panel and its activity row' },
            result: completeResult,
            output: 'goal recorded as complete',
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">goal_blocked · turn count</span>
        <GoalToolMessage
          {...props({
            toolName: 'goal_blocked',
            args: {
              goal_id: 'g-41',
              reason: 'the hub refuses the save route without a session token',
              evidence: 'PUT /plan/content answered 401 on three attempts',
              repeated_turns: 3,
            },
            result: blockedResult,
            output: 'goal marked blocked after 3 turns',
          })}
        />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">refused</span>
        <GoalToolMessage
          {...props({
            toolName: 'goal_complete',
            args: { goal_id: 'g-41', summary: 'shipped the plan panel' },
            result: refusedResult,
            output: 'no goal is active in this session',
            isError: true,
          })}
        />
      </div>
    </div>
  ),
};

const acceptedGoalResult = {
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        id: 'g-41',
        score: 9,
        verdict: 'All three criteria are proven by the original tool calls.',
      }),
    },
  ],
  details: { action: 'complete', ok: true, score: 9 },
};

const rejectedGoalResult = {
  content: [
    {
      type: 'text',
      text: JSON.stringify({
        id: 'g-41',
        score: 6,
        verdict:
          '[unmet:c2] CI run 4812 is still failing on the release branch. Finish it, then call goal.complete again.',
        failedCriteria: ['c2'],
      }),
    },
  ],
  details: { action: 'complete', ok: false, score: 6, failedCriteria: ['c2'] },
};

/** Live code-mode goal calls: an accepted completion and an ok:false rejection with its score and unmet:ci chips. */
export const LiveGoalCards = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">goal · complete accepted</span>
        <GoalToolMessage
          {...props({
            toolName: 'goal',
            args: { action: 'complete', criteria: 3 },
            result: acceptedGoalResult,
            output: acceptedGoalResult.content[0]!.text,
          })}
        />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">goal · complete rejected</span>
        <GoalToolMessage
          {...props({
            toolName: 'goal',
            args: { action: 'complete', criteria: 3 },
            result: rejectedGoalResult,
            output: rejectedGoalResult.content[0]!.text,
          })}
        />
      </div>
    </div>
  ),
};
