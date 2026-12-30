import { View } from 'react-native';

import type { ArtifactSourcePanelProps } from '../../../../../../types/artifactSource';
import { planArtifactTitle } from '../_lib/planArtifacts';

/** Fills `artifacts.source` on native for po-plan: one row per saved plan, newest first. */
export function PlansArtifactSourceNative({ items, Row }: ArtifactSourcePanelProps) {
  if (items.length === 0) return null;
  return (
    <View style={{ gap: 6 }}>
      {[...items]
        .sort((a, b) => b.modifiedAt - a.modifiedAt)
        .map((item) => (
          <Row key={item.path} item={item} label={planArtifactTitle(item.name)} />
        ))}
    </View>
  );
}
