import { defineFileLinks } from '@agimon-ai/po-core/native';

import { SpaceFileTab } from '../_components/SpaceHost.native';
import { parseSpaceReference, spaceTabId } from '../_lib/spaceView';

/** Space references open the space's file, from any session or none. */
export default defineFileLinks({
  subscribe: () => () => undefined,
  fingerprint: () => '',
  resolve(_sessionId, reference) {
    const file = parseSpaceReference(reference);
    if (!file) return undefined;
    return {
      id: spaceTabId(file.space, file.path),
      label: file.path.split('/').at(-1) ?? file.path,
      panel: (props) => <SpaceFileTab {...props} space={file.space} path={file.path} />,
    };
  },
});
