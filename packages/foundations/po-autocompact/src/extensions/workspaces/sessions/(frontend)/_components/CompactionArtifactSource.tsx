import type { ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { compactionEpochs, compactionFileLabel } from '../_lib/artifactFiles';

/** Fills `artifacts.source` for po-autocompact: the current conversation first, each summary above its checkpoints. */
export function CompactionArtifactSource({ items, Group, Row }: ArtifactSourcePanelProps) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-5">
      {compactionEpochs(items).map(({ epoch, title, files }) => (
        <Group key={epoch} title={title}>
          <div className="flex flex-col">
            {files.map((item) => (
              <Row
                key={item.path}
                item={item}
                strong={item.name === 'summary.md'}
                label={compactionFileLabel(item.name)}
              />
            ))}
          </div>
        </Group>
      ))}
    </div>
  );
}
