import { defineHostStore, defineSessionStore } from '@agimon-ai/po-core/native';

import { createEnvironmentSession } from './environmentSwitch';
export const environment = createEnvironmentSession(defineHostStore, defineSessionStore);
export const { environmentChannel, startEnvironmentRuntime } = environment;
