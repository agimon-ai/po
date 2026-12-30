# @agimon-ai/po-runner-rtk-linux-x64

Prebuilt RTK v0.45.0 log processor for Linux x64 (`linux-x64`).

[`@agimon-ai/po-runner`](https://github.com/agimon-ai/po/blob/main/packages/default/po-runner/README.md) declares this package as an optional dependency. Install Runner rather than this artifact directly.

The package contains the RTK binary from the [upstream v0.45.0 release](https://github.com/rtk-ai/rtk/releases/tag/v0.45.0). Po verifies the asset checksum, not the upstream build commit. It exports only package metadata and has no JavaScript runtime API.

This RTK asset is statically linked against musl and does not require glibc. The separate Linux RMUX binary still requires glibc.

See [Runner verification](https://github.com/agimon-ai/po/blob/main/packages/default/po-runner/README.md#native-artifacts-and-development) for checkout checks.

## License

Apache-2.0
