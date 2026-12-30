import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { AgentAvatar, agentInitials } from '../../src/components/AgentAvatar';

describe('AgentAvatar', () => {
  it('takes one initial from a first name and two from a hyphenated agent', () => {
    expect(agentInitials('Faris')).toBe('F');
    expect(agentInitials('po-developer')).toBe('PD');
    expect(agentInitials('Mira (Sales)')).toBe('MS');
    expect(agentInitials('reviewer')).toBe('R');
  });

  it('keeps one tint per seed and names its state to assistive tech', () => {
    const a = renderToStaticMarkup(<AgentAvatar name="Faris" seed="faris-c-6" state="running" />);
    const b = renderToStaticMarkup(<AgentAvatar name="Faris" seed="faris-c-6" state="done" />);
    expect(a.match(/bg-po-tint-\w+/u)?.[0]).toBe(b.match(/bg-po-tint-\w+/u)?.[0]);
    expect(a).toContain('aria-label="Faris, running"');
  });

  it('keeps a normal face round and neutral with no mark', () => {
    const html = renderToStaticMarkup(<AgentAvatar name="Faris" />);
    expect(html).toContain('rounded-full');
    expect(html).toContain('data-shape="circle"');
    expect(html).not.toContain('assistant-mark');
    expect(html).toContain('aria-label="Faris"');
  });

  it('draws an assistant as a jade circle with a sparkles mark', () => {
    const big = renderToStaticMarkup(<AgentAvatar name="Faris" assistant size="xl" />);
    expect(big).toContain('size-11');
    expect(big).toContain('rounded-full');
    expect(big).toContain('bg-po-tint-green');
    expect(big).toContain('ring-po-edge-green');
    expect(big).toContain('data-kind="assistant"');
    expect(big).toContain('aria-label="Faris, assistant"');
    expect(renderToStaticMarkup(<AgentAvatar name="Faris" assistant size="md" />)).toContain('rounded-full');
  });

  it('rings a coordinator in the selected colour with a people mark', () => {
    const html = renderToStaticMarkup(<AgentAvatar name="Faris" coordinator size="lg" />);
    expect(html).toContain('size-10');
    expect(html).toContain('ring-po-selected');
    expect(html).toContain('data-kind="coordinator"');
    expect(html).toContain('aria-label="Faris, coordinator assistant"');
  });

  it('shows a hollow yellow dot for a dormant assistant in place of its state', () => {
    const html = renderToStaticMarkup(<AgentAvatar name="Faris" assistant dormant state="running" />);
    expect(html).toContain('agent-avatar-dormant');
    expect(html).toContain('ring-po-yellow');
    expect(html).toContain('aria-label="Faris, assistant, dormant"');
  });
});
