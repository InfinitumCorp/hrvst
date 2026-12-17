import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBackend, photoDir } from "../src/domain.ts";
import { backupAtStart, backupDataFile, checkDataFile, listBackups } from "../src/backup.ts";
import { backupSchedule } from "../src/server.ts";
import type { StrippedPhoto } from "../src/photo.ts";

const photo = (fill: number): StrippedPhoto => ({ type: "image/png", bytes: Buffer.alloc(512, fill), width: 8, height: 8, removed: [] });

function withDir(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-backup-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sample(file: string) {
  const s = openBackend(file);
  s.credit("cid:buyer", 300, "top-up");
  const cap = s.capture({ owner: "cid:a", note: "Broken bench slat at the park entrance.", placeLabel: "Park gate", placeClass: "street" });
  s.addPhoto(cap.id, photo(9), true, "cid:a");
  const refined = s.refine(cap.id);
  s.decide(refined.packet!.id, "list", 40);
  s.license(refined.packet!.id, "cid:buyer");
  s.save();
  return { s, cap, packet: refined.packet! };
}

test("a backup is a complete data file location that loads with its photos, and checks clean", () => withDir((dir) => {
  const file = join(dir, "data", "hrvst.json");
  const { cap, packet } = sample(file);
  const done = backupDataFile(file, join(dir, "backups"), 5, new Date("2026-12-02T10:00:00Z"));
  assert.ok(done);
  assert.equal(listBackups(join(dir, "backups")).length, 1);
  const copy = join(done, "hrvst.json");
  assert.deepEqual(readFileSync(join(photoDir(copy), cap.id)), Buffer.alloc(512, 9));
  const report = checkDataFile(copy);
  assert.equal(report.ok, true, report.problems.join("; "));
  assert.equal(report.packets, 1);
  assert.equal(report.photos, 1);
  assert.equal(report.creditsIssued, 300);
  const back = openBackend(copy);
  assert.equal(back.packets.get(packet.id)?.status, "listed");
  assert.deepEqual(back.photoOfCapture(cap.id, "cid:a").bytes, Buffer.alloc(512, 9));
}));

test("backups keep only the newest; same-second backups do not collide; leftovers are removed", () => withDir((dir) => {
  const file = join(dir, "hrvst.json");
  sample(file);
  const backups = join(dir, "b");
  mkdirSync(join(backups, "hrvst-20261201T000000Z.partial"), { recursive: true });
  const at = new Date("2026-12-02T10:00:00Z");
  const names = [];
  for (let i = 0; i < 4; i++) names.push(backupDataFile(file, backups, 3, at));
  assert.equal(new Set(names).size, 4);
  const left = readdirSync(backups);
  assert.equal(left.length, 3);
  assert.equal(left.some((n) => n.endsWith(".partial")), false);
  // The oldest (the first, without a counter) went.
  assert.equal(left.includes("hrvst-20261202T100000Z"), false);
}));

test("no data file yet means no backup; a bad keep is refused", () => withDir((dir) => {
  assert.equal(backupDataFile(join(dir, "none.json"), join(dir, "b"), 3), null);
  const file = join(dir, "hrvst.json");
  sample(file);
  assert.throws(() => backupDataFile(file, join(dir, "b"), 0), /keep/);
}));

test("the check finds a missing photo, an edited ledger and an edited observation", () => withDir((dir) => {
  const file = join(dir, "hrvst.json");
  const { cap } = sample(file);
  assert.equal(checkDataFile(file).ok, true);

  rmSync(join(photoDir(file), cap.id));
  const missing = checkDataFile(file);
  assert.equal(missing.ok, false);
  assert.match(missing.problems[0]!, /cannot load/);

  const fresh = join(dir, "second.json");
  sample(fresh);
  const state = JSON.parse(readFileSync(fresh, "utf8"));
  state.balances = { ...state.balances, "cid:buyer": (state.balances["cid:buyer"] ?? 0) + 1000 };
  const packetId = Object.keys(state.packets ?? {})[0];
  if (Array.isArray(state.packets)) state.packets[0].observation = "Something else entirely.";
  else if (packetId) state.packets[packetId].observation = "Something else entirely.";
  writeFileSync(fresh, JSON.stringify(state));
  const edited = checkDataFile(fresh);
  assert.equal(edited.ok, false);
  assert.ok(edited.problems.some((p) => /credits do not add up/.test(p)), edited.problems.join("; "));
  assert.ok(edited.problems.some((p) => /proof chain/.test(p)), edited.problems.join("; "));

  writeFileSync(join(dir, "junk.json"), "{ not json");
  assert.match(checkDataFile(join(dir, "junk.json")).problems[0]!, /cannot read/);
  writeFileSync(join(dir, "other.json"), JSON.stringify({ hello: 1 }));
  assert.match(checkDataFile(join(dir, "other.json")).problems[0]!, /not an HRVST data file/);
}));

test("backup settings: off without a folder, whole numbers in range otherwise", () => {
  assert.equal(backupSchedule({}), null);
  assert.deepEqual(backupSchedule({ HRVST_BACKUP_DIR: "/b" }), { dir: "/b", hours: 6, keep: 28 });
  assert.deepEqual(backupSchedule({ HRVST_BACKUP_DIR: "/b", HRVST_BACKUP_HOURS: "24", HRVST_BACKUP_KEEP: "7" }), { dir: "/b", hours: 24, keep: 7 });
  assert.throws(() => backupSchedule({ HRVST_BACKUP_DIR: "/b", HRVST_BACKUP_HOURS: "0" }));
  assert.throws(() => backupSchedule({ HRVST_BACKUP_DIR: "/b", HRVST_BACKUP_KEEP: "lots" }));
});

test("the command line checks a data file and makes a backup", () => withDir((dir) => {
  const file = join(dir, "hrvst.json");
  sample(file);
  const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/backup.ts", ...args], { encoding: "utf8" });
  const check = run("check", file);
  assert.equal(check.status, 0, check.stderr);
  assert.equal(JSON.parse(check.stdout).ok, true);
  const backup = run("backup", file, join(dir, "b"), "2");
  assert.equal(backup.status, 0, backup.stderr);
  assert.ok(existsSync(join(backup.stdout.trim(), "hrvst.json")));
  writeFileSync(join(dir, "bad.json"), "{}");
  assert.equal(run("check", join(dir, "bad.json")).status, 1);
  assert.equal(run("nonsense").status, 2);
}));

test("backups sort same-second counters as numbers, and cannot keep erased data past 30 days", () => withDir((dir) => {
  const file = join(dir, "hrvst.json");
  sample(file);
  const at = new Date("2026-12-02T10:00:00Z");
  for (let i = 0; i < 11; i++) backupDataFile(file, join(dir, "b"), 3, at);
  assert.deepEqual(listBackups(join(dir, "b")), ["hrvst-20261202T100000Z-9", "hrvst-20261202T100000Z-10", "hrvst-20261202T100000Z-11"]);
  assert.throws(() => backupSchedule({ HRVST_BACKUP_DIR: "/b", HRVST_BACKUP_HOURS: "24", HRVST_BACKUP_KEEP: "31" }), /at most 720/);
}));

test("no backup older than 30 days survives the next one, even within the keep count", () => withDir((dir) => {
  const file = join(dir, "hrvst.json");
  sample(file);
  const backups = join(dir, "b");
  const take = (at: string) => backupDataFile(file, backups, 28, new Date(at));
  take("2026-10-01T00:00:00Z");
  take("2026-10-31T00:00:00Z");
  // Exactly 30 days later the first is still within the limit.
  assert.deepEqual(listBackups(backups), ["hrvst-20261001T000000Z", "hrvst-20261031T000000Z"]);
  take("2026-10-31T00:00:01Z");
  assert.deepEqual(listBackups(backups), ["hrvst-20261031T000000Z", "hrvst-20261031T000001Z"]);
  // After a long stop only the new one is left.
  take("2027-03-01T12:00:00Z");
  assert.deepEqual(listBackups(backups), ["hrvst-20270301T120000Z"]);
}));

test("the start-up backup is skipped only while a recent one already holds the same data and photos", () => withDir((dir) => {
  const file = join(dir, "hrvst.json");
  const { s, cap } = sample(file);
  const backups = join(dir, "b");
  const start = (at: string) => backupAtStart(file, backups, 3, 6, new Date(at));
  const first = start("2026-12-02T10:00:00Z");
  assert.ok(first, "no backup yet, so one is taken");
  // Restarted again and again with nothing saved in between: nothing is added, so nothing is rotated out.
  for (let i = 1; i <= 5; i++) assert.equal(start(`2026-12-02T10:0${i}:00Z`), null);
  assert.deepEqual(listBackups(backups), ["hrvst-20261202T100000Z"]);

  // A photo missing from the backup: it is no longer a full copy.
  rmSync(join(photoDir(join(first, "hrvst.json")), cap.id));
  assert.ok(start("2026-12-02T11:00:00Z"));

  // Something was saved since.
  s.credit("cid:buyer", 1, "top-up");
  s.save();
  assert.ok(start("2026-12-02T12:00:00Z"));

  // Unchanged, but the newest is a whole interval old (or dated in the future by a wrong clock).
  assert.equal(start("2026-12-02T17:59:59Z"), null);
  assert.ok(start("2026-12-02T18:00:00Z"));
  assert.ok(start("2026-12-02T09:00:00Z"));
}));

test("a skipped start-up backup still removes backups older than 30 days", () => withDir((dir) => {
  const file = join(dir, "hrvst.json");
  sample(file);
  const backups = join(dir, "b");
  backupDataFile(file, backups, 28, new Date("2026-11-01T00:00:00Z"));
  backupDataFile(file, backups, 28, new Date("2026-11-30T23:00:00Z"));
  assert.equal(backupAtStart(file, backups, 28, 6, new Date("2026-12-01T01:00:00Z")), null);
  assert.deepEqual(listBackups(backups), ["hrvst-20261130T230000Z"]);
}));

test("a server restarted with nothing new does not add a second start-up backup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hrvst-restart-"));
  try {
    const file = join(dir, "hrvst.json");
    sample(file);
    const backups = join(dir, "b");
    const settings = join(dir, "settings.json");
    writeFileSync(settings, "{}");
    // Start, wait until it is listening, then kill it outright, as a crash would.
    const crash = () => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/server.ts"], {
        env: { PATH: process.env.PATH, PORT: "0", HRVST_API_TOKEN: "svc", HRVST_DATA_FILE: file, HRVST_BACKUP_DIR: backups, HRVST_SETTINGS_PATH: settings },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
        if (out.includes("HRVST listening")) child.kill("SIGKILL");
      });
      child.stderr.on("data", (chunk) => (err += chunk));
      child.on("close", () => (out.includes("HRVST listening") ? resolve(out) : reject(new Error(err))));
    });
    assert.match(await crash(), /HRVST backup /);
    assert.doesNotMatch(await crash(), /HRVST backup /);
    assert.equal(listBackups(backups).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a backup that fails part way leaves no half copy behind and removes no earlier backup", () => withDir((dir) => {
  const file = join(dir, "hrvst.json");
  sample(file);
  const backups = join(dir, "b");
  backupDataFile(file, backups, 1, new Date("2026-12-02T10:00:00Z"));
  // A folder among the photos can be neither linked nor copied as a file, so the copy stops after the data file.
  mkdirSync(join(photoDir(file), "cannot-be-copied"));
  assert.throws(() => backupDataFile(file, backups, 1, new Date("2026-12-02T16:00:00Z")));
  assert.deepEqual(readdirSync(backups), ["hrvst-20261202T100000Z"]);
  assert.equal(checkDataFile(join(backups, "hrvst-20261202T100000Z", "hrvst.json")).ok, true);
}));
