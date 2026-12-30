# @agimon-ai/po-runner-rmux-linux-arm64

Prebuilt RMUX runtime for ARM64 Linux (`linux-arm64`).

> **Alpha:** native artifact for the current Po alpha release line.

[`@agimon-ai/po-runner`](https://github.com/agimon-ai/po/blob/main/packages/default/po-runner/README.md)
declares this package as an optional dependency. npm selects the package that matches the host OS
and CPU, so install Runner rather than installing this artifact directly.

The package contains the native RMUX executables used for process supervision, fetched from the upstream release
for tag [`v0.10.0`](https://github.com/Helvesec/rmux/releases/tag/v0.10.0) of [Helvesec/rmux](https://github.com/Helvesec/rmux). It
exports only its package metadata and has no JavaScript runtime API. Po verifies asset checksums, not the upstream build commit.

RMUX is a general-purpose terminal multiplexer, so it carries features Po never calls, including
its `web-share` remote pane sharing. Po Runner invokes only session and pane supervision. See
[Security](https://github.com/agimon-ai/po/blob/main/docs/security.md)
for the full boundary. This Linux build requires compatible glibc and its dynamic loader; a matching CPU alone is not sufficient. Runner also expects `/bin/bash`.

Part of the composable [Po distribution](https://www.npmjs.com/package/@agimon-ai/po).

See [Runner verification](https://github.com/agimon-ai/po/blob/main/packages/default/po-runner/README.md#native-artifacts-and-development) for checkout checks.

## License

MIT OR Apache-2.0
