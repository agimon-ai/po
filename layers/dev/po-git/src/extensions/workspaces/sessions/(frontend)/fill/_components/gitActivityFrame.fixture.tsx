import { BranchIcon, ChevronRightIcon, Kbd } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

/*
 * Story-only copy of the host dock's group frame (`ActivityGroupView` in
 * po-web-dashboard ActivityDock.tsx), so the Git body is reviewed inside the
 * card, width and rail colour it really gets. A layer cannot import the
 * dashboard, hence the copy.
 * ponytail: mirrored by hand; if the dock frame changes, update this too, or
 * move the frame into po-web-components and use it from both.
 */
export function GitActivityRail({ children }: { children: ReactNode }) {
  return <div className="flex w-[360px] flex-col gap-3 bg-po-rail px-4 py-4">{children}</div>;
}

export function GitActivityGroupFrame({ children }: { children: ReactNode }) {
  return (
    <div className="flex shrink-0 gap-3 rounded-lg border border-po-border-soft px-4 py-4">
      <BranchIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-po-hi" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-left text-base font-semibold text-po-hi">Git</span>
          <Kbd className="bg-po-bg">g w</Kbd>
          <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-po-faint" />
        </span>
        {children}
      </div>
    </div>
  );
}

export function GitActivityStory({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-2xs text-po-dim uppercase tracking-widest">{label}</span>
      <GitActivityRail>
        <GitActivityGroupFrame>{children}</GitActivityGroupFrame>
      </GitActivityRail>
    </div>
  );
}
