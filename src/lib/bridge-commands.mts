// What the device bridge lets a sandbox ask of the phone, as pure checks. The
// caller is an agent that may have been talked into anything, and whatever
// passes here becomes words of an `adb shell` line, which the phone's shell
// reads. So every value is a bounded number, a name from a fixed list, or
// text cut down to characters no shell gives a meaning to. There is no route
// that takes a command, a path, a port or a package name.

import { timingSafeEqual } from "node:crypto";

export const SCREEN = { width: 1080, height: 2400 };

export const KEYS: Record<string, string> = {
  back: "KEYCODE_BACK",
  home: "KEYCODE_HOME",
  enter: "KEYCODE_ENTER",
  tab: "KEYCODE_TAB",
  delete: "KEYCODE_DEL",
  escape: "KEYCODE_ESCAPE",
};

export type PhoneInput =
  | { ok: true; shell: string[]; answer: Record<string, unknown> }
  | { ok: false; error: string; message?: string; keys?: string[] };

function whole(v: unknown, max: number): number | null {
  // Only real numbers: "12; reboot" as text must not be read as 12.
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > max) return null;
  return Math.round(v);
}

/** The `adb shell` words for one input route, or why the request is refused. */
export function phoneInput(route: string, b: Record<string, unknown>): PhoneInput | null {
  switch (route) {
    case "POST /tap": {
      const x = whole(b.x, SCREEN.width);
      const y = whole(b.y, SCREEN.height);
      if (x === null || y === null) return { ok: false, error: "bad_coordinate", message: `x is a number from 0 to ${SCREEN.width}, y from 0 to ${SCREEN.height}` };
      return { ok: true, shell: ["input", "tap", String(x), String(y)], answer: { ok: true } };
    }
    case "POST /swipe": {
      const at = [whole(b.x1, SCREEN.width), whole(b.y1, SCREEN.height), whole(b.x2, SCREEN.width), whole(b.y2, SCREEN.height)];
      const ms = whole(b.ms ?? 300, 5000);
      if (at.some((n) => n === null) || ms === null) return { ok: false, error: "bad_coordinate", message: "x1, y1, x2, y2 are numbers on the screen, ms is from 0 to 5000" };
      return { ok: true, shell: ["input", "swipe", ...at.map(String), String(ms)], answer: { ok: true } };
    }
    case "POST /text": {
      if (typeof b.text !== "string" || !b.text || b.text.length > 500) return { ok: false, error: "bad_text" };
      // `input text` wants spaces as %s. Everything a shell could act on is dropped.
      const kept = b.text.replace(/[^A-Za-z0-9_@.\-+:,/ ]/g, "");
      // A word that starts with a dash would be read as an option of `input`.
      if (!kept.trim() || kept.startsWith("-")) return { ok: false, error: "bad_text", message: "Letters, digits and @ . - + : , / and spaces only, and not starting with a dash" };
      return { ok: true, shell: ["input", "text", kept.replace(/ /g, "%s")], answer: { ok: true, typed: kept } };
    }
    case "POST /key": {
      const key = typeof b.key === "string" && Object.hasOwn(KEYS, b.key) ? KEYS[b.key] : null;
      if (!key) return { ok: false, error: "bad_key", keys: Object.keys(KEYS) };
      return { ok: true, shell: ["input", "keyevent", key], answer: { ok: true } };
    }
    default:
      return null;
  }
}

/** The file name part of a report screenshot, or null. */
export function shotName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const name = v.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 40);
  return /[a-z0-9]/.test(name) ? name : null;
}

/** Whether the header carries this run's secret. The time it takes says nothing about the secret. */
export function bearerOk(header: unknown, token: string): boolean {
  if (typeof header !== "string") return false;
  const given = Buffer.from(header);
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const ipv4 = (text: string): number | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0 : null;
};

/** Whether a caller's address lies in the run's own Docker network ("172.20.0.0/16"). */
export function inSubnet(address: string | undefined, cidr: string): boolean {
  const [net, bitsText] = cidr.split("/");
  const bits = Number(bitsText);
  // Node shows an IPv4 caller on a dual stack socket as ::ffff:a.b.c.d.
  const ip = ipv4((address ?? "").replace(/^::ffff:/i, ""));
  const base = ipv4(net ?? "");
  if (ip === null || base === null || !Number.isInteger(bits) || bits < 8 || bits > 32) return false;
  const mask = bits === 32 ? 0xffffffff : (~(0xffffffff >>> bits)) >>> 0;
  return ((ip & mask) >>> 0) === ((base & mask) >>> 0);
}
