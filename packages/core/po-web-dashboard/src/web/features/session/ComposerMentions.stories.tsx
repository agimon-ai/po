import { CollaborationComposer } from './CollaborationComposer.fixture.tsx';
const meta = { title: 'Web/Session/ComposerMentions', tags: ['style-system', 'mockup'] };
export default meta;
export const Playground = { render: () => <CollaborationComposer mode="mentions" /> };
export const ProtectedQuote = { render: () => <CollaborationComposer mode="quote" dark /> };
