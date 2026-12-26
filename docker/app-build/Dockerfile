# The image that builds an agent's branch into an APK (see src/lib/app-build.mts).
# Build it with `npm run image:app-build`.
#
# What crewlead expects of any image named in "phone.buildImage":
#   - a USER that is not root
#   - /work and /cache exist and belong to that user (volumes are mounted
#     there and take over the owner of the folder)
#   - sh, tar and the build tools on PATH

FROM debian:bookworm-slim

# Pin this to the Flutter version of your project: a tag such as 3.35.1, or a
# channel such as stable.
ARG FLUTTER_VERSION=stable
ARG ANDROID_CMDLINE_TOOLS=11076708
ARG ANDROID_PLATFORM=android-35
ARG ANDROID_BUILD_TOOLS=35.0.0
# More sdkmanager packages, space separated, for example
# "ndk;27.0.12077973 cmake;3.22.1". What is missing here is downloaded again
# on every build, because the SDK folder is not part of the cache.
ARG ANDROID_EXTRA_PACKAGES=""
ARG BUILD_UID=1000
ARG BUILD_GID=1000

RUN apt-get update && apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  git \
  openjdk-17-jdk-headless \
  unzip \
  xz-utils \
  zip \
  && rm -rf /var/lib/apt/lists/*

ENV ANDROID_HOME=/opt/android-sdk \
  ANDROID_SDK_ROOT=/opt/android-sdk \
  FLUTTER_ROOT=/opt/flutter \
  PUB_CACHE=/cache/pub \
  GRADLE_USER_HOME=/cache/gradle
ENV PATH="/opt/flutter/bin:/opt/android-sdk/cmdline-tools/latest/bin:/opt/android-sdk/platform-tools:${PATH}"

# The SDKs belong to the build user: Flutter and Gradle write into them
# (engine artifacts, an NDK the project asks for).
RUN groupadd -g ${BUILD_GID} builder \
  && useradd -m -u ${BUILD_UID} -g ${BUILD_GID} -s /bin/sh builder \
  && mkdir -p /work /cache /opt/android-sdk /opt/flutter \
  && chown builder:builder /work /cache /opt/android-sdk /opt/flutter

USER builder

RUN curl -fsSL -o /tmp/tools.zip "https://dl.google.com/android/repository/commandlinetools-linux-${ANDROID_CMDLINE_TOOLS}_latest.zip" \
  && mkdir -p /opt/android-sdk/cmdline-tools \
  && unzip -q /tmp/tools.zip -d /opt/android-sdk/cmdline-tools \
  && mv /opt/android-sdk/cmdline-tools/cmdline-tools /opt/android-sdk/cmdline-tools/latest \
  && rm /tmp/tools.zip \
  && (yes || true) | sdkmanager --licenses > /dev/null \
  && sdkmanager "platform-tools" "platforms;${ANDROID_PLATFORM}" "build-tools;${ANDROID_BUILD_TOOLS}" ${ANDROID_EXTRA_PACKAGES}

RUN git clone --depth 1 --branch "${FLUTTER_VERSION}" https://github.com/flutter/flutter.git /opt/flutter \
  && flutter config --no-analytics --no-cli-animations \
  && flutter precache --android \
  && (yes || true) | flutter doctor --android-licenses > /dev/null

WORKDIR /work

# crewlead starts the container with its own command.
CMD ["sleep", "infinity"]
