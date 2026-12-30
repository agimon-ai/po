/*
 * Plain CSF objects; see Badge.stories.tsx for why Storybook's types are not
 * imported. `Playground` is the story the Po style-system extension renders
 * by default. The art is the Po web client's, served there at /mascot/.
 */
import { CtaCard } from './CtaCard';

const meta = {
  title: 'Components/CtaCard',
  component: CtaCard,
  tags: ['style-system'],
};

export default meta;

const noop = () => {};
const art = (name: string) => new URL(`../../../../clients/po-web/src/web/public/mascot/${name}`, import.meta.url).href;

export const Playground = {
  render: () => (
    <div className="flex max-w-[640px] flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">provider</span>
        <CtaCard
          artwork={art('cta-provider.png')}
          title="Po needs a provider"
          description="Pick the AI that does the thinking. Po handles the rest."
          action="Connect provider"
          onAction={noop}
        />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">sign in</span>
        <CtaCard
          artwork={art('cta-sign-in.png')}
          title="Your cloud sessions, here too"
          description="Sign in to Po Cloud. Sessions on this computer stay as they are."
          action="Sign in with Po"
          onAction={noop}
        />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">loading, no art</span>
        <CtaCard
          title="Your cloud sessions, here too"
          description="Sign in to Po Cloud. Sessions on this computer stay as they are."
          action="Sign in with Po"
          loading
          onAction={noop}
        />
      </div>
    </div>
  ),
};

export const Narrow = {
  render: () => (
    <div className="flex w-[360px] flex-col gap-6 bg-po-bg p-4">
      <CtaCard
        artwork={art('cta-provider.png')}
        title="Po needs a provider"
        description="Pick the AI that does the thinking. Po handles the rest."
        action="Connect provider"
        onAction={noop}
      />
    </div>
  ),
};
