# Private Po container image

Before building, use Docker with BuildKit (`--build-context`), Node.js 24.11.1 or newer and npm for the Alchemy deploy path. Confirm the Docker context with `docker context show`, including which engine will build, smoke-test and host the image. Obtain a vetted, matched pair of exact `@agimon-ai/po-cli` and `@agimon-ai/po-web` release tarballs from the npm registry or your approved release artifacts. Name them `po.tgz` and `po-web.tgz` in the directory passed as the `po-release` build context. Stop if you have no pair with immutable-install support; Po `0.0.0-alpha.170` predates that fix. This is not a released target.

```sh
docker build --build-context po-release=/absolute/path/to/release -t po-selfhost:local .
export PO_DOCKER_IMAGE=$(docker image inspect --format '{{.Id}}' po-selfhost:local)
npm ci
npm run plan
npm run deploy
```

The stack starts one container on its own Docker network and creates two volumes configured to be retained on destroy. Use a dedicated directory and stage for each installation, and confirm the Docker context before applying. The image must already be available on that engine (local build or pull by registry digest). Alchemy reports creation before Po becomes healthy.
The image runs as UID/GID 1000. Its installed packages are root-owned, and it sets `PO_IMMUTABLE_INSTALL=1` itself. Keep both volumes when replacing the container; use fresh volumes for a new installation. Existing volume contents must be writable by that UID. Use local storage with working file locks. A second container trying to use the same Po home exits with code 73. Never bypass the lock or use one workspace volume across independently running hosts.

Po Web and its headless server listen only on container loopback. The tested Po release also starts a telemetry listener on port 3000 inside the container. Keep untrusted peers off this Docker network and do not publish any ports. Browser access for this image still needs a verified authenticated transport to container loopback, using the same local and remote presentation port. Check readiness without exposing a listener:

Set `PO_CONTAINER` to the `container` name reported by the Alchemy deploy output (not the logical resource ID `PoHost`):

```sh
docker inspect --format '{{.State.Health.Status}}' "${PO_CONTAINER:?set the container name from Alchemy output}"
docker exec "${PO_CONTAINER:?set the container name from Alchemy output}" node -e 'fetch("http://127.0.0.1:7533/api/health").then(r=>process.exit(r.ok?0:1),()=>process.exit(1))'
```

Use a disposable Docker engine for `sh smoke.sh po-selfhost:local`. The script has no network selector and runs on the engine's default network; select the test engine before invoking it and keep untrusted peers off that network. Do not mistake this for testing the stack's dedicated `PoNetwork`. The smoke script checks startup, listener scope, writer rejection, and restart with both volumes. It stops its own containers and retains their volumes for inspection.

Record the `home` and `workspace` volume names from Alchemy output and the old image digest. Stop Po before taking a matching backup of both volumes. For an upgrade, stop the old container before starting the new one. To recover, stop the writer, preserve the failed volumes for inspection, restore both volumes from the matching backup with UID/GID ownership intact, then redeploy the old digest against the restored volumes. Health alone does not verify a model turn, reconnect, or recovery. Do not bake in credentials or mount the Docker socket.
