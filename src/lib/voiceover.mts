// Turns the walkthrough's screen recording and narration lines into one video
// with an English voice over, for the report. Runs on the host after the
// walkthrough; the Fish Audio key never enters the sandbox.

import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "../config.mts";

const exec = promisify(execFile);

const FISH_URL = "https://api.fish.audio/v1/tts";
// A Fish Audio voice id; without one there is no voice over.
const VOICE: string | null = config.voice?.id ?? null;
const MAX_LINES = 40;

const fishKey = () => (VOICE ? process.env.FISH_AUDIO_API_KEY || null : null);

async function speak(key: string, text: string, file: string) {
  const res = await fetch(FISH_URL, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", model: "s3-pro" },
    body: JSON.stringify({ text, reference_id: VOICE, format: "mp3", language: "en" }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Fish Audio ${res.status}: ${(await res.text()).slice(0, 200)}`);
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
}

async function duration(file: string) {
  const { stdout } = await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  return Number(stdout.trim()) || 0;
}

// Returns the video path, or null when there was nothing recorded.
export async function makeWalkthroughVideo(o: {
  segments: string[];
  narration: { at: number; text: string }[];
  outFile: string;
  workDir: string;
  log: (line: string) => void;
}): Promise<string | null> {
  if (!o.segments.length) return null;
  await rm(o.workDir, { recursive: true, force: true });
  await mkdir(o.workDir, { recursive: true });
  await mkdir(path.dirname(o.outFile), { recursive: true });

  // 1. One silent video from the 180 s screenrecord segments.
  const list = path.join(o.workDir, "segments.txt");
  await writeFile(list, o.segments.map((s) => `file '${s.replace(/'/g, "'\\''")}'`).join("\n"));
  // mkv holds both the phone's h264 and the browser's vp8 without re-encoding.
  const silent = path.join(o.workDir, "silent.mkv");
  await exec("ffmpeg", ["-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", silent], {
    timeout: 300_000,
  });

  // 2. Voice lines. A line that would overlap the previous one waits for it.
  const key = await fishKey();
  const lines = o.narration.slice(0, MAX_LINES);
  const clips: { file: string; at: number }[] = [];
  if (key && lines.length) {
    let free = 0;
    for (const [i, line] of lines.entries()) {
      const file = path.join(o.workDir, `line-${i}.mp3`);
      try {
        await speak(key, line.text, file);
      } catch (err) {
        o.log(`voiceover: line ${i} skipped: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const at = Math.max(line.at, free);
      clips.push({ file, at });
      free = at + (await duration(file)) + 0.3;
    }
  } else if (!key) {
    o.log("voiceover: no FISH_AUDIO_API_KEY, video without voice");
  }

  // 3. Cut the still stretches (the agent thinking between taps) down to a
  // short beat, but never while the voice speaks, then move every voice line
  // to its new time.
  const fullLength = await duration(silent);
  const clipLength = await Promise.all(clips.map((c) => duration(c.file)));
  const spoken = clips.map((c, i) => [c.at - 0.3, c.at + clipLength[i] + 0.3] as const);
  const removed = subtract(await stillStretches(silent), spoken).filter(([a, b]) => b - a > 0.4);
  const keep = complement(removed, fullLength);
  const mapTime = (t: number) => t - removed.reduce((sum, [a, b]) => sum + (t <= a ? 0 : Math.min(t, b) - a), 0);
  const videoLength = mapTime(fullLength);
  const placed = clips.map((c, i) => ({ ...c, at: mapTime(c.at), length: clipLength[i] }));

  // 4. Mix the voice onto the video. Freeze the last frame if the voice runs
  // past the end, so no sentence is cut off.
  const voiceEnd = placed.length ? Math.max(...placed.map((c) => c.at + c.length)) : 0;
  const pad = Math.max(0, voiceEnd - videoLength + 0.5);
  const args = ["-loglevel", "error", "-y", "-i", silent];
  for (const c of placed) args.push("-i", c.file);
  const select = keep.map(([a, b]) => `between(t,${a.toFixed(3)},${b.toFixed(3)})`).join("+") || "1";
  const filters: string[] = [
    `[0:v]fps=30,select='${select}',setpts=N/30/TB,tpad=stop_mode=clone:stop_duration=${pad.toFixed(2)},scale=w='if(gt(iw,ih),960,540)':h=-2[v]`,
  ];
  if (placed.length) {
    placed.forEach((c, i) => {
      const ms = Math.round(c.at * 1000);
      filters.push(`[${i + 1}:a]adelay=${ms}|${ms}[a${i}]`);
    });
    filters.push(`${placed.map((_, i) => `[a${i}]`).join("")}amix=inputs=${placed.length}:normalize=0[a]`);
  }
  // A long walk makes a long select expression: a script file has no length limit.
  const script = path.join(o.workDir, "filters.txt");
  await writeFile(script, filters.join(";\n"));
  args.push("-filter_complex_script", script, "-map", "[v]");
  if (placed.length) args.push("-map", "[a]", "-c:a", "aac", "-b:a", "128k");
  args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-pix_fmt", "yuv420p", "-movflags", "+faststart", o.outFile);
  await exec("ffmpeg", args, { timeout: 900_000, maxBuffer: 16 * 1024 * 1024 });
  o.log(`voiceover: ${placed.length} voice lines, cut ${(fullLength - videoLength).toFixed(0)} s of still screen, ${videoLength.toFixed(0)} s left`);
  return o.outFile;
}

// Still stretches longer than 1.5 s, as [start, end] seconds, keeping the
// first 0.8 s of each so a change on screen is still seen.
async function stillStretches(file: string): Promise<[number, number][]> {
  const { stderr } = await exec(
    "ffmpeg",
    ["-hide_banner", "-i", file, "-vf", "scale=270:-2,freezedetect=n=0.003:d=1.5", "-map", "0:v", "-f", "null", "-"],
    { timeout: 900_000, maxBuffer: 64 * 1024 * 1024 },
  );
  const starts = [...stderr.matchAll(/freeze_start: ([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...stderr.matchAll(/freeze_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  const total = await duration(file);
  return starts.map((s, i) => [s + 0.8, (ends[i] ?? total) - 0.2] as [number, number]).filter(([a, b]) => b > a);
}

function subtract(ranges: [number, number][], holes: readonly (readonly [number, number])[]): [number, number][] {
  let out = ranges;
  for (const [ha, hb] of holes) {
    out = out.flatMap(([a, b]): [number, number][] => {
      if (hb <= a || ha >= b) return [[a, b]];
      const parts: [number, number][] = [];
      if (ha > a) parts.push([a, ha]);
      if (hb < b) parts.push([hb, b]);
      return parts;
    });
  }
  return out.sort((x, y) => x[0] - y[0]);
}

function complement(removed: [number, number][], length: number): [number, number][] {
  const keep: [number, number][] = [];
  let at = 0;
  for (const [a, b] of removed) {
    if (a > at) keep.push([at, a]);
    at = Math.max(at, b);
  }
  if (at < length) keep.push([at, length]);
  return keep;
}
