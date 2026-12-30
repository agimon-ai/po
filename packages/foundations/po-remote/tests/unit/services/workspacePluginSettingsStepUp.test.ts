import { expect, it } from 'vitest';

import { stepUpActionFor } from '../../../src/services/webauthnPolicy';

const host = '/api/plugins/plugin-settings';
const base = '/api/workspaces/alpha/plugins/plugin-settings';

it('requires settings.write to answer an objective decision, and not to read them', () => {
  const decisions = '/api/plugins/objectives/decisions';
  expect(stepUpActionFor('POST', decisions + '/d%2F1')).toBe('settings.write');
  expect(stepUpActionFor('GET', decisions)).toBeUndefined();
  const view = '/api/plugins/objectives/views/sales%2Flead/week';
  expect(stepUpActionFor('POST', view + '/corrections')).toBe('settings.write');
  expect(stepUpActionFor('GET', view)).toBeUndefined();
});

it.each([
  ['POST', 'toggle'],
  ['POST', 'update'],
  ['POST', 'domains'],
  ['DELETE', 'domains'],
  ['POST', 'domain-plugins'],
  ['DELETE', 'domain-plugins'],
])('requires settings.write for workspace plugin-settings %s %s', (method, route) => {
  expect(stepUpActionFor(method, host + '/' + route)).toBe('settings.write');
  expect(stepUpActionFor(method, base + '/' + route)).toBe('settings.write');
});

it('does not prompt for a workspace plugin settings read', () => {
  expect(stepUpActionFor('GET', base + '/view')).toBeUndefined();
});

it('gates host installation and deletion but not read-only archive inspection', () => {
  expect(stepUpActionFor('POST', host + '/uploads')).toBe('settings.write');
  expect(stepUpActionFor('DELETE', host + '/plugins')).toBe('settings.write');
  expect(stepUpActionFor('POST', host + '/uploads/preview')).toBeUndefined();
});
