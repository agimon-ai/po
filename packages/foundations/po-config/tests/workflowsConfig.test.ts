import { describe, expect, it } from 'vitest';

import { mergePoConfigs, parsePoConfig } from '../src/services/configPolicy';

describe('workflows config', () => {
  it('reads workflows.recovery.checkEdits and rejects anything else', () => {
    expect(parsePoConfig('workflows:\n  recovery:\n    checkEdits: false\n', 'g.yaml').workflows).toEqual({
      recovery: { checkEdits: false },
    });
    expect(parsePoConfig('workflows: {}\n', 'g.yaml').workflows).toEqual({});
    expect(parsePoConfig('projectTrust: ask\n', 'g.yaml').workflows).toBeUndefined();
    expect(parsePoConfig('workflows:\n  recovery:\n    checkEdits: "true"\n', 'g.yaml').workflows?.recovery).toEqual({
      checkEdits: true,
    });
    expect(() => parsePoConfig('workflows:\n  recovery:\n    checkEdits: "no"\n', 'g.yaml')).toThrow(/true or false/);
    expect(() => parsePoConfig('workflows:\n  recovery:\n    adopt: true\n', 'g.yaml')).toThrow(/workflows.recovery/);
    expect(() => parsePoConfig('workflows:\n  other: true\n', 'g.yaml')).toThrow(/workflows/);
  });

  it('lets a repository value, false included, win over the host and inherit it when unset', () => {
    const host = parsePoConfig('workflows:\n  recovery:\n    checkEdits: true\n', 'g.yaml');
    const off = parsePoConfig('workflows:\n  recovery:\n    checkEdits: false\n', 'r.yaml');
    expect(mergePoConfigs(host, off).workflows?.recovery?.checkEdits).toBe(false);
    expect(mergePoConfigs(off, parsePoConfig('workflows: {}\n', 'r.yaml')).workflows?.recovery?.checkEdits).toBe(false);
    expect(mergePoConfigs(parsePoConfig('', 'g.yaml'), parsePoConfig('', 'r.yaml')).workflows).toBeUndefined();
  });
});
