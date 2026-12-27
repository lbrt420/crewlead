# The sandbox image plus the Flutter SDK, so agents can run `flutter analyze`,
# `flutter test` and `dart format` on a Flutter project (see docs/toolchains.md).
# Build the standard image first (`npm run image`), then this one with
# `npm run image:sandbox-flutter`, and name it in "sandbox.image".
#
# It is also the pattern for any other toolchain: start FROM the sandbox
# image, install as root into a folder the agent cannot write, go back to the
# agent user.
#
# What it expects of the base image: Debian, a user named `agent` with the
# home /home/agent, and `sleep infinity` as the entrypoint.

ARG BASE_IMAGE=crewlead:local
FROM ${BASE_IMAGE}

# Pin both to the Flutter version of your project. The commit is the one the
# tag points at: `git ls-remote https://github.com/flutter/flutter.git <version>`.
# The build stops when they do not match, so a moved tag cannot slip in.
ARG FLUTTER_VERSION=3.50.4
ARG FLUTTER_COMMIT=fd84ba6db81a704a5cc59ea539c3ecc244c930b3

USER root

RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  git \
  unzip \
  xz-utils \
  && rm -rf /var/lib/apt/lists/*

ENV FLUTTER_ROOT=/opt/flutter
ENV PATH="/opt/flutter/bin:${PATH}"

# Root owns the SDK and the agent can only read it: an agent that could edit
# the tools could make its own checks pass. Only what analyze and test need is
# fetched: the Dart SDK and the engine's test binaries. No Android, iOS, web
# or desktop artifacts.
RUN git clone --depth 1 --branch "${FLUTTER_VERSION}" https://github.com/flutter/flutter.git /opt/flutter \
  && test "$(git -C /opt/flutter rev-parse HEAD)" = "${FLUTTER_COMMIT}" \
  # The agent is not the owner of this folder, and git refuses to read a repo
  # of another user. Flutter asks git for its own version.
  && git config --system --add safe.directory /opt/flutter \
  # The packages of the flutter tool itself stay inside the SDK, where
  # `flutter create` looks for its templates.
  && export HOME=/tmp/flutter-setup PUB_CACHE=/opt/flutter/.pub-cache \
  && flutter precache --universal --no-android --no-ios --no-web --no-linux --no-windows --no-macos --no-fuchsia \
  && flutter --version \
  && rm -rf /tmp/flutter-setup \
  # Every `flutter` call rewrites bin/cache/engine.stamp and stops when it
  # cannot. The stamp was written above and the SDK never changes after this,
  # so the script that writes it becomes a no-op.
  && printf '#!/usr/bin/env bash\nexit 0\n' > /opt/flutter/bin/internal/update_engine_version.sh \
  && chmod -R a+rX,go-w /opt/flutter \
  # Flutter opens this empty file for writing to lock its cache. It is the one
  # thing in the SDK the agent may write, and nothing reads what is in it.
  && chmod a+w /opt/flutter/bin/cache/lockfile

USER agent

# A project's packages go to the agent's home: writable, outside the workspace
# (so never part of a commit), counted by the run's disk limit and gone with
# the container. Without this Flutter would pick the SDK's own cache, which
# the agent cannot write.
ENV PUB_CACHE=/home/agent/.pub-cache

# No telemetry: it would only fill the denied log. Then one real analyze and
# test on a new app, so a broken image fails here and not in a run. It also
# leaves the packages every Flutter project needs in the pub cache.
RUN flutter config --no-analytics --no-cli-animations \
  && dart --disable-analytics \
  && cd /tmp \
  && flutter create --no-pub sandbox_check \
  && cd sandbox_check \
  && flutter pub get \
  && flutter analyze \
  && flutter test \
  && cd / \
  && rm -rf /tmp/sandbox_check

WORKDIR /home/agent
