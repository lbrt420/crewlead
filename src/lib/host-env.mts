// The environment for programs the host starts on behalf of a run. This
// process holds the tracker key and other secrets in its own environment, and
// some of these programs (the emulator, Chrome) go on to run agent written
// code, so each one gets only the variables it needs to work.

const BASE = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "XDG_RUNTIME_DIR"];
const DISPLAY = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_SESSION_TYPE"];
const ANDROID = ["ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_AVD_HOME", "ANDROID_EMULATOR_HOME", "ANDROID_USER_HOME", "ANDROID_ADB_SERVER_PORT"];

const NAMES = {
  git: BASE,
  // A rootless or remote Docker is found through these.
  docker: [...BASE, "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"],
  adb: [...BASE, ...ANDROID],
  // "-gpu host" draws through the desktop's GL, so it needs the display.
  emulator: [...BASE, ...ANDROID, ...DISPLAY],
  chrome: [...BASE, ...DISPLAY],
} as const;

export type HostProgram = keyof typeof NAMES;

export function hostEnv(
  program: HostProgram,
  extra: Record<string, string> = {},
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of NAMES[program]) {
    const value = source[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...extra };
}
