/*
 * Plain CSF fixtures (see Badge.stories.tsx). Frames are fixed at 196px desktop
 * and 168px phone in every state, so design checks compare against those heights.
 */
import { type AttachmentCard, AttachmentCardStack } from './AttachmentCardStack';

const meta = {
  title: 'Components/AttachmentCardStack',
  component: AttachmentCardStack,
  tags: ['style-system', 'mockup'],
};

export default meta;

const noop = () => {};

const READY: AttachmentCard[] = [
  { id: 'img', kind: 'image', title: 'screenshot.png', subtitle: '1280 x 720', onOpen: noop },
  { id: 'file', kind: 'file', title: 'report.pdf', subtitle: '2.4 MB', onOpen: noop },
  { id: 'paste', kind: 'pasted-text', title: 'Pasted text', subtitle: '42 lines', onOpen: noop },
  { id: 'art', kind: 'mention', mentionTarget: 'artifact', title: 'plan.md', subtitle: '@artifact', onOpen: noop },
  { id: 'space', kind: 'mention', mentionTarget: 'space', title: 'design-review', subtitle: '@space', onOpen: noop },
  {
    id: 'ctx',
    kind: 'context',
    title: 'Author annotations',
    render: () => <p className="text-sm text-po-text">3 notes on intro.md</p>,
  },
];

const STATES: { name: string; cards: AttachmentCard[] }[] = [
  { name: 'ready', cards: READY },
  { name: 'loading', cards: [{ id: 'l', kind: 'image', title: 'photo.jpg', status: 'loading' }] },
  { name: 'error', cards: [{ id: 'e', kind: 'file', title: 'notes.txt', status: 'error', onRetry: noop }] },
  { name: 'expired', cards: [{ id: 'x', kind: 'image', title: 'old.png', status: 'expired' }] },
];

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      {STATES.map(({ name, cards }) => (
        <div key={name} className="flex flex-col gap-2">
          <span className="text-2xs text-po-dim uppercase tracking-widest">{name} (196px)</span>
          <AttachmentCardStack cards={cards} />
        </div>
      ))}
    </div>
  ),
};

export const Phone = {
  render: () => (
    <div className="flex w-[375px] flex-col gap-6 bg-po-bg p-4">
      {STATES.map(({ name, cards }) => (
        <div key={name} className="flex flex-col gap-2">
          <span className="text-2xs text-po-dim uppercase tracking-widest">{name} (168px)</span>
          <AttachmentCardStack cards={cards} className="h-[168px]" />
        </div>
      ))}
    </div>
  ),
};
