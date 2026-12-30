import { activityGroupSlot, defineWebPlugin } from '@agimon-ai/po-core/web';
import { Button, Sheet, SheetContent, SheetTitle, SheetDescription } from '@agimon-ai/po-web-components';
import {
  DashboardRendererProvider,
  installSessionWebPlugins,
  removeSessionWebPlugins,
} from '@agimon-ai/po-web-dashboard';
import { StoryFrame, STORY_SESSION_ID, seedStorySession } from '@agimon-ai/po-web-dashboard/testing';
import { PluginSurface } from '@agimon-ai/po-web-dashboard/views';
import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';

import { restoreDrawer } from '../_domain/floor';
import { ComfortPhoneThemes } from './ComfortPhone.fixture';

type Scenario = 'review' | 'roster' | 'feedback' | 'revision' | 'missing' | 'gone' | 'offline' | 'readonly';
type Outcome = 'Approved' | 'Rejected' | 'Dismissed';
const ApprovalContext = createContext<{
  scenario: Scenario;
  complete: (result: Outcome, feedback?: string) => void;
} | null>(null);

// A session contribution for the isolated dashboard. Decisions belong to the fill, not sheet chrome.
function ApprovalFixture() {
  const request = useContext(ApprovalContext);
  const scenario = request?.scenario;
  const [reject, setReject] = useState(scenario === 'feedback');
  const [feedback, setFeedback] = useState(scenario === 'feedback' ? 'Please remove the customer names first.' : '');
  const [issue, setIssue] = useState(scenario === 'revision' ? 'changed' : scenario === 'offline' ? 'offline' : null);
  if (!request) return null;
  if (scenario === 'gone')
    return (
      <>
        <p>This session is gone. Dismiss the request to clear it from your list.</p>
        <Button className="min-h-11" onClick={() => request.complete('Dismissed')}>
          Dismiss
        </Button>
      </>
    );
  return (
    <div className="grid gap-3 rounded-lg border border-po-border bg-po-panel p-4">
      <h3 className="font-semibold text-po-hi">Share the release notes with Design?</h3>
      <p>
        Moth will send {scenario === 'revision' ? 'revision 3 of ' : ''}release-notes.md to 8 people in the Design
        channel.
      </p>
      <blockquote className="border-l-2 border-po-border pl-3 text-sm text-po-dim">
        “The new workspace opens on Monday. Existing projects stay in place.”
      </blockquote>
      {scenario === 'readonly' ? (
        <output>Read only. You don’t have permission to decide.</output>
      ) : issue ? (
        <>
          <p role="alert">
            {issue === 'changed'
              ? 'The request changed. Review revision 3 before deciding.'
              : issue === 'offline'
                ? 'Offline. This request is still pending.'
                : 'Could not refresh the request. No decision was sent.'}
          </p>
          <Button className="min-h-11" onClick={() => setIssue(issue === 'changed' ? 'error' : null)}>
            {issue === 'changed' ? 'Refresh request' : 'Retry'}
          </Button>
        </>
      ) : reject ? (
        <>
          <label className="grid gap-2">
            Feedback (optional)
            <textarea
              className="rounded border border-po-border bg-po-bg p-2"
              value={feedback}
              onChange={(e) => setFeedback(e.target.value)}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button className="min-h-11" onClick={() => setReject(false)}>
              Back
            </Button>
            <Button
              variant="secondary"
              className="min-h-11"
              onClick={() => request.complete('Rejected', feedback.trim())}
            >
              Send rejection
            </Button>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" className="min-h-11 flex-1" onClick={() => request.complete('Approved')}>
            Approve
          </Button>
          <Button variant="secondary" className="min-h-11 flex-1" onClick={() => setReject(true)}>
            Reject
          </Button>
        </div>
      )}
    </div>
  );
}
const slot = activityGroupSlot('approval');
const fixture = defineWebPlugin({
  id: 'studio-approval-fixture',
  activityGroups: [{ name: 'approval', label: 'Approval', keys: 'g a' }],
  fills: [{ slot, id: 'approval', component: ApprovalFixture }],
});
function PhoneApprovalSheet({ scenario }: { scenario: Scenario }) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(scenario !== 'roster');
  const [result, setResult] = useState('');
  const [session, setSession] = useState(false);
  const heading = useId();
  const triggerId = useId();
  const roster = useRef<HTMLDivElement>(null);
  const checkpoint = useRef({ route: '/workspace/harbour', scrollTop: 0, triggerId });
  const close = () => setOpen(false);
  return (
    <div ref={setContainer} className="relative isolate mx-auto h-dvh max-w-sm overflow-hidden bg-po-bg">
      <div ref={roster} inert={open} className="grid max-h-full gap-4 overflow-auto p-4">
        <p className="text-sm text-po-dim">Harbour · 2D Floor</p>
        <h2 tabIndex={-1} id={heading} className="text-lg font-semibold text-po-hi">
          {session ? 'Moth’s session' : 'Station roster'}
        </h2>
        {session ? (
          <>
            <p>Release notes · Approval pending</p>
            <Button className="min-h-11" onClick={() => setSession(false)}>
              Back to roster
            </Button>
          </>
        ) : (
          <>
            {result ? (
              <output className="break-words">Moth · {result}</output>
            ) : (
              <Button
                className="min-h-11"
                id={triggerId}
                variant="secondary"
                onClick={() => {
                  checkpoint.current.scrollTop = roster.current?.scrollTop ?? 0;
                  setOpen(true);
                }}
              >
                Moth · 1 approval pending
              </Button>
            )}
            <p>Kira · Working</p>
            <p>Tuck · Idle</p>
          </>
        )}
      </div>
      <Sheet modal={false} open={open} onOpenChange={setOpen}>
        <SheetContent
          contained
          container={container}
          side="bottom"
          className="gap-3 overflow-y-auto px-4 pb-4"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const saved = restoreDrawer(
              checkpoint.current,
              new Set(document.getElementById(triggerId) ? [triggerId] : []),
              heading,
            );
            if (roster.current) roster.current.scrollTop = saved.scrollTop;
            document.getElementById(saved.focusId)?.focus({ preventScroll: true });
          }}
        >
          <SheetTitle>Approval requested</SheetTitle>
          <SheetDescription>Moth · Harbour</SheetDescription>
          <ApprovalContext.Provider
            value={{
              scenario,
              complete: (outcome, feedback) => {
                setResult(feedback ? outcome + ': ' + feedback : outcome);
                close();
              },
            }}
          >
            <div className="peer grid gap-3 empty:hidden">
              <PluginSurface slot={slot} sessionId={STORY_SESSION_ID} />
            </div>
            <div className="hidden gap-3 peer-empty:grid">
              <p>Approval details unavailable here</p>
              <Button
                variant="link"
                className="min-h-11"
                onClick={() => {
                  setSession(true);
                  close();
                }}
              >
                Open session
              </Button>
            </div>
          </ApprovalContext.Provider>
          <Button variant="ghost" className="min-h-11" onClick={close}>
            Close (decide later)
          </Button>
        </SheetContent>
      </Sheet>
    </div>
  );
}
function Preview({ scenario }: { scenario: Scenario }) {
  useEffect(() => {
    seedStorySession();
    installSessionWebPlugins(STORY_SESSION_ID, scenario === 'missing' ? [] : [fixture]);
    return () => removeSessionWebPlugins(STORY_SESSION_ID);
  }, [scenario]);
  return (
    <StoryFrame className="min-h-screen">
      <DashboardRendererProvider value={{ thread: () => null, activity: () => null, transcript: () => null }}>
        <ComfortPhoneThemes>
          <PhoneApprovalSheet scenario={scenario} />
        </ComfortPhoneThemes>
      </DashboardRendererProvider>
    </StoryFrame>
  );
}
export default {
  title: 'Templates/3D Studio/PhoneApprovalSheet',
  component: PhoneApprovalSheet,
  tags: ['style-system', 'mockup'],
};
export const Playground = { render: () => <Preview scenario="review" /> };
export const FourStepActivitySlotFlow = { render: () => <Preview scenario="roster" /> };
export const RejectWithFeedback = { render: () => <Preview scenario="feedback" /> };
export const NonDecisionClosePreservesPending = { render: () => <Preview scenario="review" /> };
export const RevisionChangedAndError = { render: () => <Preview scenario="revision" /> };
export const UnavailableContribution = { render: () => <Preview scenario="missing" /> };
export const GoneSessionDismiss = { render: () => <Preview scenario="gone" /> };
export const OfflineRetry = { render: () => <Preview scenario="offline" /> };
export const ReadOnly = { render: () => <Preview scenario="readonly" /> };
