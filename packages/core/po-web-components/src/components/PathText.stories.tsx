/*
 * Plain CSF objects; see Badge.stories.tsx for why Storybook's types are not
 * imported. `Playground` is the story the Po style-system extension renders
 * by default.
 */
import { PathText } from './PathText';

const TEXT =
  'Generated image saved: /tmp/po/sessions/6902a923/imagegen/sunrise.png\nSee https://example.com/a.png or src/relative.ts.';

/** Stories never click; the link only needs a handler to render as a button. */
const noop = () => {};

const meta = {
  title: 'Components/PathText',
  component: PathText,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">no onFileLink, plain text</span>
        <span className="whitespace-pre-wrap break-words text-sm text-po-dim">
          <PathText text={TEXT} />
        </span>
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          absolute paths open, URLs and relative paths stay text
        </span>
        <span className="whitespace-pre-wrap break-words text-sm text-po-dim">
          <PathText text={TEXT} onFileLink={() => noop} />
        </span>
      </div>
    </div>
  ),
};
