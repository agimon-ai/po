import * as Kubernetes from '@alchemy.run/kubernetes';
import * as Alchemy from 'alchemy';
import * as Config from 'effect/Config';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';

const name = 'po';
const labels = { 'app.kubernetes.io/name': name };
const webPort = 7533;
const mounts = [
  { name: 'home', mountPath: '/var/lib/po/home' },
  { name: 'workspace', mountPath: '/workspace' },
];

export const stack = Alchemy.Stack(
  'PoSelfHostKubernetes',
  { providers: Kubernetes.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const cluster = Kubernetes.KubeConfig({
      path: yield* Config.String('KUBECONFIG'),
      context: yield* Config.String('PO_KUBE_CONTEXT'),
    });
    const namespace = yield* Config.String('PO_KUBE_NAMESPACE');
    const storageClassName = yield* Config.String('PO_KUBE_STORAGE_CLASS');
    const image = yield* Config.schema(
      Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._:/-]*@sha256:[a-f0-9]{64}$/)),
      'PO_KUBE_IMAGE',
    );
    const metadata = { name, namespace };
    const service = yield* Kubernetes.Manifest('PoService', {
      cluster,
      manifest: {
        apiVersion: 'v1',
        kind: 'Service',
        metadata,
        spec: { clusterIP: 'None', selector: labels, ports: [{ name: 'web', port: webPort }] },
      },
    });
    const policy = yield* Kubernetes.Manifest('PoPrivateNetwork', {
      cluster,
      manifest: {
        apiVersion: 'networking.k8s.io/v1',
        kind: 'NetworkPolicy',
        metadata,
        spec: { podSelector: { matchLabels: labels }, policyTypes: ['Ingress'], ingress: [] },
      },
    });
    yield* Kubernetes.Manifest('PoHost', {
      cluster,
      manifest: {
        apiVersion: 'apps/v1',
        kind: 'StatefulSet',
        metadata,
        spec: {
          serviceName: service.name,
          replicas: 1,
          selector: { matchLabels: labels },
          persistentVolumeClaimRetentionPolicy: { whenDeleted: 'Retain', whenScaled: 'Retain' },
          template: {
            metadata: { labels, annotations: { 'po.dev/ingress-policy': policy.name } },
            spec: {
              automountServiceAccountToken: false,
              enableServiceLinks: false,
              terminationGracePeriodSeconds: 30,
              securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000 },
              containers: [
                {
                  name,
                  image,
                  securityContext: {
                    allowPrivilegeEscalation: false,
                    capabilities: { drop: ['ALL'] },
                    seccompProfile: { type: 'RuntimeDefault' },
                  },
                  volumeMounts: mounts,
                  readinessProbe: {
                    exec: {
                      command: [
                        'node',
                        '-e',
                        `fetch('http://127.0.0.1:${webPort}/api/health',{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`,
                      ],
                    },
                    periodSeconds: 5,
                    timeoutSeconds: 3,
                  },
                },
              ],
            },
          },
          volumeClaimTemplates: mounts.map((mount) => ({
            metadata: { name: mount.name },
            spec: { storageClassName, accessModes: ['ReadWriteOncePod'], resources: { requests: { storage: '10Gi' } } },
          })),
        },
      },
    });
    return { namespace, workload: name };
  }),
);

export default stack;
