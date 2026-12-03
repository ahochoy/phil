# A build run's code sandbox: where the repo is cloned, read, edited and tested, and where Pi (the coding
# agent) runs. It holds no secrets and has no internet of its own; the Worker's SandboxOutbound handles
# all its traffic. Pi needs Node 22.19 or newer. sandbox-shim serves the file operations of
# @cloudflare/sandbox's Files helper, so its version must match the package's (1.0.3).
#
# Phil's own commands run as root. Pi, the install and the check run as `agent` (uid 1000), which owns
# only the repo's working tree, its home and what it makes in /tmp: it can't write /usr, /usr/local,
# /etc, /root, /opt/phil (where Phil writes each round's prompt and script) or /workspace itself (where
# Phil keeps its bare repo, base.git, mode 700).
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools

FROM node:24-trixie-slim
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git python3 python3-pytest ripgrep procps \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.7.0 && pi --version
# The base image's `node` user has uid 1000; `agent` takes its place. No setuid or setgid binaries, so
# nothing the agent runs can become root (the agent's commands also run with no_new_privs).
RUN userdel --remove node \
  && groupadd --gid 1000 agent \
  && useradd --uid 1000 --gid agent --create-home --home-dir /home/agent --shell /bin/bash agent \
  && find / -xdev -type f -perm /6000 -exec chmod ug-s {} + \
  && install -d -m 755 -o root -g root /workspace /opt/phil
WORKDIR /workspace
CMD ["sleep", "infinity"]
