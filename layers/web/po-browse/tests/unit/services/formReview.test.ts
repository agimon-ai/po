import { runWithOwner } from '@agimon-ai/po-browse-tool';
import { describe, expect, it, vi } from 'vitest';

import { formOperation, resultingText } from '../../../src/services/formReview';
import type { FormInput, InspectedField } from '../../../src/services/formReview/type';

function field(overrides: Partial<InspectedField['field']> = {}, value: string | null = ''): InspectedField {
  return {
    tagName: 'textarea',
    role: 'textbox',
    placeholder: null,
    value,
    rect: { x: 10, y: 20, width: 300, height: 80 },
    field: {
      inputType: null,
      contentEditable: false,
      name: 'body',
      labelText: 'Comment',
      hintText: null,
      frameOrigin: 'https://example.com',
      editableText: null,
      selection: null,
      outline: null,
      topRect: { x: 10, y: 20, width: 300, height: 80 },
      ...overrides,
    },
  };
}

function input(overrides: Partial<FormInput> = {}): FormInput {
  return {
    action: 'fill',
    value: 'hello',
    pageUrl: 'https://example.com/posts/new?draft=1',
    signal: new AbortController().signal,
    inspect: async () => field(),
    screenshot: async () => ({ data: 'aW1n', mimeType: 'image/jpeg' }),
    pageScreenshot: async () => ({ data: 'cGFnZQ', mimeType: 'image/jpeg' }),
    evidence: async () => ({ artifacts: [], unavailable: false }),
    ...overrides,
  };
}

describe('resultingText', () => {
  it('replaces the text for fill', () => {
    expect(resultingText('fill', field({}, 'old'), 'new')).toBe('new');
  });

  it('inserts at the selection for type', () => {
    expect(resultingText('type', field({ selection: { start: 2, end: 4 } }, 'abcdef'), 'XY')).toBe('abXYef');
  });

  it('appends when there is no caret', () => {
    expect(resultingText('type', field({}, 'abc'), 'd')).toBe('abcd');
  });

  it('reads contenteditable text', () => {
    const rich = field({ contentEditable: true, editableText: 'Hi ', selection: null }, null);
    expect(resultingText('type', rich, 'there')).toBe('Hi there');
  });
});

describe('formOperation', () => {
  it.each(['ephemeral', 'record'] as const)('cannot capture or save review evidence for Live %s', async (retention) => {
    const capture = vi.fn();
    const op = await runWithOwner(
      'po-live',
      () => formOperation(input({ screenshot: capture, pageScreenshot: capture, evidence: capture })),
      undefined,
      undefined,
      undefined,
      retention,
    );
    expect(await op!.capture!()).toBeUndefined();
    expect(await op!.evidence!()).toEqual({ artifacts: [], unavailable: true });
    expect(capture).not.toHaveBeenCalled();
  });
  it('carries the literal value, origin, pathname and field facts', async () => {
    const operation = await formOperation(input({ value: '{{ secrets.TOKEN }}' }));
    expect(operation).toMatchObject({
      name: 'browser.fill',
      args: ['{{ secrets.TOKEN }}'],
      facts: {
        action: 'fill',
        origin: 'https://example.com',
        path: '/posts/new',
        'field.kind': 'textarea',
        'field.label': 'Comment',
        'field.name': 'body',
        'field.role': 'textbox',
      },
      content: { text: '{{ secrets.TOKEN }}' },
    });
  });

  it('keeps a disappearing hint through recheck, capture and a later fill on the same path', async () => {
    const fieldHints = new Map<string, string>();
    const inspect = vi.fn(async () => field({ hintText: 'What is happening?!' }));
    const operation = (await formOperation(input({ inspect, fieldHints })))!;
    expect(operation.facts?.['field.placeholder']).toBe('What is happening?!');
    inspect.mockResolvedValue(field({}));
    expect(await operation.recheck!(true)).toBe(true);
    inspect.mockResolvedValue(field({}, 'hello'));
    expect(await operation.recheck!(true)).toBe(false);
    expect((await operation.capture!())?.facts?.['field.placeholder']).toBe('What is happening?!');
    const later = await formOperation(
      input({ inspect, fieldHints, pageUrl: 'https://example.com/posts/new?draft=2#body' }),
    );
    expect(later?.facts?.['field.placeholder']).toBe('What is happening?!');
    const elsewhere = await formOperation(input({ inspect, fieldHints, pageUrl: 'https://example.com/other' }));
    expect(elsewhere?.facts).not.toHaveProperty('field.placeholder');
    inspect.mockResolvedValue(field({ name: 'another' }));
    expect((await formOperation(input({ inspect, fieldHints })))?.facts).not.toHaveProperty('field.placeholder');
    inspect.mockResolvedValue(field({ frameOrigin: 'https://other.example' }));
    expect((await formOperation(input({ inspect, fieldHints })))?.facts).not.toHaveProperty('field.placeholder');
  });

  it('does not reuse a framed field hint on a different embedding page path', async () => {
    const fieldHints = new Map<string, string>();
    const target = field({ frameOrigin: 'https://editor.example', hintText: 'Reply' });
    await formOperation(input({ fieldHints, inspect: async () => target }));
    target.field.hintText = null;
    expect(
      (await formOperation(input({ fieldHints, inspect: async () => target, pageUrl: 'https://example.com/other' })))
        ?.facts,
    ).not.toHaveProperty('field.placeholder');
  });

  it('prefers real placeholders, bounds hints and never shares hint memory by default', async () => {
    const target = { ...field({ hintText: 'h'.repeat(250) }), placeholder: 'Actual placeholder' };
    expect((await formOperation(input({ inspect: async () => target })))?.facts?.['field.placeholder']).toBe(
      'Actual placeholder',
    );
    target.placeholder = '';
    expect((await formOperation(input({ inspect: async () => target })))?.facts?.['field.placeholder']).toBe(
      'h'.repeat(200),
    );
    expect((await formOperation(input()))?.facts).not.toHaveProperty('field.placeholder');
  });

  it('bounds session hint memory and separates anonymous fields by position', async () => {
    const fieldHints = new Map<string, string>();
    for (let i = 0; i < 101; i++)
      await formOperation(
        input({ fieldHints, inspect: async () => field({ name: `field-${i}`, hintText: `Hint ${i}` }) }),
      );
    expect(fieldHints.size).toBe(100);
    expect(
      (await formOperation(input({ fieldHints, inspect: async () => field({ name: 'field-0' }) })))?.facts,
    ).not.toHaveProperty('field.placeholder');
    const anonymous = field({ name: null, labelText: null, hintText: 'Reply' });
    await formOperation(input({ fieldHints, inspect: async () => anonymous }));
    anonymous.field.hintText = null;
    anonymous.rect = { ...anonymous.rect!, y: 300 };
    expect((await formOperation(input({ fieldHints, inspect: async () => anonymous })))?.facts).not.toHaveProperty(
      'field.placeholder',
    );
  });

  it('skips password fields, unreadable targets and non-text inputs', async () => {
    for (const target of [
      { ...field({ inputType: 'password' }), tagName: 'input' },
      { ...field({ inputType: 'number' }), tagName: 'input' },
      undefined,
    ])
      expect(await formOperation(input({ inspect: async () => target }))).toBeUndefined();
  });

  it('tracks observed value ABA and refuses caret drift even for equivalent insertion output', async () => {
    const inspect = vi.fn(async () => field({}, 'first'));
    const fill = (await formOperation(input({ inspect })))!;
    inspect.mockResolvedValue(field({}, 'someone else'));
    expect(await fill.recheck!(true)).toBe(false);
    inspect.mockResolvedValue(field({}, 'first'));
    expect(await fill.recheck!(true)).toBe(false);
    inspect.mockResolvedValue(field({ selection: { start: 0, end: 0 } }, 'aaa'));
    const type = (await formOperation(input({ inspect, action: 'type', value: 'a' })))!;
    inspect.mockResolvedValue(field({ selection: { start: 1, end: 1 } }, 'aaa'));
    expect(await type.recheck!(true)).toBe(false);
  });

  it('rechecks the field, and the resulting text only when exact', async () => {
    const inspect = vi.fn(async () => field({}, 'hello'));
    const operation = (await formOperation(input({ action: 'type', value: '!', inspect })))!;
    inspect.mockResolvedValue(field({}, 'hello there'));
    expect(await operation.recheck!(false)).toBe(true);
    expect(await operation.recheck!(true)).toBe(false);
    inspect.mockResolvedValue(field({ name: 'other' }, 'hello'));
    expect(await operation.recheck!(false)).toBe(false);
  });

  it('captures the rendered field with its page, and says why a screenshot is missing', async () => {
    const rich = field({ contentEditable: true, editableText: 'Body', outline: 'paragraph: Body' }, null);
    const shot = await (await formOperation(input({ inspect: async () => rich })))!.capture!();
    expect(shot).toMatchObject({
      facts: { 'field.kind': 'richtext' },
      content: {
        text: 'Body',
        structure: 'paragraph: Body',
        images: [
          { data: 'aW1n', mimeType: 'image/jpeg' },
          { data: 'cGFnZQ', mimeType: 'image/jpeg' },
        ],
      },
    });
    expect(shot?.missing).toBeUndefined();
    const pageOnly = await (await formOperation(
      input({
        screenshot: async () => {
          throw new Error('the field is inside a cross-origin frame');
        },
      }),
    ))!.capture!();
    expect(pageOnly?.content.images).toEqual([{ data: 'cGFnZQ', mimeType: 'image/jpeg' }]);
    expect(pageOnly?.missing).toBe('field: the field is inside a cross-origin frame');
    const blind = await (await formOperation(
      input({
        screenshot: async () => {
          throw new Error('locked');
        },
        pageScreenshot: async () => {
          throw new Error('locked');
        },
      }),
    ))!.capture!();
    expect(blind?.content.images).toBeUndefined();
    expect(blind?.missing).toBe('field: locked; page: locked');
  });
});
