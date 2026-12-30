import { InfoStrip, ListRow, SheetDescription } from '@agimon-ai/po-native-components';

import { CoordinationReviewTarget } from './CoordinationReviewSheet.stories';
import { type DesignScheme, PhoneFrame } from './designFrame';
import { Group, SectionPage } from './SettingsScreen';

type SettingsProps = { scheme?: DesignScheme; narrow?: boolean; state?: 'blocked' | 'sandbox' | 'denied' };

function WorkspaceSettingsTarget({ scheme = 'light', narrow, state }: SettingsProps) {
  return (
    <PhoneFrame scheme={scheme} width={narrow ? 320 : 402} fontScale={narrow ? 1.5 : 1}>
      <SectionPage lede="Build · Studio Mac">
        <Group label="Coordination">
          <ListRow
            title="Repository approval"
            description={
              <SheetDescription>The saved approval on Studio Mac lists Build under Platform.</SheetDescription>
            }
          />
          <ListRow
            title="Eligibility"
            description={
              <SheetDescription>
                {state === 'sandbox'
                  ? 'Excluded while running in a container.'
                  : 'Eligible for cross-workspace coordination on Studio Mac.'}
              </SheetDescription>
            }
          />
          {state === 'denied' ? (
            <InfoStrip message="Read only. Only the owner of Studio Mac can review or clear repository approval." />
          ) : (
            state !== 'blocked' && <CoordinationReviewTarget trigger="Review on Studio Mac" />
          )}
        </Group>
        <Group label="Run in container (sandbox)">
          <ListRow
            title={state === 'sandbox' ? 'Container enabled' : 'Container disabled'}
            description={
              <SheetDescription>
                Po excludes sandboxed workspaces from effective cross-workspace coordination. The saved repository
                approval is not deleted.
              </SheetDescription>
            }
          />
        </Group>
        {state === 'blocked' && (
          <Group label="Remove workspace">
            <InfoStrip message="Build cannot be removed while the repository approval is active. Review the approval on Studio Mac. Clearing it will not remove the workspace." />
            <CoordinationReviewTarget trigger="Review on Studio Mac" proposal="unavailable" />
          </Group>
        )}
      </SectionPage>
    </PhoneFrame>
  );
}

export default {
  title: 'Native/Design/Workspace settings coordination',
  component: WorkspaceSettingsTarget,
  tags: ['style-system', 'mockup', 'native'],
};
export const Playground = { render: () => <WorkspaceSettingsTarget /> };
export const Light = Playground;
export const Dark = { render: () => <WorkspaceSettingsTarget scheme="dark" /> };
export const NarrowLight = { render: () => <WorkspaceSettingsTarget narrow /> };
export const NarrowDark = { render: () => <WorkspaceSettingsTarget narrow scheme="dark" /> };
export const BlockedRemoval = { render: () => <WorkspaceSettingsTarget state="blocked" narrow /> };
export const BlockedRemovalDark = { render: () => <WorkspaceSettingsTarget state="blocked" narrow scheme="dark" /> };
export const Sandboxed = { render: () => <WorkspaceSettingsTarget state="sandbox" narrow /> };
export const OwnerDenied = { render: () => <WorkspaceSettingsTarget state="denied" narrow scheme="dark" /> };
