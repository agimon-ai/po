import { createHeadlessSessionHost } from '@agimon-ai/po-core/testing';
import type { Api, Model, Models } from '@earendil-works/pi-ai';
export declare function openClaudeBridgeHost(root: string, streamSimple: Models['streamSimple'], pressure?: boolean, selected?: Pick<Model<Api>, 'provider' | 'api' | 'id' | 'name' | 'reasoning'>): Promise<{
    runtime: Awaited<ReturnType<typeof createHeadlessSessionHost>>['runtime'];
    setPlan: (active: boolean) => Promise<void>;
    updateTask: (id: number, status: 'pending' | 'in_progress' | 'completed') => Promise<void>;
    state: {
        notice: string;
    };
    removeNotice: () => void;
    dispose: () => Promise<void>;
}>;
