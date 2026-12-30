# Optional build-time Dockerfile for local container image builds only.
# Po does not redistribute any CloakBrowser binary or image; `docker build` pulls
# upstream cloakhq/cloakbrowser directly on the user's machine at build time.
FROM cloakhq/cloakbrowser:latest

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
     x11-utils \
     pulseaudio \
     x11vnc \
     python3-websockify \
  && rm -rf /var/lib/apt/lists/*

RUN python -c "from cloakbrowser import ensure_binary; print(ensure_binary())" > /tmp/_cb_path.txt \
  && ln -sf "$(cat /tmp/_cb_path.txt)" /usr/local/bin/cloakbrowser \
  && chmod +x /usr/local/bin/cloakbrowser \
  && rm -f /tmp/_cb_path.txt

RUN mkdir -p /vm/user-data /vm/extensions/playwright \
  && chmod 777 /vm/user-data /vm/extensions/playwright

ENV CHROME_BIN=/usr/local/bin/cloakbrowser
ENV PATH="/usr/local/bin:${PATH}"
