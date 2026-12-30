import type { ComponentType } from 'react';

/*
 * The parts of Infinite canvas's `infinite-canvas.node-type` slot this plugin uses. Web plugins never
 * import each other, so these mirror `@agimon-ai/po-infinite-canvas`'s `canvasNodeType.ts`.
 */

export interface CanvasStoryNode {
  id: string;
  type: string;
  ref?: { projectPath?: string; storyPath?: string; storyExport?: string; capture?: string };
}

export interface CanvasNodeTypeRenderProps {
  node: CanvasStoryNode;
  preview?: { kind: string };
  mediaUrl?: string;
  sessionId?: string;
  width: number;
  height: number;
}

export interface CanvasNodeTypeContribution {
  version: 1;
  type: string;
  label: string;
  render: ComponentType<CanvasNodeTypeRenderProps>;
}
