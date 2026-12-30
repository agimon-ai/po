import { childConversationStory } from '@agimon-ai/po-web-dashboard/testing';

import { renderers } from './AdvancedDashboard';
export default { title: 'Templates/Advanced/Child conversation', tags: ['style-system', 'mockup'] };
export const Playground = { render: () => childConversationStory(renderers, 'working') };
export const TeamWorking = { render: () => childConversationStory(renderers, 'working') };
export const TeamReadOnlyViewer = { render: () => childConversationStory(renderers, 'viewer') };
export const WorkflowStepEmbedded = { render: () => childConversationStory(renderers, 'workflow') };
export const DynamicReadOnly = { render: () => childConversationStory(renderers, 'dynamic') };
export const ToolDetail = { render: () => childConversationStory(renderers, 'detail') };
export const Narrow = { render: () => childConversationStory(renderers, 'working', { width: 390 }) };
export const Dark = { render: () => childConversationStory(renderers, 'working', { dark: true }) };
