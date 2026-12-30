import type { WebTemplateRail } from '@agimon-ai/po-core/web';
import type { ReactNode } from 'react';

/** Private composition details of this dashboard, not a host template contract. */
export interface LayoutProps {
  view: 'conversation' | 'panel' | 'settings' | 'welcome';
  slots: {
    header: (options: WebTemplateHeaderOptions) => ReactNode;
    notices: ReactNode;
    content: ReactNode;
    composer: ReactNode;
    controls: ReactNode;
    activity: ReactNode;
  };
  rail: WebTemplateRail;
  navigationOpen: boolean;
  desktopActivityOpen: boolean;
  mobileActivityOpen: boolean;
  onNavigationOpenChange: (open: boolean) => void;
  onDesktopActivityOpenChange: (open: boolean) => void;
  onMobileActivityOpenChange: (open: boolean) => void;
}

/** A drawer-based template keeps the corresponding header controls visible on desktop too. */
export interface WebTemplateHeaderOptions {
  navigationToggle: 'mobile' | 'always';
  activityToggle: 'mobile' | 'always';
}
