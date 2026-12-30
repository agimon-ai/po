import { t, useT } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  fontOf,
  Panel,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  SETTINGS_PERMISSIONS,
  type DesktopPermission,
  type DesktopPermissionState,
} from '../../../../types/desktopPermissions';
import type {} from '../../../../types/unistyles.native';
import type { DesktopPermissionsViewState } from '../_lib/desktopPermissions.native';

const COPY: Record<(typeof SETTINGS_PERMISSIONS)[number], { title: string; detail: string }> = {
  accessibility: {
    get title() {
      return t('computerUse.ui.accessibility', 'Accessibility');
    },
    get detail() {
      return t(
        'computerUse.ui.letsPoPressButtonsFillFieldsAnd',
        'Lets Po press buttons, fill fields and scroll in the app window you approve for computer use.',
      );
    },
  },
  'screen-recording': {
    get title() {
      return t('computerUse.ui.screenAndSystemAudioRecording', 'Screen and system audio recording');
    },
    get detail() {
      return t(
        'computerUse.ui.letsPoSeeAndRecordTheWindow',
        'Lets Po see and record the window you approve, with its sound. macOS asks you to reopen Po after you allow it.',
      );
    },
  },
  microphone: {
    get title() {
      return t('computerUse.ui.microphone', 'Microphone');
    },
    get detail() {
      return t(
        'computerUse.ui.letsYouTalkToPoAndAdds',
        'Lets you talk to Po, and adds your voice to computer-use recordings.',
      );
    },
  },
  automation: {
    get title() {
      return t('computerUse.ui.automation', 'Automation');
    },
    get detail() {
      return t(
        'computerUse.ui.letsPoAndItsAgentsControlOther',
        'Lets Po and its agents control other apps, such as Finder or Mail. macOS asks once for each app; your answers are listed in System Settings.',
      );
    },
  },
  'full-disk-access': {
    get title() {
      return t('computerUse.ui.fullDiskAccess', 'Full Disk Access');
    },
    get detail() {
      return t(
        'computerUse.ui.optionalLetsAgentsAndTheirToolsRead',
        'Optional. Lets agents and their tools read Documents, Downloads and Mail without a prompt for each folder.',
      );
    },
  },
};
/** The two permissions the Mac checks before computer use can start; the others serve other features. */
const NEEDED_FOR_COMPUTER_USE: readonly DesktopPermission[] = ['accessibility', 'screen-recording'];
const LABEL: Record<DesktopPermissionState, string> = {
  get granted() {
    return t('computerUse.ui.allowed', 'Allowed');
  },
  get denied() {
    return t('computerUse.ui.notAllowed', 'Not allowed');
  },
  get 'not-determined'() {
    return t('computerUse.ui.notAskedYet', 'Not asked yet');
  },
  get 'per-app'() {
    return t('computerUse.ui.askedPerApp', 'Asked per app');
  },
};

export function DesktopPermissionsView({
  state,
  remote = true,
  onAsk,
  onRefresh,
}: {
  state: DesktopPermissionsViewState;
  remote?: boolean;
  onAsk: (permission: DesktopPermission) => void;
  onRefresh: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.page}>
      {state.status === 'ready' && (
        <View style={styles.monitoring}>
          <Text style={styles.monitoringTitle}>{t('computerUse.ui.inputMonitoring', 'Input Monitoring')}</Text>
          <Text style={styles.detail}>
            {t(
              'computerUse.ui.monitoringNativeDetail',
              'Lets Po detect when you take over the mouse or keyboard. Live Desktop recordings never include audio.',
            )}
          </Text>
          <Text style={styles.detail}>
            {state.states['input-monitoring'] === 'granted'
              ? t('computerUse.ui.allowed', 'Allowed')
              : remote
                ? t(
                    'computerUse.ui.allowMonitoringOnMac',
                    'Allow on your Mac in System Settings › Privacy & Security › Input Monitoring.',
                  )
                : t('computerUse.ui.notAllowed', 'Not allowed')}
          </Text>
        </View>
      )}

      <View style={styles.sectionHead}>
        <View style={styles.sectionText}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>
            {t('computerUse.ui.onThePairedMac', 'On the paired Mac')}
          </Text>
          <Text style={styles.detail}>
            {t(
              'computerUse.ui.computerUseNeedsAccessibilityAndScreen',
              "Computer use needs Accessibility and Screen and system audio recording. You don't need the other permissions for computer use.",
            )}{' '}
            {remote
              ? t(
                  'computerUse.ui.theseBelongToTheMacRunningPo',
                  'These belong to the Mac running Po Desktop. When you ask from here, macOS shows its prompt on that Mac.',
                )
              : t(
                  'computerUse.ui.poAsksMacOSForEachOneWhen',
                  'Po asks macOS for each one when you are ready. The permission prompt appears on the Mac running Po Desktop. You can change them any time in System Settings, Privacy and Security.',
                )}
          </Text>
        </View>
        {state.status === 'ready' ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              variant="ghost"
              disabled={state.asking !== undefined}
              accessibilityLabel={t(
                'computerUse.ui.permissionsActionsForThePairedMac',
                'Permissions actions for the paired Mac',
              )}
              style={styles.control}
            >
              ⋯
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={onRefresh}>{t('computerUse.ui.checkAgain', 'Check again')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </View>
      <Panel style={styles.card}>
        {state.status === 'ready' ? (
          SETTINGS_PERMISSIONS.map((permission, index) => {
            const value = state.states[permission];
            const asking = state.asking === permission;
            const action = asking
              ? t('computerUse.ui.waitingForMacOS', 'Waiting for macOS')
              : value === 'not-determined'
                ? t('computerUse.ui.allow', 'Allow')
                : t('computerUse.ui.openSystemSettings', 'Open System Settings');
            return (
              <View key={permission} style={[styles.row, index > 0 && styles.divider]}>
                <View style={styles.rowHeading}>
                  <Text style={styles.rowTitle}>{COPY[permission].title}</Text>
                  <Badge tone={value === 'granted' ? 'green' : 'neutral'}>{LABEL[value]}</Badge>
                  {NEEDED_FOR_COMPUTER_USE.includes(permission) ? (
                    <Badge tone="neutral">{t('computerUse.ui.neededForComputerUse', 'Needed for computer use')}</Badge>
                  ) : null}
                </View>
                <Text style={styles.detail}>{COPY[permission].detail}</Text>
                {value !== 'granted' ? (
                  <Button
                    variant="outline"
                    style={styles.control}
                    disabled={state.asking !== undefined}
                    accessibilityLabel={t(
                      'computerUse.ui.permissionAction',
                      '{action}: {permission} on the paired Mac',
                      { action, permission: COPY[permission].title },
                    )}
                    onPress={() => onAsk(permission)}
                  >
                    {action}
                  </Button>
                ) : null}
                {asking ? (
                  <Text accessibilityLiveRegion="polite" style={styles.detail}>
                    {t('computerUse.ui.waitingForYourAnswerOnTheMac', 'Waiting for your answer on the Mac.')}
                  </Text>
                ) : null}
              </View>
            );
          })
        ) : (
          <View style={styles.row}>
            <Text accessibilityRole={state.status === 'error' ? 'alert' : 'header'} style={styles.rowTitle}>
              {state.status === 'loading'
                ? t('computerUse.ui.checkingWithMacOS', 'Checking with macOS')
                : state.status === 'unavailable'
                  ? t('computerUse.ui.poDesktopIsNotRunningHere', 'Po Desktop is not running here')
                  : t('computerUse.ui.poCouldnTReadThePermissionsJust', "Po couldn't read the permissions just now")}
            </Text>
            <Text style={styles.detail}>
              {state.status === 'loading'
                ? t('computerUse.ui.thisTakesAMoment', 'This takes a moment.')
                : state.status === 'unavailable'
                  ? t(
                      'computerUse.ui.permissionsBelongToTheMacRunningPo',
                      'Permissions belong to the Mac running Po Desktop. Open Po Desktop there to see and change them.',
                    )
                  : state.error}
            </Text>
            {state.status === 'error' ? (
              <Button
                variant="outline"
                style={styles.control}
                accessibilityLabel={t(
                  'computerUse.ui.tryReadingPermissionsFromThePairedMac',
                  'Try reading permissions from the paired Mac again',
                )}
                onPress={onRefresh}
              >
                {t('computerUse.ui.tryAgain', 'Try again')}
              </Button>
            ) : null}
          </View>
        )}
      </Panel>
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  page: {
    gap: theme.spacing(5),
  },
  monitoring: { gap: theme.spacing(2) },
  monitoringTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xl'],
    lineHeight: theme.lineHeight['2xl'],
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(2),
  },
  sectionText: { flex: 1, minWidth: 0, gap: theme.spacing(2) },
  sectionTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  detail: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  card: { padding: 0, overflow: 'hidden' },
  row: { padding: theme.spacing(4), gap: theme.spacing(3) },
  rowHeading: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: theme.spacing(2),
  },
  rowTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
    flexShrink: 1,
  },
  divider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
  },
  control: { minHeight: 44, minWidth: 44, alignSelf: 'flex-start' },
}));
