import { useT } from '@agimon-ai/po-core/native';
import {
  AlertIcon,
  Button,
  CheckIcon,
  fontOf,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type PluginEntry, PluginTile } from './pluginModel';

/** Same states as the web frame. With no `.native` onboarding the host shows `unavailable`. */
export type OnboardingSheetState =
  | 'loading'
  | 'checking'
  | 'needs-setup'
  | 'ready'
  | 'failed'
  | 'crashed'
  | 'unavailable';

export interface PluginOnboardingScreenProps {
  open: boolean;
  plugin: Pick<PluginEntry, 'name' | 'icon' | 'description'>;
  state: OnboardingSheetState;
  activation: 'before-setup' | 'after-setup';
  destination: string;
  detail?: string;
  /** The plugin's own native onboarding body. The phone never imports a web one. */
  children?: ReactNode;
  onChangeDestination: () => void;
  onRetry: () => void;
  onClose: () => void;
}

type Translate = ReturnType<typeof useT>;

/** Labels translate at render, so each entry takes the current `t`. */
const PILL: Readonly<
  Record<
    OnboardingSheetState,
    { tone: 'neutral' | 'ok' | 'error' | 'accent'; label: (t: Translate) => string } | undefined
  >
> = {
  loading: undefined,
  checking: { tone: 'neutral', label: (t) => t('native.pluginOnboarding.pill.checking', 'Checking') },
  'needs-setup': { tone: 'accent', label: (t) => t('native.pluginOnboarding.pill.needsSetup', 'Needs setup') },
  ready: { tone: 'ok', label: (t) => t('native.pluginOnboarding.pill.ready', 'Ready') },
  failed: { tone: 'error', label: (t) => t('native.pluginOnboarding.pill.failed', "Couldn't check") },
  crashed: { tone: 'error', label: (t) => t('native.pluginOnboarding.pill.crashed', "Didn't load") },
  unavailable: { tone: 'neutral', label: (t) => t('native.pluginOnboarding.pill.unavailable', 'On the web') },
};

/** The host's setup sheet around a plugin's own native onboarding. Closing never reports ready. */
export function PluginOnboardingScreen(props: PluginOnboardingScreenProps) {
  const t = useT();
  const { plugin, state } = props;
  const pill = PILL[state];
  return (
    <Sheet open={props.open} onOpenChange={(open) => (open ? undefined : props.onClose())}>
      <SheetContent>
        <SheetHeader>
          <View style={styles.head}>
            <PluginTile icon={plugin.icon} />
            <View style={styles.headText}>
              <SheetTitle>{t('native.pluginOnboarding.title', 'Set up {name}', { name: plugin.name })}</SheetTitle>
              {pill ? (
                <StatusBadge tone={pill.tone} style={styles.pill}>
                  {pill.label(t)}
                </StatusBadge>
              ) : null}
            </View>
          </View>
        </SheetHeader>
        <SheetBody style={styles.body}>
          <SheetDescription>{plugin.description}</SheetDescription>
          <Body {...props} />
          <View style={styles.destination}>
            <Text style={styles.small}>{props.destination}</Text>
            {state === 'ready' ? null : (
              <Button variant="link" size="sm" onPress={props.onChangeDestination}>
                {t('native.pluginOnboarding.change', 'Change')}
              </Button>
            )}
          </View>
        </SheetBody>
        <SheetFooter>
          {state === 'ready' ? (
            <Button variant="primary" onPress={props.onClose}>
              {t('native.common.done', 'Done')}
            </Button>
          ) : (
            <Button variant="ghost" onPress={props.onClose}>
              {props.activation === 'before-setup'
                ? t('native.pluginOnboarding.later', 'Later')
                : t('native.common.cancel', 'Cancel')}
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function Body({ plugin, state, activation, detail, children, onRetry }: PluginOnboardingScreenProps) {
  const t = useT();
  if (state === 'loading' || state === 'checking') {
    return (
      <View style={styles.line}>
        <Spinner label={t('native.pluginOnboarding.checking', 'Checking what {name} needs', { name: plugin.name })} />
        <Text style={styles.text}>
          {t('native.pluginOnboarding.checkingLine', 'Checking what {name} needs.', { name: plugin.name })}
        </Text>
      </View>
    );
  }
  if (state === 'ready') {
    return (
      <View style={styles.stack}>
        <View style={styles.line}>
          <CheckIcon size={18} color="green" />
          <Text style={styles.text}>
            {t('native.pluginOnboarding.ready', '{name} is ready. New sessions start with it.', { name: plugin.name })}
          </Text>
        </View>
        {children}
      </View>
    );
  }
  if (state === 'failed' || state === 'crashed') {
    return (
      <View style={styles.stack} accessibilityRole="alert">
        <View style={styles.line}>
          <AlertIcon size={18} color="red" />
          <Text style={styles.text}>
            {state === 'failed'
              ? t('native.pluginOnboarding.failed', "Po couldn't check {name}'s setup.", { name: plugin.name })
              : t('native.pluginOnboarding.crashed', "{name}'s setup didn't load.", { name: plugin.name })}
          </Text>
        </View>
        <Text style={styles.small}>
          {detail ?? t('native.pluginOnboarding.nothingChanged', 'Nothing was changed.')}{' '}
          {activation === 'before-setup'
            ? t('native.pluginOnboarding.staysOn', '{name} stays on.', { name: plugin.name })
            : t('native.pluginOnboarding.staysOff', '{name} stays off until setup finishes.', { name: plugin.name })}
        </Text>
        <Button onPress={onRetry}>{t('native.common.tryAgain', 'Try again')}</Button>
      </View>
    );
  }
  if (state === 'unavailable') {
    return (
      <Text style={styles.text}>
        {detail ??
          t(
            'native.pluginOnboarding.unavailable',
            'Finish setting up {name} on the web. Open Po in a browser on any computer; it stays as it is until then.',
            { name: plugin.name },
          )}
      </Text>
    );
  }
  return <>{children}</>;
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    head: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3), flex: 1 },
    headText: { flex: 1, minWidth: 0, gap: theme.spacing(1), alignItems: 'flex-start' },
    pill: { alignSelf: 'flex-start' },
    body: { gap: theme.spacing(4) },
    stack: { gap: theme.spacing(3), alignItems: 'flex-start' },
    line: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    destination: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: theme.spacing(1) },
    text: {
      flexShrink: 1,
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeightRelaxed.base,
      color: theme.colors.text,
    },
    small: {
      flexShrink: 1,
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeightRelaxed.sm,
      color: theme.colors.dim,
    },
  };
});
