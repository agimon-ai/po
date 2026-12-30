import { BoundaryResolver } from '../../src/services/boundaryResolver';
import { createReviewState } from '../../src/services/reviewState';
import { testPath } from '../testPath';

describe('workspace lint compilation', () => {
  it('shares only immutable syntax, not the checkout or import policy', () => {
    const first = createReviewState().engine!;
    const other = createReviewState().engine!;
    const pattern = 'src/{name}/**';
    const plan = first.boundary(pattern);
    expect(first.boundary(pattern)).toBe(plan);
    expect(Object.isFrozen(plan)).toBe(true);
    expect(other.boundary(pattern)).not.toBe(plan);
    const a = new BoundaryResolver(testPath, first);
    const b = new BoundaryResolver(testPath, first);
    const rule = { name: 'service', pattern, allowedImports: ['lib/{name}'] };
    expect(a.resolve('/a/src/foo/x.ts', [rule], '/a')?.allowedImports).toEqual(['lib/foo']);
    expect(b.resolve('/b/src/bar/x.ts', [{ ...rule, allowedImports: [] }], '/b')?.allowedImports).toEqual([]);
    expect(a.resolve('/a/src/foo/x.ts', [rule], '/a')?.allowedImports).toEqual(['lib/foo']);
  });
  it('merges fresh rule maps on every call even for identical roots', () => {
    const { merger } = createReviewState().engine!;
    merger.merge([], [], '/repo').rules.set('only-a', 'error');
    expect(merger.merge([], [], '/repo').rules.size).toBe(0);
  });
});
