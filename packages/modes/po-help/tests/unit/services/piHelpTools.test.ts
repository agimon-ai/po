import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createPoToolSurface, PO_TOOL_SURFACE_CONTRACT } from '@agimon-ai/po-core/toolSurface';
import { describe, expect, it } from 'vitest';

import { createPoHelpService, PO_HELP_CONTRACT } from '../../../src/schemas/helpService';
import { createPiHelpToolGate } from '../../../src/services/piHelpTools';

describe('package-owned Pi Help tools', () => {
  it('fails closed without providers, follows late Help and replacement, and respects other restrictions', async () => {
    const root = await PoServerScope.open('session');
    const gate = createPiHelpToolGate('@fixture/diagnostics', ['diagnostic']);
    let active = ['read', 'diagnostic'];
    const surface = createPoToolSurface({
      generation: 'tools',
      allTools: () => ['read', 'diagnostic'],
      activeTools: () => active,
      setActiveTools: (names) => {
        active = names;
      },
    });
    try {
      const stop = gate.services[0]!(root);
      expect(() => gate.assertActive('diagnostic')).toThrow('inactive');
      await root.bind(PO_TOOL_SURFACE_CONTRACT, surface);
      gate.onStart();
      expect(active).toEqual(['read']);
      const help = createPoHelpService('first');
      const releaseHelp = await root.bind(PO_HELP_CONTRACT, help);
      help.publish({ activation: 'active', skills: [], diagnostics: [] });
      expect(active).toEqual(['read', 'diagnostic']);
      const signal = gate.assertActive('diagnostic');
      expect(surface.inspect()).toEqual([
        {
          source: '@fixture/diagnostics',
          name: 'diagnostic',
          active: true,
          attribution: { kind: 'mode', name: 'help' },
        },
      ]);
      const restriction = surface.register({
        source: 'permissions',
        restrict: (names) => names.filter((name) => name !== 'diagnostic'),
      });
      expect(() => gate.assertActive('diagnostic')).toThrow('restricted');
      restriction.dispose();
      expect(gate.assertActive('diagnostic').aborted).toBe(false);
      expect(() => gate.assertActive('other')).toThrow();
      const cancelled = new AbortController();
      cancelled.abort(new Error('cancelled'));
      expect(() => gate.assertActive('diagnostic', cancelled.signal)).toThrow('cancelled');
      await releaseHelp();
      expect(signal.aborted).toBe(true);
      expect(active).toEqual(['read']);
      expect(() => gate.assertActive('diagnostic')).toThrow('inactive');
      const next = createPoHelpService('replacement');
      await root.bind(PO_HELP_CONTRACT, next);
      expect(active).toEqual(['read']);
      next.publish({ activation: 'degraded', skills: [], diagnostics: [] });
      expect(active).toEqual(['read', 'diagnostic']);
      next.publish({ activation: 'inactive', skills: [], diagnostics: [] });
      expect(active).toEqual(['read']);
      next.dispose();
      help.dispose();
      stop();
    } finally {
      await root.dispose();
      surface.dispose();
    }
    expect(() => gate.assertActive('diagnostic')).toThrow();
  });
});
