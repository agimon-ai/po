import type { ArtifactSourcePanelProps } from '../../../../../../types/artifactSource';
import { planArtifactTitle } from '../_lib/planArtifacts';

/** Fills `artifacts.source` for po-plan: one row per saved plan, newest first. */
export function PlansArtifactSource({ items, Row }: ArtifactSourcePanelProps) {
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col">
      {[...items]
        .sort((a, b) => b.modifiedAt - a.modifiedAt)
        .map((item) => (
          <Row key={item.path} item={item} label={planArtifactTitle(item.name)} />
        ))}
    </div>
  );
}
