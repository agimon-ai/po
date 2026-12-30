import { defineWebLifecycle, hostRevisionTopic, subscribeHubRevision } from '@agimon-ai/po-core/web';

import { refreshRelaySetup, refreshRemoteState, remoteAccessStore, watchStaleRefresh } from '../_lib/remoteAccessStore';

/** Subscribe before the first read, so a pairing request or tunnel change between the two is not missed. */
export default defineWebLifecycle(() => {
  const stopStale = watchStaleRefresh();
  const stop = subscribeHubRevision(hostRevisionTopic('remote'), () => {
    void refreshRemoteState();
    void refreshRelaySetup(remoteAccessStore.state.step !== 'closed');
  });
  void refreshRemoteState();
  void refreshRelaySetup();
  return () => {
    stop();
    stopStale();
  };
});
