import { describe, expect, it } from 'vitest';

import { definePromptTemplate } from '../src/exports/inputTemplate';

describe('restricted Liquid prompt templates', () => {
  it('renders synchronously without interpreting inserted text or retaining previous values', () => {
    const render = definePromptTemplate('{{tool}}: {{ count }}/{{ ready }}', ['tool', 'count', 'ready']);
    const tool = '{{ env.USER }}${secret.KEY}{% include "file" %}';
    expect(render({ tool, count: 0, ready: false })).toBe(`${tool}: 0/false`);
    expect(render({ tool: '读', count: 1, ready: true })).toBe('读: 1/true');
    expect(definePromptTemplate('plain', [])({})).toBe('plain');
  });

  it.each([
    '{% include "file" %}',
    '{{ tool | upcase }}',
    '{{ tool.name }}',
    '{{ tool[0] }}',
    '{{ unknown }}',
    '{{ env.USER }}',
    '${secret.KEY}',
    '{{ tool',
    '{{ tool }}'.repeat(17),
    '界'.repeat(22_000),
  ])('rejects unsupported or oversized source at definition time (%#)', (source) => {
    expect(() => definePromptTemplate(source, ['tool'])).toThrow();
  });

  it('requires declared own scalar values and bounds repeated substitutions in UTF-8 bytes', () => {
    expect(() => definePromptTemplate('{{ constructor }}', ['constructor'])).toThrow();
    const render = definePromptTemplate('{{ tool }}{{ tool }}', ['tool']);
    expect(() => render(Object.create({ tool: 'inherited' }))).toThrow();
    expect(() => render({ tool: Infinity })).toThrow();
    expect(() => render({ tool: '界'.repeat(11_000) })).toThrow();
    // @ts-expect-error Objects are not prompt scalars.
    expect(() => render({ tool: {} })).toThrow();
    // @ts-expect-error All declared names are required.
    expect(() => render({})).toThrow();
  });
});
