FROM node:22-bookworm

# ripgrep: the agent searches the repo a lot. No tracker or GitHub CLI on
# purpose: the sandbox never holds tracker or GitHub credentials.
RUN apt-get update && apt-get install -y \
  git \
  curl \
  jq \
  ripgrep \
  && rm -rf /var/lib/apt/lists/*

# sandcastle docker build-image passes the host UID/GID so files in the
# bind-mounted worktree keep the host user as owner.
ARG AGENT_UID=1000
ARG AGENT_GID=1000

RUN groupmod -o -g $AGENT_GID node && usermod -o -u $AGENT_UID -g $AGENT_GID -d /home/agent -m -l agent node
USER ${AGENT_UID}:${AGENT_GID}

RUN curl -fsSL https://claude.ai/install.sh | bash

# Mount points for the read only rules (CLAUDE.md, skills, memory). Made here
# as the agent user, or Docker would create them as root and Claude Code
# could no longer write its own files under ~/.claude.
RUN mkdir -p /home/agent/.claude/skills /home/agent/.claude/projects/-home-agent-workspace/memory
ENV PATH="/home/agent/.local/bin:$PATH"

WORKDIR /home/agent

# Sandcastle bind-mounts the worktree at /home/agent/workspace.
ENTRYPOINT ["sleep", "infinity"]
