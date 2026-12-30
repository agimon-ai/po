import { describe, expect, it } from 'vitest';

import { defineNativeTemplate, defineWebTemplate } from '../src/extensions/webPlugin';
import { parseNativeTemplate, parseWebTemplate } from '../src/web/schemas/template';
import { formatCollisionAwareShortIds, isReadAuthorized } from '../src/web/types/webPlugin';

describe('child conversation contracts', () => {
  it('requires positive read authority, independently of transport state', () => {
    expect(isReadAuthorized(undefined)).toBe(false);
    for (const authorization of ['interactive', 'read-only', 'cached-authorized', 'denied', 'unknown'] as const) {
      expect(isReadAuthorized({ authorization, connection: 'offline', freshness: 'stale', authGeneration: 'a' })).toBe(
        authorization !== 'denied' && authorization !== 'unknown',
      );
    }
  });

  it('shortens local IDs and extends only colliding prefixes', () => {
    const ids = ['host/run-abcde1z', 'step-abcde2z', 'agent-abcd3z', 'dyn-other', 'wf-x', 'wf-x', 'wf-run-abcd'];
    const labels = formatCollisionAwareShortIds(ids);
    expect(ids.map((id) => labels.get(id))).toEqual(['#abcde1', '#abcde2', '#abcd3', '#othe', '#x', '#x', '#abcd']);
    expect(labels.size).toBe(6);
  });

  it('disambiguates identical local labels deterministically across hosts and kinds', () => {
    const ids = ['b/run-aaaa', 'a/run-aaaa', 'agent-aaaa'];
    const labels = formatCollisionAwareShortIds(ids);
    expect(labels).toEqual(formatCollisionAwareShortIds([...ids].reverse()));
    expect([...labels.values()]).toEqual(['#aaaa·1', '#aaaa·2', '#aaaa·3']);
  });
});

const template = {
  id: 'example-layout',
  label: 'Example',
  description: 'An independently packaged dashboard.',
  contractVersion: 3 as const,
  app: () => null,
};

describe('web templates', () => {
  it('preserves a compatible contribution and accepts path-derived identity', () => {
    expect(parseWebTemplate(template)).toBe(template);
    expect(parseWebTemplate({ ...template, graphics: 'webgl2-v1' })?.graphics).toBe('webgl2-v1');
    expect(parseWebTemplate({ ...template, graphics: 'webgl2-v2' })).toBeUndefined();
    const { id: _id, ...file } = template;
    expect(defineWebTemplate(file)).toBe(file);
  });

  it.each([
    null,
    {},
    { ...template, id: '../layout' },
    { ...template, id: 'x'.repeat(161) },
    { ...template, label: ' ' },
    { ...template, contractVersion: 1, layout: () => null },
    // A v2 app still expects remote access state on the rail.
    { ...template, contractVersion: 2 },
    { ...template, app: 'div' },
    { ...template, app: {} },
  ])('refuses malformed or incompatible metadata without throwing: %j', (value) => {
    expect(parseWebTemplate(value)).toBeUndefined();
  });

  it('accepts React memo and forwardRef component wrappers', () => {
    for (const kind of ['react.memo', 'react.forward_ref']) {
      expect(parseWebTemplate({ ...template, app: { $$typeof: Symbol.for(kind) } })).toBeDefined();
    }
  });

  it('keeps a template whose preview is not a component, without the preview', () => {
    const preview = (): null => null;
    expect(parseWebTemplate({ ...template, preview })?.preview).toBe(preview);
    const parsed = parseWebTemplate({ ...template, preview: 'img.png' });
    expect(parsed?.id).toBe(template.id);
    expect(parsed && 'preview' in parsed).toBe(false);
  });
});

const view = (): null => null;
const nativeTemplate = {
  id: 'example-phone',
  label: 'Example',
  description: 'A phone layout.',
  contractVersion: 2 as const,
  screens: { sessions: view, session: view },
};

describe('native templates', () => {
  it('preserves the optional v2 child screen when valid', () => {
    for (const childConversation of [
      view,
      { $$typeof: Symbol.for('react.memo'), type: view },
      { $$typeof: Symbol.for('react.forward_ref'), render: view },
    ]) {
      const candidate = { ...nativeTemplate, screens: { ...nativeTemplate.screens, childConversation } };
      expect(parseNativeTemplate(candidate)).toBe(candidate);
    }
  });

  it.each([null, 'broken', {}, false])(
    'strips only a malformed child screen without mutating the contribution: %j',
    (childConversation) => {
      const screens = Object.freeze({ ...nativeTemplate.screens, childConversation, future: view });
      const parsed = parseNativeTemplate({ ...nativeTemplate, screens });
      expect(parsed?.screens).toEqual({ ...nativeTemplate.screens, future: view });
      expect(parsed?.screens).not.toHaveProperty('childConversation');
    },
  );
  it('preserves a compatible contribution and accepts path-derived identity', () => {
    expect(parseNativeTemplate(nativeTemplate)).toBe(nativeTemplate);
    const { id: _id, ...file } = nativeTemplate;
    expect(defineNativeTemplate(file)).toBe(file);
  });

  it('ignores screens a newer template adds, so an older app still uses the ones it knows', () => {
    expect(
      parseNativeTemplate({ ...nativeTemplate, screens: { ...nativeTemplate.screens, inbox: 'later' } }),
    ).toBeDefined();
  });

  it.each([
    // A v1 layout, as an older computer serves it: the phone refuses it and keeps its bundled ones.
    { ...nativeTemplate, contractVersion: 1, screens: { sessions: view } },
    { ...nativeTemplate, contractVersion: 1 },
    { ...nativeTemplate, id: 'Bad Id' },
    { ...nativeTemplate, screens: {} },
    // Both screens are required, so one template never pairs with another's other half.
    { ...nativeTemplate, screens: { session: view } },
    { ...nativeTemplate, screens: { sessions: view } },
    { ...nativeTemplate, screens: { sessions: 'View', session: view } },
    { ...nativeTemplate, screens: undefined },
    { ...nativeTemplate, contractVersion: 1, app: () => null },
  ])('refuses malformed or incompatible metadata without throwing: %j', (value) => {
    expect(parseNativeTemplate(value)).toBeUndefined();
  });

  it('does not accept a web template as a native one, or the other way round', () => {
    expect(parseNativeTemplate(template)).toBeUndefined();
    expect(parseWebTemplate(nativeTemplate)).toBeUndefined();
  });
});
