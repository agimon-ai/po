import { browserTransport } from '@agimon-ai/po-web-security/browser';

export const webPlugin = {
  id: 'security-singleton-probe',
  start() {
    browserTransport.active();
  },
};
