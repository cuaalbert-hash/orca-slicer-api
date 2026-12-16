/**
 * Work around two BambuStudio CLI behaviours that make a server slice differ
 * from the same project sliced in the GUI (bambuddy#3825). Both are in
 * src/BambuStudio.cpp (checked at v02.09.02.62) and only bite when a BBL 3MF
 * is sliced with `--load-settings`/`--load-filaments`, which is every
 * Bambuddy profile slice.
 *
 * 1. Same-name filament presets lose the prime tower. When every loaded
 *    preset has the same name (four AMS slots of the same PLA), the CLI
 *    treats the job as single-filament and forces `enable_prime_tower` off.
 *    Its own way out is `--filament-colour`: with more than one distinct
 *    color it keeps the tower. The flag also recomputes the flush volumes
 *    from those colors, which is what the GUI does whenever presets or
 *    colors change (auto_calculate_flush defaults to "all"). A multi-filament
 *    H3C slice whose presets differ (PETG + TPU) needs the same flag: the
 *    02.09.02.65 CLI crashes without it. So colours go with a shared preset
 *    name, or with filament map mode "Nozzle Manual", and nothing else.
 *
 * 2. Pre-2.0 projects lose tree supports. A project saved by BambuStudio
 *    < 2.0.0 runs the CLI's "keep old params" conversion after the loaded
 *    presets are applied, turning `tree(auto)` into `normal(auto)` (and the
 *    tower to its legacy shape). The GUI never does this to presets the user
 *    picked, so the project is stamped as 2.0.0 to skip that conversion; see
 *    stampLegacyBambuVersion for why exactly 2.0.0. Not needed without
 *    --load-settings: the CLI then keeps the file's own settings.
 *
 * Fix (1) only after (2): the tower restored on a still-legacy project gets
 * the legacy shape, which can run off the bed and fail the slice.
 */
import { promises as fs } from "fs";
import * as zlib from "zlib";
import { promisify } from "util";
import { Open } from "unzipper";
import type { ProfileJson } from "./profile-resolver";

const MODEL_ENTRY = "3D/3dmodel.model";
const LEGACY_STAMP = "02.00.00.00";
// open tag, "BambuStudio-", the version as written, close tag
const APPLICATION_RE =
  /(<metadata\s+name=["']Application["']\s*>\s*)(BambuStudio-)([^<]*?)(\s*<\/metadata>)/;

/**
 * A BambuStudio version the way the CLI reads it (src/semver/semver.c): a
 * `+metadata` and `-prerelease` suffix are dropped, then two to four numeric
 * parts, and a fourth part folds into the patch (`AA.BB.CC.DD` is
 * AA.BB.(CC*100+DD), so 01.05.08.50 is 1.5.850). Null when the CLI could not
 * parse it either.
 */
export function parseBambuVersion(raw: string): [number, number, number] | null {
  const core = raw.trim().split("+")[0].split("-")[0];
  const parts = core.split(".");
  if (parts.length < 2 || parts.length > 4 || !parts.every((p) => /^\d+$/.test(p))) return null;
  const [major, minor, third = 0, fourth] = parts.map(Number);
  return [major, minor, fourth === undefined ? third : third * 100 + fourth];
}

function below(v: [number, number, number], [maj, min, pat]: [number, number, number]): boolean {
  return v[0] !== maj ? v[0] < maj : v[1] !== min ? v[1] < min : v[2] < pat;
}

/**
 * The per-slot colors to pass as `--filament-colour`, read from each loaded
 * filament profile's `filament_colour` (Bambuddy writes the slot's color
 * there). Null when there are fewer than two filaments or any slot has no
 * color, so the flag is only ever passed complete.
 */
export function filamentColours(profiles: ProfileJson[]): string[] | null {
  if (profiles.length < 2) return null;
  const colors: string[] = [];
  for (const p of profiles) {
    const raw = p.filament_colour;
    const color = Array.isArray(raw) ? raw[0] : raw;
    if (typeof color !== "string" || !/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(color)) {
      return null;
    }
    colors.push(color);
  }
  return colors;
}

/**
 * The `Application` stamp of a pre-2.0 BambuStudio project, e.g.
 * "BambuStudio-01.10.01.50", or null for 2.0+ and other slicers' projects.
 * A BambuStudio stamp the CLI cannot parse counts as old too: the CLI then
 * has no version to clear its old-project gates with.
 */
export function legacyBambuVersion(modelXml: string): string | null {
  const m = APPLICATION_RE.exec(modelXml);
  if (!m) return null;
  const version = parseBambuVersion(m[3]);
  if (version !== null && !below(version, [2, 0, 0])) return null;
  return `${m[2]}${m[3]}`;
}

/**
 * The model XML with a pre-2.0 BambuStudio `Application` stamp raised to
 * 2.0.0, or null when it must stay as it is: not a BambuStudio project,
 * already 2.0+, or older than 1.5.9.
 *
 * A BambuStudio stamp the CLI cannot parse is raised too. With no version
 * the CLI cannot clear its old-project gates. A real 2.x stamp is left
 * unchanged.
 *
 * The CLI gates its old-project conversions on the file version
 * (BambuStudio.cpp, `Semver old_version...`):
 *   < 1.5.9  translate_old (moves objects from the old bed origin) and
 *            regenerate_thumbnails
 *   < 2.0.0  keep_old_params (the one that resets tree(auto) supports)
 *   < 2.2.0  enable_wrapping_detection reset
 *   < 2.7.0  skirt_per_object reset
 * 2.0.0 is the lowest version past the keep_old_params gate, so it skips that
 * conversion alone and the 2.2 / 2.7 ones still run. A project older than
 * 1.5.9 isn't stamped at all: raising it would also skip translate_old and
 * misplace its objects. Versions compare as the CLI parses them
 * (parseBambuVersion).
 */
export function stampLegacyBambuVersion(modelXml: string): string | null {
  if (legacyBambuVersion(modelXml) === null) return null;
  const m = APPLICATION_RE.exec(modelXml);
  const version = m ? parseBambuVersion(m[3]) : null;
  // Unparseable (version === null): raise it. A real version older than
  // 1.5.9 stays, so translate_old still runs. A real 2.x never gets here.
  if (version !== null && below(version, [1, 5, 9])) return null;
  return modelXml.replace(
    APPLICATION_RE,
    (_all, open: string, app: string, _version, close: string) => `${open}${app}${LEGACY_STAMP}${close}`,
  );
}

/**
 * Whether every loaded filament preset has the same name: the case the CLI
 * turns the prime tower off for ("map all the filaments to the same one",
 * keyed on each loaded preset's name). Outside Nozzle Manual this is the only
 * case colours are passed. They also make the CLI recompute the project's
 * flush volumes, which every other slice keeps as the project stores them.
 */
export function sharePresetName(profiles: ProfileJson[]): boolean {
  return profiles.length > 1 && new Set(profiles.map((p) => p.name)).size === 1;
}

export interface LegacyProjectResult {
  /** The pre-2.0 stamp found, or null when the project is 2.0+ / not BambuStudio. */
  legacyVersion: string | null;
  /** Whether the stamp was raised to 2.0.0 on disk. */
  stamped: boolean;
}

/**
 * Check a 3MF for a pre-2.0 BambuStudio stamp and, when `stamp` is set, raise
 * it to 2.0.0 in place. `stamped` stays false when the zip can't be rewritten
 * (e.g. it would need ZIP64), so the caller can tell a legacy project that is
 * still legacy from one that was fixed.
 */
export async function stampLegacyBambuProject(
  threeMfPath: string,
  { stamp }: { stamp: boolean },
): Promise<LegacyProjectResult> {
  let legacyVersion: string | null = null;
  const stamped = await rewriteZipEntry(threeMfPath, MODEL_ENTRY, (data) => {
    const xml = data.toString("utf-8");
    legacyVersion = legacyBambuVersion(xml);
    if (legacyVersion === null || !stamp) return null;
    const out = stampLegacyBambuVersion(xml);
    return out === null ? null : Buffer.from(out, "utf-8");
  });
  return { legacyVersion, stamped };
}

/**
 * Whether the workarounds here apply: only to the BambuStudio CLI. Both
 * sidecar images set SLICER_FLAVOR; unset counts as BambuStudio, as in the
 * e2e tests. The stamp is tuned to BambuStudio's own version thresholds, and
 * OrcaSlicer was never checked against either quirk, so its image slices
 * exactly as before.
 */
export function bambuCliQuirksApply(flavor: string | undefined): boolean {
  return (flavor ?? "bambu").trim().toLowerCase() === "bambu";
}

/**
 * Both workarounds, in the order they depend on each other, for one slice.
 * Returns the colors to pass as `--filament-colour`, or null to pass none.
 * `flavor` defaults to SLICER_FLAVOR.
 *
 * A pre-2.0 project sliced with a loaded process preset is stamped as 2.0.0
 * first, so the CLI's old-params conversion doesn't undo its supports. Only
 * then are the slot colors passed, and only in two cases: the presets share a
 * name (which keeps the prime tower), or the slice is a Nozzle Manual H3C
 * slice (`nozzleManual`), whose differing presets crash the 02.09.02.65 CLI
 * without them. Every other multi-colour slice, auto-mapped or not, gets no
 * colours and keeps the flush volumes the project stores. A tower on a
 * project that is still pre-2.0 gets the legacy shape and can run off the
 * bed, so colours stay off until the stamp lands. Both are best-effort: when either can't be
 * done, or the slicer is not BambuStudio, the slice runs exactly as it did
 * before. Colors only ever go with a 3MF; the CLI rejects the flag for other
 * model types.
 */
export async function applyBambuCliQuirks(
  inPath: string,
  filamentProfiles: ProfileJson[],
  {
    processLoaded,
    flavor,
    nozzleManual = false,
  }: { processLoaded: boolean; flavor?: string; nozzleManual?: boolean },
): Promise<string[] | null> {
  if (!bambuCliQuirksApply(flavor ?? process.env.SLICER_FLAVOR) || !inPath.toLowerCase().endsWith(".3mf")) {
    return null;
  }
  let legacyUnstamped = false;
  try {
    const legacy = await stampLegacyBambuProject(inPath, { stamp: processLoaded });
    if (legacy.stamped) {
      console.info(
        `Project saved by ${legacy.legacyVersion}: stamped as BambuStudio-02.00.00.00 so the CLI keeps the loaded process's support settings`,
      );
    }
    legacyUnstamped = legacy.legacyVersion !== null && !legacy.stamped;
  } catch (err) {
    legacyUnstamped = true;
    console.warn(`Could not check the project's BambuStudio version: ${(err as Error).message}`);
  }
  if (legacyUnstamped) return null;
  if (!nozzleManual && !sharePresetName(filamentProfiles)) return null;
  return filamentColours(filamentProfiles);
}

const ZIP32_LIMIT = 0xfffffffe;
const COPY_CHUNK = 1 << 20;
const deflateRaw = promisify(zlib.deflateRaw);

/**
 * Replace one entry of a zip file, keeping every other entry, the entry
 * order, names and timestamps.
 *
 * `transform` gets the entry's bytes and returns the new bytes, or null to
 * leave the file untouched (then nothing is rewritten). Untouched entries are
 * copied as their original compressed bytes, so a large plate G-code is never
 * inflated or re-deflated, and only the replaced entry is compressed (off the
 * event loop). Entries are written the way Python's zipfile and BambuStudio's
 * own writer do it: sizes and CRC in the local header, no data descriptors.
 * Gives up (returns false, file untouched) on encrypted entries or anything
 * that would need ZIP64.
 */
export async function rewriteZipEntry(
  zipPath: string,
  entryName: string,
  transform: (data: Buffer) => Buffer | null,
): Promise<boolean> {
  const dir = await Open.file(zipPath);
  const target = dir.files.find((f) => f.path === entryName);
  if (!target) return false;
  const replacement = transform(await target.buffer());
  if (replacement === null) return false;
  if (dir.files.length > 0xffff) return false;
  for (const f of dir.files) {
    if (
      f.flags & 0x0001 ||
      f.compressedSize > ZIP32_LIMIT ||
      f.uncompressedSize > ZIP32_LIMIT ||
      f.offsetToLocalFileHeader > ZIP32_LIMIT
    ) {
      return false;
    }
  }
  const targetStored = target.compressionMethod === 0;
  const targetPayload = targetStored ? replacement : await deflateRaw(replacement);
  if (targetPayload.length > ZIP32_LIMIT) return false;

  const tmpPath = `${zipPath}.rewrite`;
  const src = await fs.open(zipPath, "r");
  let out: fs.FileHandle | undefined;
  try {
    out = await fs.open(tmpPath, "w");
    const central: Buffer[] = [];
    let offset = 0;
    for (const file of dir.files) {
      const isTarget = file === target;
      const header = Buffer.alloc(30);
      await src.read(header, 0, 30, file.offsetToLocalFileHeader);
      if (header.readUInt32LE(0) !== 0x04034b50) {
        throw new Error(`no local header for ${file.path}`);
      }
      const dataStart =
        file.offsetToLocalFileHeader + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);

      const name = file.pathBuffer;
      const flags = file.flags & ~0x0008;
      const method = isTarget ? (targetStored ? 0 : 8) : file.compressionMethod;
      const crc = isTarget ? zlib.crc32(replacement) >>> 0 : file.crc32 >>> 0;
      const compressed = isTarget ? targetPayload.length : file.compressedSize;
      const size = isTarget ? replacement.length : file.uncompressedSize;
      if (offset > ZIP32_LIMIT) {
        await out.close();
        out = undefined;
        await fs.rm(tmpPath, { force: true });
        return false;
      }

      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(Math.max(20, file.versionsNeededToExtract), 4);
      local.writeUInt16LE(flags, 6);
      local.writeUInt16LE(method, 8);
      local.writeUInt16LE(file.lastModifiedTime, 10);
      local.writeUInt16LE(file.lastModifiedDate, 12);
      local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(compressed, 18);
      local.writeUInt32LE(size, 22);
      local.writeUInt16LE(name.length, 26);
      local.writeUInt16LE(0, 28);
      await out.write(local);
      await out.write(name);
      if (isTarget) {
        await out.write(targetPayload);
      } else {
        const chunk = Buffer.alloc(Math.min(COPY_CHUNK, Math.max(compressed, 1)));
        let copied = 0;
        while (copied < compressed) {
          const want = Math.min(chunk.length, compressed - copied);
          const { bytesRead } = await src.read(chunk, 0, want, dataStart + copied);
          if (bytesRead === 0) throw new Error(`${file.path} is truncated`);
          await out.write(chunk, 0, bytesRead);
          copied += bytesRead;
        }
      }

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(file.versionMadeBy, 4);
      cd.writeUInt16LE(Math.max(20, file.versionsNeededToExtract), 6);
      cd.writeUInt16LE(flags, 8);
      cd.writeUInt16LE(method, 10);
      cd.writeUInt16LE(file.lastModifiedTime, 12);
      cd.writeUInt16LE(file.lastModifiedDate, 14);
      cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(compressed, 20);
      cd.writeUInt32LE(size, 24);
      cd.writeUInt16LE(name.length, 28);
      cd.writeUInt32LE(file.externalFileAttributes >>> 0, 38);
      cd.writeUInt32LE(offset, 42);
      central.push(cd, name);

      offset += local.length + name.length + compressed;
    }

    const cdBuf = Buffer.concat(central);
    if (offset > ZIP32_LIMIT || cdBuf.length > ZIP32_LIMIT) {
      await out.close();
      out = undefined;
      await fs.rm(tmpPath, { force: true });
      return false;
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(dir.files.length, 8);
    eocd.writeUInt16LE(dir.files.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    await out.write(cdBuf);
    await out.write(eocd);
    await out.close();
    out = undefined;
    await fs.rename(tmpPath, zipPath);
    return true;
  } catch (err) {
    await out?.close().catch(() => undefined);
    await fs.rm(tmpPath, { force: true });
    throw err;
  } finally {
    await src.close();
  }
}
