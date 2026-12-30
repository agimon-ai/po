import * as Docker from '@alchemy.run/docker';
import * as Alchemy from 'alchemy';
import * as RemovalPolicy from 'alchemy/RemovalPolicy';
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
export const stack = Alchemy.Stack(
  'PoSelfHostDocker',
  { providers: Docker.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const image = yield* Config.schema(
      Schema.String.check(
        Schema.isPattern(/^(?:[a-z0-9][a-z0-9._:/-]*@)?sha256:[a-f0-9]{64}$/, {
          message: 'Use a local sha256 image ID or a registry reference pinned by digest.',
        }),
      ),
      'PO_DOCKER_IMAGE',
    );
    const home = yield* Docker.Volume('PoHome').pipe(RemovalPolicy.retain());
    const workspace = yield* Docker.Volume('PoWorkspace').pipe(RemovalPolicy.retain());
    const network = yield* Docker.Network('PoNetwork');
    const host = yield* Docker.Container('PoHost', {
      image,
      start: true,
      capDrop: ['ALL'],
      noNewPrivileges: true,
      stopTimeout: '30 seconds',
      networks: [{ name: network.name }],
      volumes: [
        { hostPath: home.name, containerPath: '/var/lib/po/home' },
        { hostPath: workspace.name, containerPath: '/workspace' },
      ],
    });
    return { container: host.name, home: home.name, workspace: workspace.name };
  }),
);

export default stack;
