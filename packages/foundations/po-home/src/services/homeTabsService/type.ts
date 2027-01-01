import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type {
  AddTabInput,
  HomeWidgetContent,
  PutWidgetInput,
  RemoveWidgetInput,
  UpdateTabInput,
} from '../../schemas/homeTabs';

export interface HomeWidget {
  id: string;
  title: string;
  column: 'main' | 'side';
  content: HomeWidgetContent;
  sessionId: string;
  updatedAt: number;
}

export interface HomeTab {
  id: string;
  title: string;
  requestedBy: 'person' | 'assistant';
  createdAt: number;
  widgets: HomeWidget[];
}

export interface HomeTabsService {
  list(): Promise<HomeTab[]>;
  addTab(input: AddTabInput): Promise<void>;
  updateTab(input: UpdateTabInput): Promise<void>;
  putWidget(sessionId: string, input: PutWidgetInput): Promise<void>;
  removeWidget(input: RemoveWidgetInput): Promise<void>;
  /** `approvedSeen` is the fingerprint a person approved. Without it only a tab no person asked for is removed. */
  removeTab(tabId: string, approvedSeen?: string): Promise<void>;
  onChanged(listener: () => void): () => void;
}

export const PO_HOME_TABS_CONTRACT = defineServiceContract<HomeTabsService>()('po/home-tabs', {
  scope: 'host',
  description: 'Read and change the Home tabs and widgets that assistants fill.',
});
