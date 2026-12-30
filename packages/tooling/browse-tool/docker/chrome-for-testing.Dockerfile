FROM selenium/standalone-chromium:latest

USER root

ARG CFT_VERSION=145.0.7632.117
ARG CFT_ARCHIVE_PLATFORM=linux64

RUN apt-get update \
  && if dpkg -s chromium >/dev/null 2>&1; then apt-get purge -y chromium chromium-common chromium-driver; fi \
  && apt-get install -y --no-install-recommends ca-certificates curl unzip \
  && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /opt/chrome-for-testing \
  && curl -fsSL "https://storage.googleapis.com/chrome-for-testing-public/${CFT_VERSION}/${CFT_ARCHIVE_PLATFORM}/chrome-${CFT_ARCHIVE_PLATFORM}.zip" -o /tmp/chrome-for-testing.zip \
  && unzip -q /tmp/chrome-for-testing.zip -d /opt/chrome-for-testing \
  && rm -f /tmp/chrome-for-testing.zip \
  && ln -sf "/opt/chrome-for-testing/chrome-${CFT_ARCHIVE_PLATFORM}/chrome" /usr/local/bin/google-chrome-for-testing \
  && chmod +x "/opt/chrome-for-testing/chrome-${CFT_ARCHIVE_PLATFORM}/chrome" /usr/local/bin/google-chrome-for-testing \
  && chown -R seluser:seluser /opt/chrome-for-testing

ENV CHROME_BIN=/usr/local/bin/google-chrome-for-testing
ENV PATH="/usr/local/bin:${PATH}"

USER seluser
