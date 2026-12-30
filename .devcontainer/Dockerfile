FROM node:24.21.0-bookworm@sha256:3d27e5c11e5786e309ec3e03f93ae536eb36e6e5eb3714d5eb3300a36157add0

# Install pnpm globally so the node user can run it without first-run setup.
ARG PNPM_VERSION=12.8.1
RUN npm install --global --no-audit --no-fund "pnpm@${PNPM_VERSION}"

USER node
