// Story-only review shared by Organization chart and Workspace settings.
import {
  Button,
  fontOf,
  InfoStrip,
  ListRow,
  Sheet,
  SheetBody,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { type ComponentRef, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PhoneFrame } from './designFrame';

const retained = 'workspace_build_main';
const added = 'workspace_release_automation_and_delivery';
const removed = 'workspace_docs_main';
export type ReviewState = 'ready' | 'unavailable' | 'unresolved' | 'stale' | 'clear' | 'overlapping';

export function CoordinationReviewTarget({
  initial,
  proposal = initial ?? 'ready',
  trigger = 'Review change on Studio Mac',
}: {
  initial?: ReviewState;
  proposal?: ReviewState;
  trigger?: string;
}) {
  const [state, setState] = useState<ReviewState | undefined>(initial);
  const [result, setResult] = useState<string>();
  const triggerRef = useRef<ComponentRef<typeof View>>(null);
  const clear = state === 'clear' || state === 'overlapping';
  const [returnTo, setReturnTo] = useState<ReviewState>('ready');
  const canApprove = state === 'ready';
  const canClear = state === 'ready' || state === 'unavailable' || state === 'unresolved';
  const finish = (message: string) => {
    setResult(message);
    setState(undefined);
  };
  return (
    <Sheet
      open={state !== undefined}
      onOpenChange={(open) => {
        if (!open) setState(undefined);
      }}
    >
      <Button
        {...{ ref: triggerRef }}
        size="card"
        variant="link"
        onPress={() => {
          setResult(undefined);
          setState(proposal);
        }}
      >
        {trigger}
      </Button>
      {result ? (
        <Text style={styles.label} accessibilityLiveRegion="polite">
          {result}
        </Text>
      ) : null}
      <SheetContent snapPoints={['88%']} onDismiss={() => triggerRef.current?.focus()}>
        <SheetHeader>
          <SheetTitle>{clear ? 'Clear repository approval?' : 'Review repository coordination'}</SheetTitle>
        </SheetHeader>
        <SheetBody style={styles.body}>
          <SheetDescription>Studio Mac · Platform coordinator</SheetDescription>
          <Text style={styles.mono}>/work/platform</Text>
          <Text style={styles.mono}>workspace_platform_main</Text>
          {clear ? (
            <>
              <SheetDescription>
                Clearing approval changes reporting only. It does not delete workspaces or restart sessions.
              </SheetDescription>
              <Outcome
                label="Saved member"
                id={retained}
                detail={state === 'overlapping' ? 'Build reports to Delivery.' : 'Build reports to Home.'}
              />
              <Outcome
                label="Saved member"
                id={removed}
                detail={
                  state === 'overlapping' ? 'Reporting stays paused. Home has not taken over.' : 'Docs reports to Home.'
                }
              />
            </>
          ) : (
            <>
              {state === 'stale' && (
                <InfoStrip message="The proposal changed while you were reviewing it. Refresh the diff before deciding." />
              )}
              {state === 'unavailable' && (
                <InfoStrip message="Release Automation is unavailable. All proposed members must be available before approval." />
              )}
              {state === 'unresolved' ? (
                <InfoStrip message="The declaration references an unknown workspace: release-automation. Nothing can be approved until it resolves." />
              ) : (
                <>
                  <SheetDescription>
                    Review the exact workspace changes and their expected reporting after approval.
                  </SheetDescription>
                  <Outcome label="Retained" id={retained} detail="Build reports to Platform." />
                  <Outcome
                    label="Added"
                    id={added}
                    detail="Reporting to Platform is paused because Delivery also claims this workspace. Home has not taken over."
                  />
                  <Outcome label="Removed" id={removed} detail="Docs reports to Home." />
                </>
              )}
            </>
          )}
          <View style={styles.actions}>
            {clear ? (
              <>
                <Button size="card" variant="danger-outline" onPress={() => finish('Repository approval cleared.')}>
                  Clear repository approval
                </Button>
                <Button size="card" variant="ghost" onPress={() => setState(returnTo)}>
                  Cancel
                </Button>
              </>
            ) : (
              <>
                <Button
                  size="card"
                  variant="primary"
                  disabled={!canApprove}
                  onPress={() => finish('Repository approval updated.')}
                >
                  Approve these 2 workspaces
                </Button>
                {(state === 'unavailable' || state === 'stale') && (
                  <Button size="card" onPress={() => setState('ready')}>
                    {state === 'stale' ? 'Refresh diff' : 'Refresh'}
                  </Button>
                )}
                {canClear && (
                  <Button
                    size="card"
                    onPress={() => {
                      setReturnTo(state);
                      setState('clear');
                    }}
                  >
                    Clear repository approval
                  </Button>
                )}
                <SheetClose size="card" variant="ghost">
                  Not now
                </SheetClose>
              </>
            )}
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

export const meta = {
  title: 'Native/Design/Coordination review sheet',
  component: CoordinationReviewTarget,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = {
  render: () => (
    <PhoneFrame scheme="light">
      <CoordinationReviewTarget initial="ready" />
    </PhoneFrame>
  ),
};

function Outcome({ label, id, detail }: { label: string; id: string; detail: string }) {
  return (
    <ListRow
      title={
        <View>
          <Text style={styles.label}>{label}</Text>
          <Text style={styles.mono}>{id}</Text>
        </View>
      }
      description={<Text style={styles.detail}>{detail}</Text>}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing(3) },
  actions: { gap: theme.spacing(2) },
  label: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
  },
  detail: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  mono: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
