import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { holdEnd, holdFile, holdSocket, readHoldNote, removeHoldNote, writeHoldNote } from "../src/lib/phone-hold.mts";

const MIN = 60_000;
const base = { now: 100 * MIN, since: 0, lastUse: 100 * MIN, waiting: 0, idleMs: 10 * MIN, maxMs: 12 * 60 * MIN, stopping: false, merged: false, closed: false, continued: false, phoneRunning: true };

test("an unused phone stays on while nobody waits", () => {
  assert.equal(holdEnd({ ...base, lastUse: 0 }), null);
});

test("it gives way only when a run waits and the owner was away long enough", () => {
  assert.equal(holdEnd({ ...base, waiting: 1, lastUse: base.now - 9 * MIN }), null);
  assert.equal(holdEnd({ ...base, waiting: 1, lastUse: base.now - 10 * MIN }), "gave_way");
  assert.equal(holdEnd({ ...base, waiting: 0, lastUse: base.now - 60 * MIN }), null);
});

test("a merge, a close, a new attempt and a stop each end it", () => {
  assert.equal(holdEnd({ ...base, merged: true }), "merged");
  assert.equal(holdEnd({ ...base, closed: true }), "closed");
  assert.equal(holdEnd({ ...base, continued: true }), "continued");
  assert.equal(holdEnd({ ...base, stopping: true, merged: true }), "stopped");
});

test("it ends at the longest time, used or not", () => {
  assert.equal(holdEnd({ ...base, now: 12 * 60 * MIN, lastUse: 12 * 60 * MIN }), "time_up");
});

test("it ends when the emulator is gone", () => {
  assert.equal(holdEnd({ ...base, phoneRunning: false }), "phone_gone");
});

const note = { issueId: "ABC-7", token: "s3cret", since: "2026-01-01T00:00:00.000Z", until: "2026-01-01T12:00:00.000Z" };

test("the note is for the owner only and reads back while its process lives", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "hold-"));
  writeHoldNote(dir, note);
  assert.equal(statSync(holdFile(dir, "ABC-7")).mode & 0o777, 0o600);
  const back = readHoldNote(dir, "ABC-7");
  assert.equal(back.token, "s3cret");
  assert.equal(back.pid, process.pid);
  removeHoldNote(dir, "ABC-7");
  assert.equal(readHoldNote(dir, "ABC-7"), null);
});

test("a note of a dead or reused process counts as no phone", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "hold-"));
  writeHoldNote(dir, note);
  assert.equal(readHoldNote(dir, "ABC-7", () => null), null);
  assert.equal(readHoldNote(dir, "ABC-7", () => "another start"), null);
});

test("the socket is this run's own place, whatever the file says", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "hold-"));
  writeHoldNote(dir, note);
  const file = holdFile(dir, "ABC-7");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...raw, socket: "/tmp/elsewhere.sock" }));
  assert.equal(readHoldNote(dir, "ABC-7").socket, holdSocket(dir, "ABC-7"));
  writeFileSync(file, JSON.stringify({ ...raw, issueId: "ABC-8" }));
  assert.equal(readHoldNote(dir, "ABC-7"), null);
  assert.equal(readHoldNote(dir, "../ABC-7"), null);
});
