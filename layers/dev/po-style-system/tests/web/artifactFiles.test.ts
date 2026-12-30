import { describe, expect, it } from 'vitest';

import { renderFile } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactFiles';
import { renderArtifactName } from '../../src/services/renderImages';

describe('renderFile', () => {
  it('pairs the light and dark render of one story', () => {
    const light = renderFile('artifacts-sourcesface-closed-1a2b3c4d.png');
    const dark = renderFile('artifacts-sourcesface-closed-dark-5e6f7a8b.png');
    expect(light).toEqual({
      story: 'artifacts-sourcesface-closed',
      title: 'Artifacts sourcesface closed',
      dark: false,
    });
    expect(dark).toEqual({ ...light, dark: true });
  });

  it('reads the names renderArtifactName writes', () => {
    const id = '5e6f7a8b-0000-4000-8000-000000000000';
    const name = renderArtifactName(
      { componentName: 'Components/Button', storyName: 'Primary', appPath: 'app', darkMode: true },
      id,
    );
    expect(renderFile(name)).toEqual({
      story: 'components-button-primary',
      title: 'Components button primary',
      dark: true,
    });
    expect(renderFile(renderArtifactName({ componentName: '', appPath: 'app' }, id))).toMatchObject({
      title: 'Render',
      dark: false,
    });
  });
});
