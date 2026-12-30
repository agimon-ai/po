import { useT } from '@agimon-ai/po-core/native';
import { Badge, type BadgeTone, GlobeIcon } from '@agimon-ai/po-native-components';
import { View } from 'react-native';

import type { ArtifactSourcePanelProps } from '../../../../../../types/artifactSource';
import { formatBytes } from '../../_lib/approvalActivityModel';
import {
  type ApprovalFolderState,
  type ApprovalFolderStatus,
  groupApprovalFolders,
} from '../_lib/approvalsArtifactFolders';

export interface ApprovalsArtifactSourceNativeProps extends Pick<
  ArtifactSourcePanelProps,
  'items' | 'Group' | 'Tile' | 'Row'
> {
  /** Live approvals keyed by folder name; folders missing here are decided history. */
  statuses: Readonly<Record<string, ApprovalFolderStatus>>;
}

const STATE_TONE: Record<ApprovalFolderState, BadgeTone> = { pending: 'red', running: 'yellow', approved: 'green' };

/** Native Approvals section of the Artifacts rail: one group per approval folder, report first, images as tiles. */
export function ApprovalsArtifactSourceNative({
  items,
  statuses,
  Group,
  Tile,
  Row,
}: ApprovalsArtifactSourceNativeProps) {
  const t = useT();
  const groups = groupApprovalFolders(items, statuses);
  if (groups.length === 0) return null;
  const stateLabel: Record<ApprovalFolderState, string> = {
    pending: t('approval.artifacts.pending', 'Awaiting approval'),
    running: t('approval.artifacts.running', 'Running'),
    approved: t('approval.artifacts.approved', 'Approved'),
  };
  const changed = (
    <Badge tone="yellow" size="xs">
      {t('approval.artifacts.changed', 'Changed since request')}
    </Badge>
  );
  return (
    <View style={{ gap: 20 }}>
      {groups.map((group) => (
        <Group
          key={group.folder}
          title={group.title}
          meta={group.status ? undefined : t('approval.artifacts.completed', 'Completed · see summary.md')}
          badge={
            group.status ? (
              <Badge tone={STATE_TONE[group.status.state]} size="xs">
                {stateLabel[group.status.state]}
              </Badge>
            ) : undefined
          }
        >
          {group.report ? (
            <Row
              item={group.report.item}
              label={t('approval.artifacts.report', 'Report')}
              icon={GlobeIcon}
              strong
              badge={
                group.report.changed ? (
                  changed
                ) : (
                  <Badge tone="blue" size="xs">
                    {t('approval.artifacts.htmlReport', 'HTML report')}
                  </Badge>
                )
              }
            />
          ) : null}
          {group.images.length > 0 ? (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
              {group.images.map((file) => (
                <Tile key={file.item.path} item={file.item} label={file.name} caption={formatBytes(file.item.size)} />
              ))}
            </View>
          ) : null}
          {group.files.map((file) => (
            <Row key={file.item.path} item={file.item} label={file.name} badge={file.changed ? changed : undefined} />
          ))}
        </Group>
      ))}
    </View>
  );
}
