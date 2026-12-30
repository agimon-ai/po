import { defineFill, type WebPluginSlotProps } from '@agimon-ai/po-core/web';

/**
 * Wraps the default composer: `children` is the original, so this decorates rather than replaces
 * it. A thin neon line sweeps across the room above the composer, never over it.
 */
function ComposerFrame({ children }: WebPluginSlotProps) {
  return (
    <div data-testid="customisation-composer-frame" className="relative">
      <div aria-hidden className="pointer-events-none absolute inset-x-10 top-2 h-px overflow-hidden bg-po-cyan/15">
        <span className="po-test-scan absolute inset-y-0 w-1/3 bg-gradient-to-r from-transparent via-po-cyan to-transparent" />
      </div>
      {children}
    </div>
  );
}

export default defineFill({ component: ComposerFrame });
