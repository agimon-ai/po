import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { StoryReviewSheet, s } from './StoryReviewSheet.native';

const approvals = {
  None: 'None',
  Pending: 'Pending (open approval card)',
  ApprovedApplying: 'Approved - recording baseline (separate implementation authorization required)',
  Approved: 'Approved baseline 6d241a80 (target baseline only; separate implementation authorization still required)',
  Denied: 'Denied',
  Cancelled: 'Cancelled',
  Failed: 'Failed',
  InterruptedUnverified: 'Interrupted - unverified',
  Stale: 'Stale (re-approval required)',
};
const outcomes = {
  Open: 'Open',
  Requested: 'Requested (sent)',
  AddressedVerified: 'Addressed (verified)',
  AddressedConfirmed: 'Addressed (confirmed)',
  Unresolved: 'Unresolved',
  Blocked: 'Blocked',
};
const reports = {
  Reviewing: 'Reviewing · Checking 3 frames',
  Pass: 'Advisory pass · No findings in 3 frames',
  Incomplete: 'Incomplete · Pressed frame missing. Only 2 frames were reviewed.',
  Uncertain: 'Uncertain · Delivery not confirmed. No automatic retry.',
  Unavailable: 'Unavailable · Connect a reviewer that accepts images.',
  Stale: 'Stale · The story changed since this review.',
  RevisionConflict: 'Review changed (409). Refresh before sending. Your note is saved here.',
  ReplacementRejected: 'Cannot verify (422). Two buttons match this replacement. Choose a unique target.',
};
const issues = [
  {
    frame: 'Focus',
    target: 'Role',
    title: 'Role has no focus ring',
    measure: 'Focus ring · 0 px',
    note: 'Keep the ring visible on the role picker.',
  },
  {
    frame: 'Pressed',
    target: 'Invite',
    title: 'Invite is hard to tap',
    measure: 'Height · 32 / 44 pt',
    note: 'Increase the hit area without moving the label.',
  },
] as const;
function ReviewSheet({
  dark = false,
  approval = 'None',
  outcome = 'Open',
  report,
}: {
  dark?: boolean;
  approval?: keyof typeof approvals;
  outcome?: keyof typeof outcomes;
  report?: keyof typeof reports;
}) {
  const [frame, setFrame] = useState(0);
  const [after, compare] = useState(outcome === 'AddressedVerified');
  const [included, setIncluded] = useState([true, false]);
  const selected = included[frame] ?? false;
  const [notes, setNotes] = useState<string[]>(issues.map((item) => item.note));
  function updateNote(note: string) {
    setNotes(notes.map((previous, index) => (index === frame ? note : previous)));
  }
  function toggle() {
    setIncluded(included.map((value, index) => (index === frame ? !value : value)));
  }

  const inspection = approval === 'InterruptedUnverified';
  const addressed = outcome === 'AddressedVerified' || outcome === 'AddressedConfirmed';
  const showIssues = !report || report === 'RevisionConflict' || report === 'ReplacementRejected';
  const status = report ? reports[report] : '2 findings';
  const reason =
    outcome === 'Unresolved'
      ? 'The new capture still has no focus ring.'
      : outcome === 'Blocked'
        ? 'The role picker is missing from the replacement.'
        : undefined;
  const frames = ['Focus', 'Pressed', 'Rest'];
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme((dark ? 'dark' : 'light') as never);
  return (
    <PoNativeProvider>
      <View style={s.phone}>
        <StoryReviewSheet
          title="Invite members"
          subsystem="Members"
          metadata={<>RNW · {dark ? 'Dark' : 'Light'} theme verified · Not verified on physical iOS</>}
          audit={<>{after ? 'After · 6d241a80' : 'Before · 7bfa6e21'} · Rev 12 · 10:42 UTC</>}
          status={status}
          frames={frames}
          frame={frame}
          setFrame={setFrame}
          issues={showIssues ? issues : []}
          index={frame}
          select={setFrame}
          selected={selected}
          toggle={toggle}
          note={notes[frame] ?? ''}
          updateNote={updateNote}
          category="Accessibility"
          outcome={outcomes[outcome]}
          reason={reason}
          after={after}
          compare={addressed ? compare : undefined}
          approval={approvals[approval]}
          openApproval={approval === 'Pending' ? () => {} : undefined}
          inspection={
            inspection
              ? 'Read-only inspection · Revision directory exists. Found and read manifest.json. Prior verified baseline untouched.'
              : undefined
          }
          disabled={!!report}
          canRequest={included.some(Boolean)}
          busy={report === 'Reviewing'}
          preview={
            <View style={s.canvas}>
              <View style={s.preview}>
                <Text style={s.bold}>Invite to Northwind</Text>
                <Text style={s.meta}>maya@example.com</Text>
                <View style={s.row}>
                  {issues.map((item, i) => (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={item.title}
                      key={item.target}
                      onPress={() => setFrame(i)}
                      style={[s.target, i === 0 && s.flex, showIssues && frame === i && !after && s.box]}
                    >
                      <View style={[s.field, i === 1 && s.invite, after && s.fixed]}>
                        <Text style={i === 0 ? s.copy : s.light}>{i === 0 ? 'Editor' : 'Invite'}</Text>
                      </View>
                      {showIssues && !after && <Text style={s.pin}>{i + 1}</Text>}
                    </Pressable>
                  ))}
                </View>
              </View>
            </View>
          }
        />
      </View>
    </PoNativeProvider>
  );
}
const meta = {
  title: 'StyleSystem/Design/Story review sheet (native)',
  component: ReviewSheet,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Pending = { render: () => <ReviewSheet approval="Pending" /> };
export const PendingDark = { render: () => <ReviewSheet approval="Pending" dark /> };
export const ApprovedApplying = { render: () => <ReviewSheet approval="ApprovedApplying" /> };
export const ApprovedApplyingDark = { render: () => <ReviewSheet approval="ApprovedApplying" dark /> };
export const Approved = { render: () => <ReviewSheet approval="Approved" /> };
export const ApprovedDark = { render: () => <ReviewSheet approval="Approved" dark /> };
export const Denied = { render: () => <ReviewSheet approval="Denied" /> };
export const DeniedDark = { render: () => <ReviewSheet approval="Denied" dark /> };
export const Cancelled = { render: () => <ReviewSheet approval="Cancelled" /> };
export const CancelledDark = { render: () => <ReviewSheet approval="Cancelled" dark /> };
export const Failed = { render: () => <ReviewSheet approval="Failed" /> };
export const FailedDark = { render: () => <ReviewSheet approval="Failed" dark /> };
export const InterruptedUnverified = { render: () => <ReviewSheet approval="InterruptedUnverified" /> };
export const InterruptedUnverifiedDark = { render: () => <ReviewSheet approval="InterruptedUnverified" dark /> };
export const Stale = { render: () => <ReviewSheet approval="Stale" report="Stale" /> };
export const StaleDark = { render: () => <ReviewSheet approval="Stale" report="Stale" dark /> };
export const Playground = { render: () => <ReviewSheet outcome="Open" /> };
export const Dark = { render: () => <ReviewSheet outcome="Open" dark /> };
export const Requested = { render: () => <ReviewSheet outcome="Requested" /> };
export const RequestedDark = { render: () => <ReviewSheet outcome="Requested" dark /> };
export const AddressedVerified = { render: () => <ReviewSheet outcome="AddressedVerified" /> };
export const AddressedVerifiedDark = { render: () => <ReviewSheet outcome="AddressedVerified" dark /> };
export const AddressedConfirmed = { render: () => <ReviewSheet outcome="AddressedConfirmed" /> };
export const AddressedConfirmedDark = { render: () => <ReviewSheet outcome="AddressedConfirmed" dark /> };
export const Unresolved = { render: () => <ReviewSheet outcome="Unresolved" /> };
export const UnresolvedDark = { render: () => <ReviewSheet outcome="Unresolved" dark /> };
export const Blocked = { render: () => <ReviewSheet outcome="Blocked" /> };
export const BlockedDark = { render: () => <ReviewSheet outcome="Blocked" dark /> };
export const Reviewing = { render: () => <ReviewSheet report="Reviewing" /> };
export const ReviewingDark = { render: () => <ReviewSheet report="Reviewing" dark /> };
export const Pass = { render: () => <ReviewSheet report="Pass" /> };
export const PassDark = { render: () => <ReviewSheet report="Pass" dark /> };
export const Incomplete = { render: () => <ReviewSheet report="Incomplete" /> };
export const IncompleteDark = { render: () => <ReviewSheet report="Incomplete" dark /> };
export const Uncertain = { render: () => <ReviewSheet report="Uncertain" /> };
export const UncertainDark = { render: () => <ReviewSheet report="Uncertain" dark /> };
export const Unavailable = { render: () => <ReviewSheet report="Unavailable" /> };
export const UnavailableDark = { render: () => <ReviewSheet report="Unavailable" dark /> };
export const RevisionConflict = { render: () => <ReviewSheet report="RevisionConflict" /> };
export const RevisionConflictDark = { render: () => <ReviewSheet report="RevisionConflict" dark /> };
export const ReplacementRejected = { render: () => <ReviewSheet report="ReplacementRejected" outcome="Requested" /> };
export const ReplacementRejectedDark = {
  render: () => <ReviewSheet report="ReplacementRejected" outcome="Requested" dark />,
};
