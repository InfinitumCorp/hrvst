/**
 * Backups and an offline check of an HRVST data file.
 *
 * A backup is a folder that is itself a complete data file location: `<dir>/hrvst-<UTC time>/<name>`
 * plus `<name>.photos/`. Restoring is copying that folder's contents back (or pointing
 * `HRVST_DATA_FILE` at the copy). Photo files never change once written, so they are hard-linked
 * where the disk allows it and copied otherwise. A backup is built under a `.partial` name and renamed
 * when complete, so an interrupted one never looks finished (one that fails is removed). The oldest beyond
 * `keep` are removed, and so is any older than BACKUP_MAX_DAYS, however few there are.
 *
 * Saves are synchronous, so a backup taken from the event loop always sees a data file and photo
 * folder that belong together.
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { HrvstBackend, photoDir, type StoredState } from "./domain.ts";

export const BACKUP_PREFIX = "hrvst-";
/** Erased data stays in backups until they are removed, so no backup is kept longer than this. */
export const BACKUP_MAX_DAYS = 30;
const STAMP = /^hrvst-\d{8}T\d{6}Z(-\d+)?$/;

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** The finished backups in `dir`, oldest first. */
export function listBackups(dir: string): string[] {
  if (!existsSync(dir)) return [];
  // By time, then by the same-second counter as a number (so -10 comes after -2).
  const order = (name: string) => {
    const m = /^hrvst-(\d{8}T\d{6}Z)(?:-(\d+))?$/.exec(name)!;
    return [m[1]!, Number(m[2] ?? 1)] as const;
  };
  return readdirSync(dir).filter((name) => STAMP.test(name)).sort((a, b) => {
    const [ta, na] = order(a);
    const [tb, nb] = order(b);
    return ta < tb ? -1 : ta > tb ? 1 : na - nb;
  });
}

/** When a backup was taken, in ms, read from its folder name. */
function takenAt(name: string): number {
  const [, y, mo, d, h, mi, s] = /^hrvst-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/.exec(name)!;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
}

/**
 * Copy `file` and its photos into a new folder under `dir`, then keep only the newest `keep` backups,
 * none of them older than BACKUP_MAX_DAYS.
 * Returns the new backup's folder, or null when there is no data file yet.
 */
export function backupDataFile(file: string, dir: string, keep: number, now = new Date()): string | null {
  if (!existsSync(file)) return null;
  if (!Number.isInteger(keep) || keep < 1) throw new Error("keep must be a whole number of at least 1");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Leftovers from a backup cut short.
  for (const name of readdirSync(dir)) if (name.endsWith(".partial")) rmSync(join(dir, name), { recursive: true, force: true });
  // Several in one second get a counter one past the highest used, so later always sorts after earlier.
  const base = `${BACKUP_PREFIX}${stamp(now)}`;
  let last = 0;
  for (const other of listBackups(dir)) {
    if (other === base) last = Math.max(last, 1);
    else if (other.startsWith(`${base}-`)) last = Math.max(last, Number(other.slice(base.length + 1)));
  }
  const name = last ? `${base}-${last + 1}` : base;
  const part = join(dir, `${name}.partial`);
  mkdirSync(part, { mode: 0o700 });
  const done = join(dir, name);
  try {
    const target = join(part, basename(file));
    copyFileSync(file, target);
    const photos = photoDir(file);
    if (existsSync(photos)) {
      const to = photoDir(target);
      mkdirSync(to, { mode: 0o700 });
      for (const photo of readdirSync(photos)) {
        if (photo.endsWith(".tmp")) continue;
        try {
          linkSync(join(photos, photo), join(to, photo));
        } catch {
          copyFileSync(join(photos, photo), join(to, photo));
        }
      }
    }
    renameSync(part, done);
  } catch (error) {
    // Usually a full disk. The half copy holds personal data and would keep the space the live saves need
    // until the next backup, so it goes now.
    rmSync(part, { recursive: true, force: true });
    throw error;
  }
  removeOldBackups(dir, keep, name, now);
  return done;
}

/** Remove the backups beyond the newest `keep`, and any older than BACKUP_MAX_DAYS. `spare` is never removed. */
function removeOldBackups(dir: string, keep: number, spare: string, now: Date): void {
  const all = listBackups(dir);
  // Count alone is not enough: after a long stop, or with a changed schedule, the newest `keep` can
  // include copies far older than the limit.
  const extra = all.length - keep;
  const cutoff = now.getTime() - BACKUP_MAX_DAYS * 86_400_000;
  for (const [i, old] of all.entries()) {
    if (old !== spare && (i < extra || takenAt(old) < cutoff)) rmSync(join(dir, old), { recursive: true, force: true });
  }
}

/** Whether the backup in `folder` holds `file` byte for byte, with every photo beside it. */
function holdsSame(folder: string, file: string): boolean {
  const copy = join(folder, basename(file));
  if (!existsSync(copy) || !readFileSync(copy).equals(readFileSync(file))) return false;
  const photos = photoDir(file);
  return !existsSync(photos) || readdirSync(photos).every((photo) => photo.endsWith(".tmp") || existsSync(join(photoDir(copy), photo)));
}

/**
 * The backup a server takes as it starts. Skipped (null) while the newest backup is less than `hours` old and
 * already holds the same data: a server that crashes and restarts over and over would otherwise add a copy
 * each time, until the newest `keep` held none of the older states.
 */
export function backupAtStart(file: string, dir: string, keep: number, hours: number, now = new Date()): string | null {
  const newest = listBackups(dir).at(-1);
  if (newest && existsSync(file)) {
    const age = now.getTime() - takenAt(newest);
    if (age >= 0 && age < hours * 3_600_000 && holdsSame(join(dir, newest), file)) {
      removeOldBackups(dir, keep, newest, now);
      return null;
    }
  }
  return backupDataFile(file, dir, keep, now);
}

export type DataFileReport = {
  ok: boolean;
  problems: string[];
  captures: number;
  packets: number;
  missions: number;
  grants: number;
  photos: number;
  creditsIssued: number;
};

/**
 * Check a data file without starting the server or changing anything on disk: it parses, every photo it
 * names is there, the proof chain holds and the credits add up.
 */
export function checkDataFile(file: string): DataFileReport {
  const report: DataFileReport = { ok: false, problems: [], captures: 0, packets: 0, missions: 0, grants: 0, photos: 0, creditsIssued: 0 };
  let state: StoredState;
  try {
    state = JSON.parse(readFileSync(file, "utf8")) as StoredState;
  } catch (error) {
    report.problems.push(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
    return report;
  }
  if (state === null || typeof state !== "object" || state.version !== 1) {
    report.problems.push("not an HRVST data file (version 1)");
    return report;
  }
  let store: HrvstBackend;
  try {
    store = HrvstBackend.fromJSON(HrvstBackend.readPhotoFiles(file, state));
  } catch (error) {
    report.problems.push(`cannot load: ${error instanceof Error ? error.message : String(error)}`);
    return report;
  }
  report.captures = store.captures.size;
  report.packets = store.packets.size;
  report.missions = store.missions.size;
  report.grants = store.grants.length;
  report.photos = store.photos.size;
  const chain = store.verifyChain();
  if (!chain.ok) report.problems.push(`proof chain does not hold: ${chain.reason}${chain.brokenAt ? ` at ${chain.brokenAt}` : ""}`);
  const money = store.verifyLedger();
  report.creditsIssued = money.issued;
  if (!money.ok) {
    report.problems.push(`credits do not add up: issued ${money.issued}, held ${money.held}`);
    for (const m of money.mismatches.slice(0, 5)) report.problems.push(`  ${m.account} has ${m.balance}, ledger says ${m.ledger}`);
  }
  report.ok = report.problems.length === 0;
  return report;
}

const USAGE = `Usage:
  node --experimental-strip-types src/backup.ts check <data file>
  node --experimental-strip-types src/backup.ts backup <data file> <backup dir> [keep]`;

const self = process.argv[1] ?? "";
if (self.endsWith("backup.ts") || self.endsWith("backup.js")) {
  const [command, file, dir, keep] = process.argv.slice(2);
  if (command === "check" && file) {
    const report = checkDataFile(file);
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.ok ? 0 : 1);
  } else if (command === "backup" && file && dir) {
    try {
      const done = backupDataFile(file, dir, keep === undefined ? 28 : Number(keep));
      if (!done) {
        console.error(`no data file at ${file}`);
        process.exit(1);
      }
      console.log(done);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  } else {
    console.error(USAGE);
    process.exit(2);
  }
}
