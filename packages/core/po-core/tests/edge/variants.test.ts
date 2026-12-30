import { dirWhich } from './fixtures/dir';
import { which } from './fixtures/x';

describe('edge variant resolution', () => {
  it('picks x.edge.ts and dir/index.edge.ts', () => {
    expect(`${which}/${dirWhich}`).toBe('edge/edge');
  });
});
