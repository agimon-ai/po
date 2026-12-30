import { defineFileLinks } from '@agimon-ai/po-core/web';

import { SpaceFilePanel } from '../_components/SpacePage';
import { parseSpaceReference, spaceTabId } from '../_lib/spaceView';

/**
 * Space references open the space's file, from any session or none.
 * ponytail: no `@` suggestions yet; offer the newest Personal files once a page-lifetime inventory exists.
 */
export default defineFileLinks({
  subscribe: () => () => undefined,
  fingerprint: () => '',
  resolve(_sessionId, reference) {
    const file = parseSpaceReference(reference);
    if (!file) return undefined;
    return {
      id: spaceTabId(file.space, file.path),
      label: file.path.split('/').at(-1) ?? file.path,
      panel: (props) => <SpaceFilePanel {...props} space={file.space} path={file.path} />,
    };
  },
});
