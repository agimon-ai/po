import { useT } from '@agimon-ai/po-core/web';
import { Badge, type BadgeTone, GlobeIcon } from '@agimon-ai/po-web-components';

import type { ArtifactSourcePanelProps } from '../../../../../../types/artifactSource';
import { formatBytes } from '../../_lib/approvalActivityModel';
import {
  type ApprovalFolderState,
  type ApprovalFolderStatus,
  groupApprovalFolders,
} from '../_lib/approvalsArtifactFolders';

export interface ApprovalsArtifactSourceProps extends Pick<
  ArtifactSourcePanelProps,
  'items' | 'Group' | 'Tile' | 'Row'
> {
  /** Live approvals keyed by folder name; folders missing here are decided history. */
  statuses: Readonly<Record<string, ApprovalFolderStatus>>;
}

const STATE_TONE: Record<ApprovalFolderState, BadgeTone> = { pending: 'red', running: 'yellow', approved: 'green' };

/** The Approvals section of the Artifacts rail: one group per approval folder, report first, images as tiles. */
export function ApprovalsArtifactSource({ items, statuses, Group, Tile, Row }: ApprovalsArtifactSourceProps) {
  const t = useT();
  const groups = groupApprovalFolders(items, statuses);
  if (groups.length === 0) return null;
  const stateLabel: Record<ApprovalFolderState, string> = {
    pending: t('approval.artifacts.pending', 'Awaiting approval'),
    running: t('approval.artifacts.running', 'Running'),
    approved: t('approval.artifacts.approved', 'Approved'),
  };
  const changed = (
    <Badge tone="yellow" size="sm">
      {t('approval.artifacts.changed', 'Changed since request')}
    </Badge>
  );
  return (
    <div className="flex flex-col gap-5">
      {groups.map((group) => (
        <Group
          key={group.folder}
          title={group.title}
          meta={group.status ? undefined : t('approval.artifacts.completed', 'Completed · see summary.md')}
          badge={
            group.status ? (
              <Badge tone={STATE_TONE[group.status.state]} size="sm">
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
                  <Badge tone="blue" size="sm">
                    {t('approval.artifacts.htmlReport', 'HTML report')}
                  </Badge>
                )
              }
            />
          ) : null}
          {group.images.length > 0 ? (
            <div className="grid grid-cols-2 gap-2">
              {group.images.map((file) => (
                <Tile
                  key={file.item.path}
                  item={file.item}
                  label={file.name}
                  caption={`${file.name} · ${formatBytes(file.item.size)}`}
                />
              ))}
            </div>
          ) : null}
          {group.files.map((file) => (
            <Row key={file.item.path} item={file.item} label={file.name} badge={file.changed ? changed : undefined} />
          ))}
        </Group>
      ))}
    </div>
  );
}
