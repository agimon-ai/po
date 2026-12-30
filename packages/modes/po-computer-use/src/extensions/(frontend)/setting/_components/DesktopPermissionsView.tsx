import { t, useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  SettingsActions,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';

import {
  SETTINGS_PERMISSIONS,
  type DesktopPermission,
  type DesktopPermissionState,
  type DesktopPermissionStates,
} from '../../../../types/desktopPermissions';

export type DesktopPermissionsViewState =
  | { status: 'loading' }
  | {
      status: 'ready';
      states: DesktopPermissionStates;
      asking?: DesktopPermission;
    }
  | { status: 'unavailable' }
  | { status: 'error'; error: string };

export interface DesktopPermissionsViewProps {
  state: DesktopPermissionsViewState;
  /** Read from a paired device rather than the Desktop window, so prompts appear on another screen. */
  remote: boolean;
  onAsk: (permission: DesktopPermission) => void;
  onRefresh: () => void;
}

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
const BADGE: Record<DesktopPermissionState, { label: string; tone: 'green' | 'neutral' }> = {
  granted: {
    get label() {
      return t('computerUse.ui.allowed', 'Allowed');
    },
    tone: 'green',
  },
  denied: {
    get label() {
      return t('computerUse.ui.notAllowed', 'Not allowed');
    },
    tone: 'neutral',
  },
  'not-determined': {
    get label() {
      return t('computerUse.ui.notAskedYet', 'Not asked yet');
    },
    tone: 'neutral',
  },
  'per-app': {
    get label() {
      return t('computerUse.ui.askedPerApp', 'Asked per app');
    },
    tone: 'neutral',
  },
};

function PermissionRow({
  permission,
  state,
  asking,
  waiting,
  onAsk,
}: {
  permission: (typeof SETTINGS_PERMISSIONS)[number];
  state: DesktopPermissionState;
  asking: boolean;
  waiting: boolean;
  onAsk: (permission: DesktopPermission) => void;
}) {
  const t = useT();
  const badge = BADGE[state];
  return (
    <SettingsRow asChild className="items-start" data-testid={`desktop-permission-${permission}`}>
      <li>
        <SettingsRowText className="gap-1">
          <SettingsRowTitle className="flex min-h-6 flex-wrap items-center gap-2">
            {COPY[permission].title}
            <Badge tone={badge.tone}>{badge.label}</Badge>
            {NEEDED_FOR_COMPUTER_USE.includes(permission) ? (
              <Badge tone="neutral">{t('computerUse.ui.neededForComputerUse', 'Needed for computer use')}</Badge>
            ) : null}
          </SettingsRowTitle>
          <SettingsRowDescription>{COPY[permission].detail}</SettingsRowDescription>
        </SettingsRowText>
        {state === 'granted' ? null : (
          <Button variant="outline" size="sm" disabled={waiting} onClick={() => onAsk(permission)}>
            {asking
              ? t('computerUse.ui.waitingForMacOS', 'Waiting for macOS')
              : state === 'not-determined'
                ? t('computerUse.ui.allow', 'Allow')
                : t('computerUse.ui.openSystemSettings', 'Open System Settings')}
          </Button>
        )}
      </li>
    </SettingsRow>
  );
}

function Message({
  title,
  detail,
  alert,
  action,
}: {
  title: string;
  detail: string;
  alert?: boolean;
  action?: () => void;
}) {
  const t = useT();
  return (
    <SettingsRow asChild role={alert ? 'alert' : 'status'}>
      <li>
        <SettingsRowText>
          <SettingsRowTitle>{title}</SettingsRowTitle>
          <SettingsRowDescription>{detail}</SettingsRowDescription>
        </SettingsRowText>
        {action === undefined ? null : (
          <Button variant="outline" size="sm" onClick={action}>
            {t('computerUse.ui.tryAgain', 'Try again')}
          </Button>
        )}
      </li>
    </SettingsRow>
  );
}

/** The macOS permissions Po needs on the Mac running Desktop, each with the one step that changes it. */
export function DesktopPermissionsView({ state, remote, onAsk, onRefresh }: DesktopPermissionsViewProps) {
  const t = useT();
  return (
    <>
      {state.status === 'ready' && (
        <SettingsCard>
          <SettingsRow className="flex-wrap">
            <SettingsRowText>
              <SettingsRowTitle className="flex flex-wrap items-center gap-2">
                {t('computerUse.ui.inputMonitoring', 'Input Monitoring')}{' '}
                <Badge tone={state.states['input-monitoring'] === 'granted' ? 'green' : 'neutral'}>
                  {state.states['input-monitoring'] === 'granted'
                    ? t('computerUse.ui.allowed', 'Allowed')
                    : state.states['input-monitoring'] === 'denied'
                      ? t('computerUse.ui.denied', 'Denied')
                      : t('computerUse.ui.notRequested', 'Not requested')}
                </Badge>
              </SettingsRowTitle>
              <SettingsRowDescription>
                {t(
                  'computerUse.ui.monitoringDetail',
                  'Pause Live Desktop control when you use the keyboard or pointer.',
                )}
                {remote ? t('computerUse.ui.respondOnMac', ' Respond on your Mac.') : ''}
              </SettingsRowDescription>
            </SettingsRowText>
            {state.states['input-monitoring'] !== 'granted' && (
              <Button variant="outline" disabled={state.asking !== undefined} onClick={() => onAsk('input-monitoring')}>
                {state.states['input-monitoring'] === 'denied'
                  ? t('computerUse.ui.openSystemSettings', 'Open System Settings')
                  : t('computerUse.ui.allow', 'Allow')}
              </Button>
            )}
          </SettingsRow>
        </SettingsCard>
      )}
      <SettingsSection data-testid="desktop-permissions">
        <SettingsSectionHeader>
          <SettingsSectionTitle>{t('computerUse.ui.onThisMac', 'On this Mac')}</SettingsSectionTitle>
          <SettingsSectionDescription>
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
                  'computerUse.ui.poAsksMacOSForEachOneWhenText',
                  'Po asks macOS for each one when you are ready. You can change them any time in System Settings, Privacy and Security.',
                )}
          </SettingsSectionDescription>
          {state.status === 'ready' ? (
            <SettingsActions>
              <Button variant="ghost" size="sm" onClick={onRefresh}>
                {t('computerUse.ui.checkAgain', 'Check again')}
              </Button>
            </SettingsActions>
          ) : null}
        </SettingsSectionHeader>
        <SettingsCard asChild>
          <ul>
            {state.status === 'loading' ? (
              <Message
                title={t('computerUse.ui.checkingWithMacOS', 'Checking with macOS')}
                detail={t('computerUse.ui.thisTakesAMoment', 'This takes a moment.')}
              />
            ) : state.status === 'unavailable' ? (
              <Message
                title={t('computerUse.ui.poDesktopIsNotRunningHere', 'Po Desktop is not running here')}
                detail={t(
                  'computerUse.ui.permissionsBelongToTheMacRunningPo',
                  'Permissions belong to the Mac running Po Desktop. Open Po Desktop there to see and change them.',
                )}
              />
            ) : state.status === 'error' ? (
              <Message
                title={t('computerUse.ui.poCouldnTReadThePermissionsJust', "Po couldn't read the permissions just now")}
                detail={state.error}
                alert
                action={onRefresh}
              />
            ) : (
              SETTINGS_PERMISSIONS.map((permission) => (
                <PermissionRow
                  key={permission}
                  permission={permission}
                  state={state.states[permission]}
                  asking={state.asking === permission}
                  waiting={state.asking !== undefined}
                  onAsk={onAsk}
                />
              ))
            )}
          </ul>
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
