import { childConversationStory } from '@agimon-ai/po-web-dashboard/testing';

import { renderers } from './DesktopDashboard';
import { DesktopConversationFrame } from './DesktopSessionWindow';
export default { title: 'Templates/Desktop/Child conversation', tags: ['style-system', 'mockup'] };
const frame = (children: React.ReactNode, index: number) => (
  <DesktopConversationFrame focused={index === 0}>{children}</DesktopConversationFrame>
);
export const Playground = { render: () => childConversationStory(renderers, 'working', { frame }) };
export const TeamWorking = { render: () => childConversationStory(renderers, 'working', { frame }) };
export const TeamReadOnlyViewer = { render: () => childConversationStory(renderers, 'viewer', { frame }) };
export const WorkflowStepEmbedded = { render: () => childConversationStory(renderers, 'workflow', { frame }) };
export const DynamicReadOnly = { render: () => childConversationStory(renderers, 'dynamic', { frame }) };
export const ToolDetail = { render: () => childConversationStory(renderers, 'detail', { frame }) };
export const Narrow = { render: () => childConversationStory(renderers, 'working', { frame, width: 390 }) };
export const Dark = { render: () => childConversationStory(renderers, 'working', { frame, dark: true }) };
export const DesktopDocked1000 = { render: () => childConversationStory(renderers, 'detail', { frame, width: 1000 }) };
export const DesktopModal520 = { render: () => childConversationStory(renderers, 'detail', { frame, width: 520 }) };
export const SimultaneousDualWindowSheets = {
  render: () => childConversationStory(renderers, 'detail', { frame, width: 520, dual: true }),
};
export const DesktopUnfocusedLocked = {
  render: () =>
    childConversationStory(renderers, 'working', {
      width: 520,
      frame: (children) => <DesktopConversationFrame focused={false}>{children}</DesktopConversationFrame>,
    }),
};

// The preview preset fixes the outer page to light. Pin the inner story theme for matched captures.
export const DesktopDocked1000Dark = {
  render: () => childConversationStory(renderers, 'detail', { frame, width: 1000, dark: true }),
};
export const DesktopModal520Dark = {
  render: () => childConversationStory(renderers, 'detail', { frame, width: 520, dark: true }),
};
export const SimultaneousDualWindowSheetsDark = {
  render: () => childConversationStory(renderers, 'detail', { frame, width: 520, dual: true, dark: true }),
};
