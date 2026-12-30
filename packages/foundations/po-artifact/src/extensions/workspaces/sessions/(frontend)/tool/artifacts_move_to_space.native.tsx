import { defineToolRenderer, t } from '@agimon-ai/po-core/native';

import { ArtifactMoveToolMessage } from './_components/ArtifactMoveToolMessage.native';
import { artifactMoveActivity } from './_lib/artifactMoveActivity';

/** The artifacts_move_to_space tool's timeline card. The filename names the tool it renders. */
export default defineToolRenderer({
  message: ArtifactMoveToolMessage,
  activity: (props) => artifactMoveActivity(props, t),
});
