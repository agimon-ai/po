# The Po session container: computerd serving /workspace from the session's Durable Object, with Node and git.
# computerd mounts /workspace with FUSE on Cloudflare Containers and falls back to its userspace shim under wrangler dev.
# Outbound HTTPS is re-signed by Po's gateway; each command is pointed at the platform's CA (see computer.ts), so the
# image bakes in no certificate. computerd runs as root because it mounts FUSE.
# Pinned by digest to match @cloudflare/computer 0.10.0; bump both together.
FROM ghcr.io/cloudflare/computer-computerd-linux-x64:0.10.0@sha256:6ec793fa80f109acf8b3cd4e295284cfed97f61c03030b780a612ec22c49b294 AS computerd

# Pinned Node 24.21.0 Trixie slim: computerd requires libfuse >= 3.17, which local shim mode does not load.
FROM node:24.21.0-trixie-slim@sha256:173f125896c3b47ddf056734c7ea789d04595a6a08769a8f78e0df642781fb66

RUN apt-get update \
 && apt-get install -y --no-install-recommends fuse3 ca-certificates git \
 && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libfuse3-4)" ge 3.17 \
 && rm -rf /var/lib/apt/lists/*

COPY --from=computerd /usr/local/bin/computerd /usr/local/bin/computerd

ENV PORT=8080
ENV MOUNT_POINT=/workspace
ENV FUSE_MOUNT=auto
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/computerd"]
