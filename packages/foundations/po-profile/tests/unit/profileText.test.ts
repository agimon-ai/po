import type { AgentProfile } from '@agimon-ai/po-config/profiles';
import { translateMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it } from 'vitest';

import {
  PROFILE_STATUS_KEY,
  profileDescription,
  profileItems,
  profileStatus,
  profileSummary,
  profileTitle,
} from '../../src/services/profileText';

const marketing: AgentProfile = {
  name: 'marketing-agiflow',
  persona: 'agents/agiflow/mara-voss',
  personaRoot: '/repo',
  env: { BRAND: 'agiflow' },
};

const product: AgentProfile = {
  name: 'product-agiflow',
  persona: 'agents/agiflow/vuong-ngo',
  personaRoot: '/repo',
  env: {},
};

describe('profile picker text', () => {
  it('describes the persona and its environment keys', () => {
    expect(profileItems([marketing, product])).toEqual([
      { value: '', label: 'None' },
      {
        value: 'marketing-agiflow',
        label: 'marketing-agiflow',
        description: 'agents/agiflow/mara-voss (env: BRAND)',
      },
      {
        value: 'product-agiflow',
        label: 'product-agiflow',
        description: 'agents/agiflow/vuong-ngo',
      },
    ]);
    expect(profileDescription(product)).toBe('agents/agiflow/vuong-ngo');
  });

  it('labels a profile by its display name and describes its role, contact and avatar', () => {
    const anouk: AgentProfile = {
      ...product,
      name: 'alex',
      persona: 'directory:alex',
      identity: {
        name: 'Alex Rivera',
        role: 'Video & visual concepts',
        contact: 'alex@example.com',
        icon: 'data:image/png;base64,AA==',
      },
    };
    expect(profileItems([anouk])[1]).toEqual({
      value: 'alex',
      label: 'Alex Rivera',
      description: 'Video & visual concepts · alex@example.com',
      icon: 'data:image/png;base64,AA==',
    });
  });

  it('keeps labels unique when display names collide', () => {
    const first: AgentProfile = { ...product, name: 'kit', identity: { name: 'Kit' } };
    const second: AgentProfile = { ...product, name: 'kit-2', identity: { name: 'Kit' } };
    const none: AgentProfile = { ...product, name: 'quiet', identity: { name: 'None' } };
    expect(profileItems([first, second, none]).map(({ label }) => label)).toEqual([
      'None',
      'Kit (kit)',
      'Kit (kit-2)',
      'None (quiet)',
    ]);
  });

  it('summarizes an already loaded profile', () => {
    const summary = profileSummary(marketing);
    expect(summary).toContain('Persona: agents/agiflow/mara-voss');
    expect(summary).toContain('Env: BRAND');
    expect(summary).toContain('Already loaded.');
    expect(profileSummary(product)).toContain('Env: (none)');
  });

  it('names the current profile in the picker title', () => {
    expect(profileTitle('marketing-agiflow')).toBe('Profile (current: marketing-agiflow)');
    expect(profileTitle(undefined)).toBe('Profile (current: None)');
  });
});

describe('profile axis status', () => {
  it('publishes the active profile name, even when its catalogue is gone', () => {
    expect(profileStatus('marketing-agiflow', true)).toBe('marketing-agiflow');
    expect(profileStatus('marketing-agiflow', false)).toBe('marketing-agiflow');
  });

  it('publishes empty while profiles exist with none active', () => {
    expect(profileStatus(undefined, true)).toBe('');
  });

  it('withholds the status when there is nothing to select', () => {
    expect(profileStatus(undefined, false)).toBeUndefined();
    expect(profileStatus('', false)).toBeUndefined();
    expect(PROFILE_STATUS_KEY).toBe('po-profile');
  });
});

it('localizes the picker without changing IDs or names and keeps translated None unique', () => {
  const profile = { ...product, name: 'quiet', identity: { name: '无' } };
  for (const locale of [undefined, 'zh-CN', 'en']) {
    const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
      translateMessage(
        { 'zh-CN': { 'profile.ui.none': '无', 'profile.command.title': '配置档案（当前：{profile}）' } },
        locale,
        key,
        fallback,
        vars,
      );
    expect(profileTitle(undefined, t)).toBe(locale === 'zh-CN' ? '配置档案（当前：无）' : 'Profile (current: None)');
    expect(profileItems([profile], t)).toEqual([
      { value: '', label: locale === 'zh-CN' ? '无' : 'None' },
      { value: 'quiet', label: locale === 'zh-CN' ? '无 (quiet)' : '无', description: product.persona },
    ]);
  }
});
