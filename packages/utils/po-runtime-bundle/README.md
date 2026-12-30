# @agimon-ai/po-runtime-bundle

Install as a build dependency and run `po-runtime-bundle` with Node 24 or newer on macOS arm64 (requires Go and Git) or Linux glibc x64/arm64. Keep optional native dependencies enabled. The command stages the installed Po and Po Web packages with their runtime dependencies, the package catalog, cloudflared and Tailcat in `build/runtime` relative to the caller. Set `PO_RUNTIME_OUT_DIR` to choose another dedicated output directory.

Each supported target has a catalog generated at pack time. The command downloads its exact package versions with npm. For unpublished builds set `PO_PUBLIC_CANDIDATE_TARBALL_DIR` to a directory of packed releases instead. If present, `candidate-manifest.json` must match the package names, versions, filenames and SHA-512 hashes. Use `stageCatalog(outDir, target, tarballDir?)` from `@agimon-ai/po-runtime-bundle/catalog` to stage only the catalog.
