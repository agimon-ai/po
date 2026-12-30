import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  CheckIcon,
  Dot,
  fontOf,
  ListRow,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { environment } from '../../_lib/environmentSessionStore.native';
import {
  useEnvironment,
  useEnvironmentChannel,
  useSwitchModel,
  type SwitchProps,
} from '../../_lib/useEnvironmentSwitch';

export function EnvironmentSessionMenu({
  sessionId,
  canInteract,
  holdSessionChannels,
  openSettings,
}: WebPluginSlotProps) {
  const t = useT();
  const [target, setTarget] = useState<string | null>(null);
  const { view, attempt } = useEnvironment(environment, sessionId);
  useEnvironmentChannel(environment, sessionId, holdSessionChannels);
  if (sessionId === null) return null;
  const title = t('environment.switch.title', 'Session environment');
  const active = view.active?.label;
  const close = () => {
    environment.dismiss(sessionId);
    setTarget(null);
  };
  return (
    <>
      <ListRow
        title={title}
        accessibilityLabel={active ? `${title}, ${active}` : title}
        style={[styles.divider, styles.setting]}
        trailing={
          active ? (
            <Text style={styles.value} numberOfLines={1}>
              {active}
            </Text>
          ) : null
        }
        disclosure
        disabled={!canInteract}
        onPress={() => setTarget(sessionId)}
      />
      {target === sessionId && canInteract ? (
        <EnvironmentSheet
          sessionId={sessionId}
          view={view}
          attempt={attempt}
          canInteract={canInteract}
          onClose={close}
          openSettings={openSettings}
        />
      ) : null}
    </>
  );
}
/** The conversation strip pill naming a session's pinned environment; tapping it opens the switch sheet. */
export function EnvironmentStatus({ sessionId, canInteract, holdSessionChannels, openSettings }: WebPluginSlotProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { view, attempt } = useEnvironment(environment, sessionId);
  useEnvironmentChannel(environment, sessionId, holdSessionChannels);
  if (sessionId === null || view.source !== 'session' || !view.active) return null;
  const close = () => {
    environment.dismiss(sessionId);
    setOpen(false);
  };
  return (
    <>
      <Pressable
        testID="environment-strip"
        accessibilityRole="button"
        disabled={!canInteract}
        style={styles.strip}
        onPress={() => setOpen(true)}
      >
        <Text style={styles.stripText}>
          {t('environment.switch.pinned', 'Pinned: {name}', { name: view.active.label })}
        </Text>
      </Pressable>
      {open && canInteract ? (
        <EnvironmentSheet
          sessionId={sessionId}
          view={view}
          attempt={attempt}
          canInteract={canInteract}
          onClose={close}
          openSettings={openSettings}
        />
      ) : null}
    </>
  );
}
function EnvironmentSheet({
  sessionId,
  view,
  attempt,
  busy,
  canInteract,
  onClose,
  openSettings,
}: Pick<SwitchProps, 'view' | 'attempt' | 'busy'> & {
  sessionId: string;
  canInteract: boolean;
  onClose: () => void;
  openSettings: WebPluginSlotProps['openSettings'];
}) {
  return (
    <Sheet
      open
      onOpenChange={(visible) => {
        if (!visible) onClose();
      }}
    >
      <SheetContent>
        <EnvironmentOptions
          key={JSON.stringify([sessionId, view.recoveryScope, view.generation])}
          view={view}
          attempt={attempt}
          busy={busy}
          onCheck={() => void environment.check(sessionId)}
          sessionId={sessionId}
          preview={environment.preview}
          onPick={(id, generation) => void environment.pick(sessionId, id, generation, canInteract)}
          onClose={onClose}
          onManage={
            openSettings
              ? (environmentId) => {
                  onClose();
                  openSettings('vault', { environmentId });
                }
              : undefined
          }
        />
      </SheetContent>
    </Sheet>
  );
}
export function EnvironmentOptions(props: SwitchProps) {
  const t = useT();
  const model = useSwitchModel(props, t);
  const { view } = props;
  const following = view.source === 'default';
  const follow = model.rows?.find((row) => row.id === null);
  const profiles = model.rows?.filter((row) => row.id !== null) ?? [];
  const [manual, setManual] = useState(!following || !follow);
  const [picked, setPicked] = useState(following ? undefined : view.active?.id);
  const [review, setReview] = useState(false);
  const target = manual ? profiles.find((row) => row.id === picked) : follow;
  const change = target && !target.current ? target : undefined;
  const reviewing = review && change?.selected;
  const name = (manual ? target?.label : view.default?.label) ?? '';
  const keepActive = manual && target?.id === view.active?.id;
  const reviewTitle = !manual
    ? t('environment.switch.reviewFollow', 'Review host selection · {name}', { name })
    : keepActive
      ? t('environment.switch.reviewKeep', 'Review keeping {name}', { name })
      : t('environment.switch.reviewTitle', 'Review switch to {name}', { name });
  const manage = props.onManage;
  const manageId = (manual ? target?.id : view.default?.id) ?? view.active?.id;
  return (
    <>
      <SheetHeader>
        <SheetTitle>{reviewing ? reviewTitle : model.title}</SheetTitle>
      </SheetHeader>
      <SheetBody>
        {view.active ? (
          <ListRow
            leading={<Dot tone="green" size="md" />}
            title={t('environment.switch.currentEnvironment', 'Current environment: {name}', {
              name: view.active.label,
            })}
            description={
              view.source
                ? following
                  ? t('environment.switch.automatic', 'Follows the host automatically.')
                  : t('environment.switch.fixed', 'Set manually for this session.')
                : undefined
            }
          />
        ) : null}
        {model.rows && !reviewing ? (
          <>
            {follow && profiles.length > 0 ? (
              <SegmentedControl
                accessibilityLabel={model.title}
                style={styles.mode}
                options={[
                  { value: 'follow', label: t('environment.switch.followMode', 'Follow host') },
                  { value: 'manual', label: t('environment.switch.manualMode', 'Choose manually') },
                ]}
                value={manual ? 'manual' : 'follow'}
                onValueChange={(value) => setManual(value === 'manual')}
              />
            ) : null}
            <SheetDescription>
              {manual
                ? t('environment.switch.manualHint', 'Keep this session on one environment, even if the host changes.')
                : t('environment.switch.followHint', 'If the host switches environments, this session switches too.')}
            </SheetDescription>
            {manual ? (
              <View style={styles.group}>
                {profiles.map((row, index) => (
                  <ListRow
                    key={row.id}
                    title={row.label}
                    description={row.current ? t('environment.switch.current', 'Current') : undefined}
                    disclosure={false}
                    selected={row.id === picked}
                    trailing={row.id === picked ? <CheckIcon color="green" /> : undefined}
                    style={index ? styles.divider : undefined}
                    onPress={() => setPicked(row.id ?? undefined)}
                  />
                ))}
              </View>
            ) : null}
            {props.attempt?.phase === 'retry' ? (
              <SheetDescription>
                {t('environment.switch.notFound', 'No switch was recorded. Review the selection before retrying.')}
              </SheetDescription>
            ) : null}
            {change && name ? (
              <>
                <SheetDescription>
                  {t('environment.switch.reviewHint', 'Review saved sign-ins before switching.')}
                </SheetDescription>
                <Button
                  variant="primary"
                  size="lg"
                  onPress={() => {
                    change.choose();
                    setReview(true);
                  }}
                >
                  {reviewTitle}
                </Button>
              </>
            ) : null}
            {manage && manageId && profiles.some((row) => row.id === manageId) ? (
              <ListRow
                style={styles.divider}
                title={t('environment.switch.manage', 'Manage environments')}
                disclosure
                onPress={() => manage(manageId)}
              />
            ) : null}
          </>
        ) : (
          <>
            <SheetDescription accessibilityLiveRegion="polite">{model.detail}</SheetDescription>
            {model.action ? (
              <Button variant="primary" size="lg" disabled={!model.submit} onPress={model.submit}>
                {reviewing && !manual
                  ? t('environment.switch.confirmFollow', 'Follow host · {name}', { name })
                  : reviewing && keepActive
                    ? t('environment.switch.confirmKeep', 'Keep {name} for this session', { name })
                    : model.action}
              </Button>
            ) : null}
            {reviewing ? (
              <Button variant="ghost" size="lg" onPress={() => setReview(false)}>
                {t('environment.switch.back', 'Back')}
              </Button>
            ) : (
              <Button variant="ghost" size="lg" onPress={props.onClose}>
                {t('environment.switch.close', 'Close')}
              </Button>
            )}
          </>
        )}
      </SheetBody>
    </>
  );
}
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  setting: { minHeight: 52 },
  strip: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(2.5),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  stripText: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  value: {
    maxWidth: '42%',
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  mode: { height: 44 },
  group: {
    overflow: 'hidden',
    borderRadius: theme.borderRadius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
}));
