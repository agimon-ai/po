# Po on Kubernetes (reference stack)

Validated on a localhost kind fixture with a demo CSI driver, not on a managed cluster. Before running commands, install `kubectl`, Node.js 24.11.1 or newer and npm. Use a fresh, dedicated namespace you already own. This stack does not create or delete it. Use a cluster with NetworkPolicy enforcement and a CSI StorageClass supporting `ReadWriteOncePod`, POSIX locking and writable volumes for UID/GID 1000. Inspect its backup and reclaim policy and confirm quota for two 10 GiB claims. The deploy identity needs RBAC to manage the StatefulSet, Service and NetworkPolicy. Grant browser operators only the pod access and `pods/portforward` permission they need, separately from deploy RBAC. Make sure the cluster can pull the [Po image](../po-selfhost-docker/) by digest. Do not use NFS for the Po SQLite store.

```sh
export KUBECONFIG=/absolute/path/to/a/dedicated-kubeconfig
export PO_KUBE_CONTEXT=your-explicit-context
export PO_KUBE_NAMESPACE=your-existing-po-namespace
export PO_KUBE_STORAGE_CLASS=your-csi-class
export PO_KUBE_IMAGE=registry.example/po@sha256:YOUR_IMAGE_DIGEST
kubectl --context "$PO_KUBE_CONTEXT" get namespace "$PO_KUBE_NAMESPACE"
kubectl --context "$PO_KUBE_CONTEXT" get storageclass "$PO_KUBE_STORAGE_CLASS"
npm ci
npm run plan
```

Review the namespace, storage class and plan before applying:

```sh
npm run deploy
kubectl --context "$PO_KUBE_CONTEXT" -n "$PO_KUBE_NAMESPACE" rollout status statefulset/po
kubectl --context "$PO_KUBE_CONTEXT" -n "$PO_KUBE_NAMESPACE" port-forward --address 127.0.0.1 pod/po-0 7533:7533
```

Open <http://127.0.0.1:7533>. Use the same local and remote port for the browser origin check. Kubernetes API permissions control port-forward access. There is no Ingress or published listener; keep the deny-ingress policy in place, including for telemetry.

If rollout stalls, inspect pod events and volume bindings in the selected context:

```sh
kubectl --context "$PO_KUBE_CONTEXT" -n "$PO_KUBE_NAMESPACE" describe pod po-0
kubectl --context "$PO_KUBE_CONTEXT" -n "$PO_KUBE_NAMESPACE" get pvc
kubectl --context "$PO_KUBE_CONTEXT" -n "$PO_KUBE_NAMESPACE" describe pvc home-po-0 workspace-po-0
```

Run one replica. The StatefulSet retains both claims on deletion and scale-down; deleting the claims or namespace is separate and can destroy data. Before upgrading, stop the writer and take a consistent backup of both volumes. Record the claim identities and old image digest.

Retained claims contain current data, not pre-upgrade data. Redeploying the old digest on them rolls back code only. Do it only if the old version is known to read current data (see the [Calendar compatibility warning](../../docs/guide/using-po.md#diagnosis-and-recovery)). Otherwise, or if compatibility is unknown, keep the writer stopped, preserve the failed claims, and restore the matching cold backup of both volumes using the StorageClass recovery procedure before deploying the old digest. With no such backup, stop and do not start the old writer.

`npm test` checks the offline plan without loading real cluster credentials. In the local cluster, a second pod could not mount the home claim, a replacement pod kept both volumes, and an RBAC-limited forward served health and HTML. Validate browser sessions, model turns, managed CSI, upgrades, and recovery in your target cluster before production use.
