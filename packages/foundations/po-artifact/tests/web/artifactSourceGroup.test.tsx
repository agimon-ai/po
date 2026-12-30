import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ArtifactSourceGroup } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ArtifactSourceParts';

describe('artifact source Group', () => {
  it('draws the badge beside the title', () => {
    const html = renderToStaticMarkup(
      <ArtifactSourceGroup title="Ship the report" meta="2 files" badge={<span data-badge="status">Running</span>}>
        {null}
      </ArtifactSourceGroup>,
    );
    expect(html).toContain('Ship the report');
    expect(html).toContain('<span data-badge="status">Running</span>');
    expect(html.indexOf('Ship the report')).toBeLessThan(html.indexOf('Running'));
  });

  it('draws no badge slot when none is given', () => {
    expect(renderToStaticMarkup(<ArtifactSourceGroup title="Plans">{null}</ArtifactSourceGroup>)).not.toContain(
      'self-center',
    );
  });
});
