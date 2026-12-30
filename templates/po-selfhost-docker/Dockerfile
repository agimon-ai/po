FROM node:24-bookworm@sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413 AS install

RUN install -d -o node -g node /opt/po
COPY --from=po-release /po.tgz /po-web.tgz /tmp/release/
USER node
RUN npm install --prefix /opt/po --no-audit --no-fund --no-update-notifier /tmp/release/po.tgz /tmp/release/po-web.tgz \
 && { grep -q 'PO_IMMUTABLE_INSTALL' /opt/po/node_modules/@agimon-ai/po-cli/dist/src/builders/server/runtime.mjs \
      || { echo >&2 'Use a Po release with immutable install support.'; exit 1; }; } \
 && /opt/po/node_modules/.bin/po-web --version \
 && chmod -R go-w /opt/po/node_modules

FROM node:24-bookworm@sha256:e7add2a490bb17d97b485b8641bd88455fff7839ade0f5eba493c3508124d413

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git lsof tini util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && install -d -o node -g node -m 0700 /var/lib/po/home /workspace
COPY --from=install --chown=0:0 /opt/po/node_modules /opt/po/node_modules
COPY --chmod=0555 entrypoint.sh /usr/local/bin/po-container

ENV HOME=/var/lib/po/home \
    PATH=/opt/po/node_modules/.bin:$PATH \
    PO_IMMUTABLE_INSTALL=1
USER node
WORKDIR /workspace
HEALTHCHECK --interval=15s --timeout=4s --start-period=5m CMD ["node", "-e", "fetch('http://127.0.0.1:7533/api/health',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/po-container"]
