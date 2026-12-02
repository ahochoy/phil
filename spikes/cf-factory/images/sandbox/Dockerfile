# The code sandbox: where the repo is cloned, read, edited and tested. It holds no secrets.
# Spike 1b adds Pi (an external coding agent), which needs Node 22.19 or newer.
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools

FROM node:24-trixie-slim
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git python3 python3-pytest ripgrep procps \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.7.0 && pi --version
RUN mkdir -p /workspace
WORKDIR /workspace
CMD ["sleep", "infinity"]
