import { describe, expect, it, vi } from 'vitest';

import type { WebPluginSlotProps } from '../../src/web/types/webPluginSlotProps';

type CreateProps = Pick<WebPluginSlotProps, 'createAssistant'>;

const launch = (props: CreateProps, profile: string) => props.createAssistant?.(profile);

describe('createAssistant slot prop', () => {
  it('calls createAssistant when a host wires it', () => {
    const createAssistant = vi.fn();
    launch({ createAssistant }, 'researcher');
    expect(createAssistant).toHaveBeenCalledWith('researcher');
  });

  it('stays inert in hosts that do not wire it', () => {
    expect(launch({}, 'researcher')).toBeUndefined();
  });
});
