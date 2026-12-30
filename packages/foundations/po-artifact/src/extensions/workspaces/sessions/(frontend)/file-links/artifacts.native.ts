import { defineFileLinks, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { createElement, useEffect } from 'react';

import { artifactTab } from '../_components/ArtifactPanel.native';
import { artifacts, markArtifactViewed } from '../_lib/artifactsStore.native';
import { artifactReference, parseArtifactReference } from '../_lib/artifactView';
import { authorSourceAction } from '../_lib/authorSourceAction';
import { authorArtifactTab, isArtifactFolder } from '../_lib/openArtifact';
import { temporaryFileReference } from '../_lib/temporaryFiles';

const MENTION_LIMIT = 5;

/**
 * A bare path the assistant wrote names a session artifact when it matches one listed file exactly, the basename of
 * exactly one listed file, or a folder that holds listed files. Anything else stays plain code.
 */
function bareArtifactPath(items: readonly { path: string }[], reference: string): string | undefined {
  const path = reference.replace(/^\.\//u, '');
  if (path === '' || path.includes(':') || path.startsWith('/')) return undefined;
  if (items.some((item) => item.path === path)) return path;
  const folder = path.replace(/\/+$/u, '');
  if (folder !== '' && items.some((item) => item.path.startsWith(`${folder}/`))) return folder;
  if (path.includes('/')) return undefined;
  const named = items.filter((item) => item.path.split('/').at(-1) === path);
  return named.length === 1 ? named[0]?.path : undefined;
}

function artifactReferenceFor(sessionId: string, reference: string): string | undefined {
  if (parseArtifactReference(reference)) return reference;
  const bare = bareArtifactPath(artifacts.select(artifacts.store.state, sessionId).items, reference);
  return bare === undefined ? undefined : artifactReference(bare);
}

function tabForPath(sessionId: string | null, path: string, slotData?: WebPluginSlotProps['slotData']) {
  if (sessionId === null) return undefined;
  const reference = path.trim();
  const temporary = temporaryFileReference(reference, artifacts.select(artifacts.store.state, sessionId).temporaryRoot);
  const author = slotData === undefined ? undefined : authorSourceAction({ sessionId, slotData });
  if (temporary !== undefined) {
    const canvas = slotData && author?.createCanvasTab?.({ sessionId, path: `temporary:${temporary}` }, slotData);
    return canvas ?? artifactTab(sessionId, temporary, 'temporary');
  }
  const linked = artifactReferenceFor(sessionId, reference);
  const artifact = linked === undefined ? undefined : parseArtifactReference(linked);
  if (linked === undefined || artifact === undefined) return undefined;
  // A file opens in Author when installed; a folder, or a kind Author can't open, stays in the Artifacts viewer.
  const folder = isArtifactFolder(artifacts.select(artifacts.store.state, sessionId).items, artifact.path);
  const authorTab = folder ? undefined : authorArtifactTab({ sessionId, slotData }, linked);
  const tab = authorTab ?? artifactTab(sessionId, artifact.path);
  const Panel = tab.panel;
  return {
    ...tab,
    panel: function ViewedArtifactPanel(props: WebPluginSlotProps) {
      // Link resolution runs during transcript rendering. Only a mounted tab has been viewed.
      useEffect(() => {
        const item = artifacts
          .select(artifacts.store.state, sessionId)
          .items.find((entry) => entry.path === artifact.path);
        if (item !== undefined) markArtifactViewed(sessionId, item);
      }, []);
      return createElement(Panel, props);
    },
  };
}

export default defineFileLinks({
  subscribe(listener) {
    const subscription = artifacts.store.subscribe(listener);
    return () => subscription.unsubscribe();
  },
  fingerprint: (sessionId) => {
    const state = artifacts.select(artifacts.store.state, sessionId);
    return [state.temporaryRoot ?? '', ...state.items.map((item) => item.path)].join('\n');
  },
  resolve: tabForPath,
  openPath: tabForPath,
  mentions(sessionId, query) {
    const needle = query.toLowerCase();
    return artifacts
      .select(artifacts.store.state, sessionId)
      .items.map((item) => ({ path: artifactReference(item.path), detail: 'Artifact' }))
      .filter((mention) => mention.path.toLowerCase().includes(needle))
      .slice(0, MENTION_LIMIT);
  },
});
