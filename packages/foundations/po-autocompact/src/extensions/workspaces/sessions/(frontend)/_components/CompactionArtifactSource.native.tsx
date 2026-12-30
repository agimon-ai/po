import type { ArtifactSourcePanelProps } from '../../../../../types/artifactSource';
import { compactionEpochs, compactionFileLabel } from '../_lib/artifactFiles';

/** Fills `artifacts.source` on native for po-autocompact: current conversation first, summary above checkpoints. */
export function CompactionArtifactSourceNative({ items, Group, Row }: ArtifactSourcePanelProps) {
  if (items.length === 0) return null;
  return (
    <>
      {compactionEpochs(items).map(({ epoch, title, files }) => (
        <Group key={epoch} title={title}>
          <>
            {files.map((item) => (
              <Row
                key={item.path}
                item={item}
                strong={item.name === 'summary.md'}
                label={compactionFileLabel(item.name)}
              />
            ))}
          </>
        </Group>
      ))}
    </>
  );
}
