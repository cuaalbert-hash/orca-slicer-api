import { promises as fs, createReadStream, openSync, closeSync, constants as fsConstants } from "fs";
import * as path from "path";
import * as os from "os";
import { spawn, execFile } from "child_process";
import { AppError } from "../../middleware/error";
import type {
  SlicingSettings,
  SliceResult,
  SliceMetaData,
  UploadedProfiles,
} from "./models";
import { Open } from "unzipper";
import {
  ensureProfileType,
  getDefaultBundledProfilesPath,
  acceptPrinterParent,
  cliPrinterPreset,
  nameFilamentVariants,
  normalizeFromField,
  printerIdentity,
  resolveProfile,
  type PrinterIdentity,
  type ProfileCategory,
  type ProfileJson,
} from "./profile-resolver";
import { progressStore, parseProgressLine } from "./progress-store";
import { applyBambuCliQuirks, bambuCliQuirksApply } from "./cli-quirks";
import { resolveBundlePresetPath } from "../profiles/bundle.service";

/**
 * Where the model to slice comes from.
 *
 * `/slice` streams the upload to a temp file rather than buffering it (see
 * `modelStorage` in middleware/upload.ts), so the common shape is a path.
 * The Buffer form stays for callers that already hold the bytes.
 */
export type ModelSource = Buffer | { path: string };

/**
 * Put the model at `inPath` inside the slice workdir.
 *
 * Moving rather than copying means the upload's temp file is disposed of by
 * the workdir cleanup every exit path already runs. `rename` fails with EXDEV
 * when TMPDIR and the workdir sit on different filesystems, which is normal
 * in containers with a tmpfs /tmp, so fall back to copy-then-unlink.
 */
async function placeModelFile(
  file: ModelSource,
  inPath: string,
): Promise<void> {
  if (Buffer.isBuffer(file)) {
    await fs.writeFile(inPath, file);
    return;
  }
  try {
    await fs.rename(file.path, inPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await fs.copyFile(file.path, inPath);
    await fs.rm(file.path, { force: true });
  }
}

export async function sliceModel(
  file: ModelSource,
  filename: string,
  settings: SlicingSettings,
  tempProfiles?: UploadedProfiles,
): Promise<SliceResult> {
  // Checked before anything is created on disk. This used to sit just above
  // the spawn, by which point the workdir existed and held a full copy of the
  // model — and that throw is one of the few that doesn't clean up, so a
  // misconfigured server leaked the whole model into TMPDIR on every attempt.
  if (!process.env.ORCASLICER_PATH) {
    throw new AppError(
      500,
      "Slicing is not configured properly on the server",
      "ORCASLICER_PATH environment variable is not defined",
    );
  }

  // Also checked before the workdir exists, so a malformed map is a plain
  // 400 rather than a half-prepared slice to clean up.
  const filamentMap = parseFilamentMap(settings);
  const noSlice = parseNoSlice(settings);
  const remap = parseFilamentRemap(
    settings,
    tempProfiles?.filaments?.length ?? 0,
  );
  const nozzleVolumeType = parseNozzleVolumeType(settings);
  const nozzleRack = parseNozzleRack(settings);
  let cliRack: NozzleRack | undefined = nozzleRack;

  let workdir: string;
  let inPath: string;
  let inputDir: string;
  let outputDir: string;
  let nozzleManual: NozzleManualMap | undefined;
  try {
    workdir = await fs.mkdtemp(path.join(os.tmpdir(), "slice-"));
    inputDir = path.join(workdir, "input");
    outputDir = path.join(workdir, "output");
    await fs.mkdir(inputDir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });

    inPath = path.join(inputDir, filename);
    await placeModelFile(file, inPath);
  } catch (error) {
    throw new AppError(
      500,
      "Failed to prepare slicing",
      error instanceof Error ? error.message : String(error),
    );
  }

  const basePath = process.env.DATA_PATH || path.join(process.cwd(), "data");
  const bundledProfilesPath = getDefaultBundledProfilesPath();

  let printerPath: string | undefined;
  let presetPath: string | undefined;
  const filamentPaths: string[] = [];
  const filaments: Array<{ path: string; profile: ProfileJson }> = [];

  try {
    // Bundle selectors take precedence over the flat-disk diskName lookup
    // when set: settings.bundle picks the .bbscfg the rest of the names
    // resolve against. printerName/processName/filamentName(s) are looked
    // up in DATA_PATH/bundles/<id>/{printer,process,filament}/. The result
    // is fed to materializeProfile via the existing diskName/diskBase path
    // — same code path, different source root.
    const bundlePrinter = await bundlePathOrUndefined(
      settings.bundle,
      "printer",
      settings.printerName,
    );
    const bundleProcess = await bundlePathOrUndefined(
      settings.bundle,
      "process",
      settings.processName,
    );
    const bundleFilamentNames = parseBundleFilamentNames(settings);
    const bundleFilamentPaths: string[] = [];
    for (const name of bundleFilamentNames) {
      const p = await bundlePathOrUndefined(settings.bundle, "filament", name);
      if (p) bundleFilamentPaths.push(p);
    }

    const printer = await materializeProfile({
      inputDir,
      filename: "printer.json",
      category: "machine",
      uploaded: tempProfiles?.printer,
      directPath: bundlePrinter,
      diskName: settings.printer,
      diskBase: basePath,
      diskCategoryDir: "printers",
      bundledProfilesPath,
    });
    printerPath = printer?.path;
    const printerId = printer ? printerIdentity(printer.profile) : null;
    presetPath = (await materializeProfile({
      inputDir,
      filename: "preset.json",
      category: "process",
      uploaded: tempProfiles?.preset,
      directPath: bundleProcess,
      diskName: settings.preset,
      diskBase: basePath,
      diskCategoryDir: "presets",
      bundledProfilesPath,
      printer: printerId,
    }))?.path;

    // Resolve filaments in plate order: each upload buffer (or each
    // comma-separated diskName, or each bundle filament path) becomes a
    // separate filament_N.json on disk. The CLI later joins them as
    // semicolon-separated --load-filaments arg.
    // Four input shapes, in priority order:
    //   1. tempProfiles.filaments[]      — N uploaded buffers
    //   2. bundleFilamentPaths           — N paths inside a stored bundle
    //   3. settings.filaments            — comma/semicolon-separated diskNames
    //   4. settings.filament             — legacy single diskName
    const uploadedFilaments = tempProfiles?.filaments ?? [];
    const diskFilamentNames = parseDiskFilamentNames(settings);
    const filamentSpecs: Array<{
      uploaded?: Buffer;
      directPath?: string;
      diskName?: string;
    }> =
      uploadedFilaments.length > 0
        ? uploadedFilaments.map((u) => ({ uploaded: u }))
        : bundleFilamentPaths.length > 0
        ? bundleFilamentPaths.map((p) => ({ directPath: p }))
        : diskFilamentNames.map((n) => ({ diskName: n }));
    for (let i = 0; i < filamentSpecs.length; i++) {
      const p = await materializeProfile({
        inputDir,
        filename: `filament_${i + 1}.json`,
        category: "filament",
        uploaded: filamentSpecs[i].uploaded,
        directPath: filamentSpecs[i].directPath,
        diskName: filamentSpecs[i].diskName,
        diskBase: basePath,
        diskCategoryDir: "filaments",
        bundledProfilesPath,
        printer: printerId,
        printerProfile: printer?.profile,
      });
      if (p) {
        filamentPaths.push(p.path);
        filaments.push(p);
      }
    }
    nozzleManual = parseNozzleManual(settings, filamentPaths.length, {
      rack: nozzleRack,
      printerProfile: printer?.profile,
    });
    // Nozzle Manual with no rack in the request: the CLI still needs the
    // rack as flags, so take it from the printer profile (nozzleLayout).
    if (nozzleManual && !cliRack) {
      cliRack = nozzleLayout(undefined, printer?.profile);
    }
  } catch (error) {
    await fs.rm(workdir, { recursive: true, force: true });
    throw error;
  }

  // CLI quirks (cli-quirks.ts): the pre-2.0 stamp, then the slot colors.
  // Bambu Studio CLI only; the OrcaSlicer image slices as it always did.
  const colors = await applyBambuCliQuirks(inPath, filaments.map((f) => f.profile), {
    processLoaded: Boolean(printerPath && presetPath),
    nozzleManual: nozzleManual !== undefined,
  });

  const args = buildSliceArgs({
    settings,
    filamentMap,
    nozzleManual,
    nozzleVolumeType,
    nozzleRack: cliRack,
    filamentColours: colors ?? undefined,
    remap,
    noSlice,
    printerPath,
    presetPath,
    filamentPaths,
    outputDir,
    inPath,
  });

  // Capture stdout + stderr so failure diagnostics survive the spawn-error
  // wrapper. The CLI prints the *reason* it rejected an input (range checks,
  // missing fields, profile compat failures) to stderr; we keep both streams
  // around so we can include them in the AppError that propagates to
  // Bambuddy. We also wire up `--pipe` to a per-request FIFO so the slicer's
  // structured JSON progress events land in the ProgressStore — Bambuddy
  // polls /slice/progress/:requestId in parallel with this call to drive
  // a live progress toast.
  let cliStdout = "";
  let cliStderr = "";
  const requestId = settings.requestId;
  let fifoPath: string | undefined;
  let progressReader: { close: () => void } | undefined;
  if (requestId) {
    progressStore.start(requestId);
    fifoPath = path.join(workdir, `progress.fifo`);
    try {
      // mkfifo isn't in node's fs API; shell out via the busybox/util-linux
      // binary that's present in every distro the sidecar runs on.
      await new Promise<void>((resolve, reject) => {
        execFile("mkfifo", [fifoPath as string], (err) => (err ? reject(err) : resolve()));
      });
      args.push("--pipe", fifoPath);
      progressReader = startProgressReader(fifoPath, requestId);
    } catch (err) {
      // FIFO creation is best-effort — if it fails (e.g. mkfifo missing,
      // unsupported FS), fall back to the no-progress path rather than
      // failing the slice.
      console.warn(`Progress FIFO setup failed: ${(err as Error).message}`);
      fifoPath = undefined;
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.env.ORCASLICER_PATH as string, args, {
        // Inherit env so DISPLAY / XDG_* etc. (used by some slicer plugins)
        // remain consistent with the previous execFile invocation.
        env: process.env,
      });
      // Buffer stdout/stderr — same 16MB cap the old execFile path used.
      const STDOUT_LIMIT = 16 * 1024 * 1024;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutLen = 0;
      let stderrLen = 0;
      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutLen + chunk.length <= STDOUT_LIMIT) {
          stdoutChunks.push(chunk);
          stdoutLen += chunk.length;
        }
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrLen + chunk.length <= STDOUT_LIMIT) {
          stderrChunks.push(chunk);
          stderrLen += chunk.length;
        }
      });
      child.on("error", reject);
      child.on("exit", (code, signal) => {
        cliStdout = Buffer.concat(stdoutChunks).toString("utf-8");
        cliStderr = Buffer.concat(stderrChunks).toString("utf-8");
        if (code === 0) {
          resolve();
        } else {
          const detail = signal ? `signal ${signal}` : `exit code ${code}`;
          reject(new Error(`Slicer process failed (${detail})`));
        }
      });
    });
  } catch (err) {
    if (progressReader) progressReader.close();
    if (requestId) progressStore.finish(requestId);
    const resultJsonPath = path.join(outputDir, "result.json");
    let json;
    try {
      const content = await fs.readFile(resultJsonPath, "utf-8");
      json = JSON.parse(content);
    } catch {
      await fs.rm(workdir, { recursive: true, force: true });
      throw new AppError(
        500,
        "Failed to slice the model",
        formatCliFailure(err, cliStdout, cliStderr),
      );
    }

    if (json?.error_string) {
      await fs.rm(workdir, { recursive: true, force: true });
      throw new AppError(
        500,
        `Slicing failed with error from slicer: ${json.error_string}`,
        formatCliFailure(err, cliStdout, cliStderr),
      );
    }

    await fs.rm(workdir, { recursive: true, force: true });
    throw new AppError(
      500,
      "Failed to slice the model",
      formatCliFailure(err, cliStdout, cliStderr),
    );
  }

  // Slice succeeded — close the progress reader and schedule the
  // request_id's grace cleanup so a final poll still sees the terminal
  // frame ("All done, Success" / total_percent=100).
  if (progressReader) progressReader.close();
  if (requestId) progressStore.finish(requestId);

  const files = await fs.readdir(outputDir);
  let resultFiles: string[];

  if (settings.exportType === "3mf") {
    resultFiles = files
      .filter((f) => f.toLowerCase().endsWith(".3mf"))
      .map((f) => path.join(outputDir, f));
  } else {
    resultFiles = files
      .filter((f) => f.toLowerCase().endsWith(".gcode"))
      .map((f) => path.join(outputDir, f));
  }

  return { gcodes: resultFiles, workdir };
}

/**
 * Extract metadata (print time, filament used) from a G-code or 3MF file.
 * @param filePath The path to the file.
 * @returns The extracted metadata.
 */
export async function getMetaDataFromFile(
  filePath: string,
): Promise<SliceMetaData> {
  let data = {
    printTime: 0,
    filamentUsedG: 0,
    filamentUsedMm: 0,
  };

  if (filePath.endsWith(".gcode")) {
    try {
      const content = await fs.readFile(filePath, "utf-8");
      data = parseMetaDataFromString(content);
    } catch (error) {
      console.error(
        "Failed to read G-code file for metadata extraction:",
        error,
      );
    }
  } else if (filePath.endsWith(".3mf")) {
    try {
      const dir = await Open.file(filePath);
      for (const file of dir.files.filter((f) => f.path.endsWith(".gcode"))) {
        const content = (await file.buffer()).toString("utf-8");
        const metaData = parseMetaDataFromString(content);
        data.printTime += metaData.printTime;
        data.filamentUsedG += metaData.filamentUsedG;
        data.filamentUsedMm += metaData.filamentUsedMm;
      }
    } catch (error) {
      console.error("Failed to read 3MF file for metadata extraction:", error);
    }
  }

  return data;
}

/**
 * Build a useful `causeMessage` for an AppError when the slicer CLI exited
 * non-zero. The default `execFile` error message is just
 * `Command failed: <full cmdline>` — useless for diagnosing why the slicer
 * rejected the input. Slicer CLIs print actual reasons (range checks,
 * profile compat failures, missing keys) to **stderr**, occasionally with
 * additional context on stdout. Combine them, prefer stderr (where the
 * meaningful diagnostic lives), and trim aggressively so massive G-code
 * dumps from successful-but-late failures don't blow out the response.
 */
/**
 * Spawn a non-blocking reader for the slicer's progress FIFO. Each line
 * is parsed and pushed into the ProgressStore. Returns a closer; the
 * caller is responsible for invoking it on slice exit (success OR
 * failure) so the read stream doesn't leak.
 *
 * The FIFO is opened *after* `--pipe` is on the args list — orca creates
 * the writer side when it spawns, and createReadStream on a missing FIFO
 * would ENOENT. mkfifo runs synchronously beforehand so the read open
 * always finds the FIFO present even if the slicer is slow to attach.
 */
export function startProgressReader(
  fifoPath: string,
  requestId: string,
): { close: () => void } {
  let buffer = "";
  let closed = false;
  // Opening the FIFO's read end ('r' = O_RDONLY) blocks until the slicer
  // opens the write end, and Node runs that open() in one of libuv's four
  // worker threads. A non-blocking open would see EOF at once, before the
  // slicer has started, and lose all progress; so the open blocks, and
  // close() releases it when the slicer never got that far (bambuddy#3805).
  const stream = createReadStream(fifoPath, {
    flags: "r",
    encoding: "utf-8",
  });
  stream.on("data", (chunk: string | Buffer) => {
    if (closed) return;
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const parsed = parseProgressLine(line);
      if (parsed) {
        progressStore.update(requestId, {
          stage: parsed.stage ?? "",
          totalPercent: parsed.totalPercent ?? 0,
          platePercent: parsed.platePercent ?? 0,
          plateIndex: parsed.plateIndex ?? 0,
          plateCount: parsed.plateCount ?? 0,
        });
      }
    }
  });
  stream.on("error", (err) => {
    // Reader errors must not bubble — progress is best-effort. Common
    // case: slicer exits before writing anything, FIFO read end gets
    // EBADF when we close the write side without flushing.
    console.warn(`Progress FIFO read error (${requestId}): ${err.message}`);
  });
  return {
    close: () => {
      closed = true;
      // The slicer may never have opened the write end: it exited first, or
      // its build ignores --pipe (Bambu Studio and OrcaSlicer only write the
      // pipe on Linux). The read open() above is then still blocked in a
      // worker thread, and destroy() can't cancel it; four of those and every
      // fs call in the sidecar, /health included, waits forever. Opening the
      // write end once lets that open() return, and the reader sees EOF.
      // ENXIO (no reader waiting) and ENOENT (FIFO gone) leave nothing to do.
      try {
        closeSync(openSync(fifoPath, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK));
      } catch {
        // nothing was waiting on the FIFO
      }
      stream.destroy();
    },
  };
}

function formatCliFailure(
  err: unknown,
  stdout: string,
  stderr: string,
): string {
  const head = err instanceof Error ? err.message : String(err);
  const stderrTrim = stderr.trim();
  const stdoutTrim = stdout.trim();
  const parts: string[] = [head];
  if (stderrTrim) parts.push(`stderr: ${truncate(stderrTrim, 4096)}`);
  if (stdoutTrim) parts.push(`stdout: ${truncate(stdoutTrim, 4096)}`);
  return parts.join("\n");
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}… [truncated ${s.length - max} chars]` : s;
}

/**
 * The OrcaSlicer / BambuStudio CLI arguments for one slice, minus the
 * optional `--pipe` progress FIFO, which needs the workdir to exist.
 *
 * Pure, so the argument list can be checked without spawning a slicer.
 */
export function buildSliceArgs(opts: {
  settings: SlicingSettings;
  filamentMap?: string[];
  nozzleManual?: NozzleManualMap;
  nozzleVolumeType?: string[];
  nozzleRack?: NozzleRack;
  filamentColours?: string[];
  remap?: FilamentRemap;
  noSlice?: boolean;
  printerPath?: string;
  presetPath?: string;
  filamentPaths: string[];
  outputDir: string;
  inPath: string;
}): string[] {
  const {
    settings,
    filamentMap,
    nozzleManual,
    nozzleVolumeType,
    nozzleRack,
    remap,
    noSlice,
    printerPath,
    presetPath,
    filamentPaths,
    outputDir,
    inPath,
  } = opts;
  const args: string[] = [];

  if (settings.exportType === "3mf") {
    args.push("--export-3mf", "result.3mf");
  }

  // A remap needs one colour per new slot; it replaces the quirk's colours.
  const filamentColours = remap ? remap.colours : opts.filamentColours;

  if (!noSlice) {
    const sliceArg = settings.plate === undefined ? "1" : settings.plate;
    args.push("--slice", sliceArg);
  }

  if (settings.arrange !== undefined) {
    args.push("--arrange", settings.arrange ? "1" : "0");
  }

  if (settings.orient !== undefined) {
    args.push("--orient", settings.orient ? "1" : "0");
  }

  if (printerPath && presetPath) {
    args.push("--load-settings", `${printerPath};${presetPath}`);
  }

  if (filamentPaths.length > 0) {
    // OrcaSlicer / BambuStudio CLI expects ALL filament profiles in a single
    // --load-filaments arg, semicolon-separated, in plate slot order.
    // With a remap, the uploaded profiles are the new physical slots and
    // every mixed slot after them gets an empty entry, which
    // --load-defaultfila fills (the remap then copies each mix's preset
    // from its first component).
    const padding = remap
      ? Array(Math.max(0, remap.colours.length - filamentPaths.length)).fill("")
      : [];
    args.push("--load-filaments", [...filamentPaths, ...padding].join(";"));
  }

  if (remap) {
    args.push("--load-defaultfila");
  }

  if (filamentColours && filamentColours.length > 0) {
    // The slot colors, one per loaded filament (bambuddy#3825). Without them
    // the CLI drops the prime tower whenever every slot uses the same preset;
    // with them it also recomputes the flush volumes, as the GUI does.
    args.push("--filament-colour", filamentColours.join(";"));
  }

  if (remap) {
    // Spellings checked against the 02.09.02.62 CLI: dashes (underscores are
    // "Invalid option"), string lists joined by ";", and bool lists only as
    // one "--flag=0,1" argument (a separate value is read as the input file).
    const bools = (values: boolean[]) =>
      values.map((v) => (v ? "1" : "0")).join(",");
    args.push("--filament-mixed-components", remap.components.join(";"));
    args.push("--filament-mixed-sublayer-ratios", remap.ratios.join(";"));
    args.push("--filament-mixed-gradient-range", remap.gradientRange.join(";"));
    if (remap.gradientCurve.some((c) => c !== "")) {
      args.push(
        "--filament-mixed-gradient-curve",
        remap.gradientCurve.join(";"),
      );
    }
    args.push(`--filament-is-mixed=${bools(remap.isMixed)}`);
    args.push(`--filament-mixed-gradient=${bools(remap.gradient)}`);
    args.push("--old-to-new-filament-map", remap.oldToNew.join(","));
  }

  if (nozzleManual) {
    // H3C / multi-nozzle rack. Flag names checked against Bambu Studio
    // v02.09.02.65 src/BambuStudio.cpp (the Nozzle Manual argv around the
    // debug setup, and the guard that exits CLI_INVALID_PARAMS unless
    // filament_map, filament_nozzle_map, filament_volume_map,
    // extruder_nozzle_count and extruder_nozzle_volume_type are all set):
    //   filamentExtruderMap -> --filament-map          (config filament_map,
    //                           1-based extruder id; there is no
    //                           --filament-extruder-map)
    //   filamentMapMode     -> --filament-map-mode     "Nozzle Manual"
    //                           (PrintConfig.hpp FilamentMapMode enum key;
    //                           "Manual" is the dual-nozzle mode and is not
    //                           written on this path)
    //   filamentNozzleMap   -> --filament-nozzle-map   (config filament_nozzle_map,
    //                           0-based index into the rack's hotends across
    //                           all extruders, sent as given; see
    //                           parseNozzleManual)
    //   filamentVolumeMap   -> --filament-volume-map   (config filament_volume_map,
    //                           NozzleVolumeType: 0 Standard, 1 High Flow,
    //                           2 Hybrid, 3 TPU High Flow, 4 TPU285,
    //                           5 E3D High Flow)
    // Integer lists are joined with ",". The CLI's own sample uses commas;
    // a ";" on an enum list crashes 02.09.02.62 and .65, so it is never
    // written. Values are argv entries to spawn(), not a shell command.
    args.push("--filament-map", nozzleManual.extruders.join(","));
    args.push("--filament-map-mode", "Nozzle Manual");
    args.push("--filament-nozzle-map", nozzleManual.nozzles.join(","));
    args.push("--filament-volume-map", nozzleManual.volumes.join(","));
  } else if (filamentMap && filamentMap.length > 0) {
    // Dual-nozzle printers: the CLI reads `filament_map` only from this flag
    // (a value in the process config or the 3MF is ignored), and only in
    // Manual mode -- the auto modes regroup the filaments themselves.
    args.push("--filament-map", filamentMap.join(","));
    args.push("--filament-map-mode", "Manual");
  }

  const volumeTypes =
    nozzleVolumeType && nozzleVolumeType.length > 0
      ? nozzleVolumeType
      : nozzleRack
        ? rackNozzleVolumeTypes(nozzleRack)
        : undefined;
  if (volumeTypes) {
    // Without it the CLI slices every extruder as Standard, whatever nozzle
    // the printer has fitted (bambuddy#3136). A rack without one gets what
    // Bambu Studio writes for it (rackNozzleVolumeTypes).
    args.push("--nozzle-volume-type", volumeTypes.join(","));
  }

  if (nozzleRack) {
    // The hotends of a rack printer (bambuddy#3987): an H3C is one extruder
    // with nine, and a filament prints on the hotend whose type it needs
    // (TPU 2.85mm only on the TPU285 one). Without these the CLI slices for
    // one Standard hotend and the printer refuses the file. Enum lists take
    // "," -- ";" made the 02.09.02.62 and .65 CLIs crash.
    args.push("--extruder-nozzle-count", nozzleRack.counts.join(","));
    args.push("--extruder-nozzle-volume-type", nozzleRack.volumeTypes.join(","));
    if (nozzleRack.diameters) {
      args.push("--extruder-nozzle-diameter", nozzleRack.diameters.join(","));
    }
  }

  if (settings.bedType) {
    args.push("--curr-bed-type", settings.bedType);
  }

  if (settings.multicolorOnePlate) {
    args.push("--allow-multicolor-oneplate");
  }

  args.push("--allow-newer-file");
  args.push("--outputdir", outputDir);

  args.push(inPath);

  return args;
}

/**
 * A renumbering of the project's filament slots for the CLI's remap mode
 * (bambuddy#3919). `oldToNew` has one 1-based new slot per old slot; every
 * other list has one entry per new slot.
 */
export interface FilamentRemap {
  oldToNew: number[];
  colours: string[];
  isMixed: boolean[];
  components: string[];
  ratios: string[];
  gradient: boolean[];
  gradientRange: string[];
  gradientCurve: string[];
}

const HEX_COLOUR = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const isBools = (v: unknown): v is boolean[] =>
  Array.isArray(v) && v.every((x) => typeof x === "boolean");

/**
 * Parse `settings.filamentRemap`, or undefined when it is absent. `uploaded`
 * is the number of filament profiles sent: the new physical slots, which can
 * never be more than the new slots.
 */
export function parseFilamentRemap(
  settings: SlicingSettings,
  uploaded: number,
): FilamentRemap | undefined {
  const raw = settings.filamentRemap;
  if (raw === undefined || raw === "") return undefined;
  const invalid = (why: string) =>
    new AppError(400, "Invalid filamentRemap", why);

  let parsed: Partial<FilamentRemap>;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw invalid("filamentRemap must be JSON");
  }
  const { oldToNew, colours, isMixed, components, ratios } = parsed;
  const { gradient, gradientRange, gradientCurve } = parsed;
  if (
    !Array.isArray(oldToNew) ||
    !oldToNew.every((x) => Number.isInteger(x)) ||
    !isStrings(colours) ||
    !isBools(isMixed) ||
    !isStrings(components) ||
    !isStrings(ratios) ||
    !isBools(gradient) ||
    !isStrings(gradientRange) ||
    !isStrings(gradientCurve)
  ) {
    throw invalid(
      "filamentRemap needs oldToNew, colours, isMixed, components, ratios, " +
        "gradient, gradientRange and gradientCurve",
    );
  }
  const slots = colours.length;
  const lists = [isMixed, components, ratios, gradient, gradientRange];
  if ([...lists, gradientCurve].some((list) => list.length !== slots)) {
    throw invalid(`every per-slot list must have ${slots} entries`);
  }
  if (!colours.every((c) => HEX_COLOUR.test(c))) {
    throw invalid("colours must be #RRGGBB or #RRGGBBAA");
  }
  if (!oldToNew.every((n) => n >= 1 && n <= slots)) {
    throw invalid(`oldToNew must map every old slot to 1..${slots}`);
  }
  if (uploaded > slots) {
    throw invalid(`${uploaded} filament profiles for ${slots} slots`);
  }
  return parsed as FilamentRemap;
}

/** Whether to export without slicing; only with exportType "3mf". */
export function parseNoSlice(settings: SlicingSettings): boolean {
  const raw = settings.noSlice;
  const on = raw === true || raw === "true" || raw === "1";
  if (on && settings.exportType !== "3mf") {
    throw new AppError(
      400,
      "noSlice needs exportType 3mf",
      "Without slicing, only the 3MF project can be exported",
    );
  }
  return on;
}

/**
 * Parse `settings.filamentMap` into one extruder id per filament.
 *
 * Returns undefined when no map was given, which leaves the CLI arguments
 * untouched. A map that is present but malformed is the caller's error and
 * answered with a 400, rather than guessed at: a wrong map prints the wrong
 * colours, which is worse than a refused slice.
 */
export function parseFilamentMap(
  settings: SlicingSettings,
): string[] | undefined {
  const raw = settings.filamentMap;
  if (raw === undefined || raw === null) return undefined;
  const entries = String(raw)
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
  if (entries.length === 0) return undefined;
  for (const e of entries) {
    if (!/^[1-9][0-9]*$/.test(e)) {
      throw new AppError(
        400,
        `Invalid filamentMap "${String(raw)}"`,
        "filamentMap must list one 1-based extruder id per filament, e.g. \"1,2\"",
      );
    }
  }
  return entries;
}

/**
 * Nozzle Manual routing for a multi-nozzle rack (H3C). The integers are the
 * ones the CLI receives, with no renumbering. `nozzles` are 0-based hotend
 * indexes (see parseNozzleManual).
 */
export interface NozzleManualMap {
  extruders: string[];
  nozzles: string[];
  volumes: string[];
}

const NOZZLE_MANUAL_MODE = "Nozzle Manual";

function isBlank(raw: unknown): boolean {
  return raw === undefined || raw === null || String(raw).trim() === "";
}

function listBlank(raw: unknown): boolean {
  if (isBlank(raw)) return true;
  return (
    String(raw)
      .split(/[,;]/)
      .map((e) => e.trim())
      .filter((e) => e.length > 0).length === 0
  );
}

function integerList(
  raw: unknown,
  field: string,
  allowZero: boolean,
): string[] {
  const invalid = (detail: string) =>
    new AppError(400, "Invalid nozzle manual map", detail);
  if (isBlank(raw)) {
    throw invalid(
      `${field} is required with filamentMapMode "${NOZZLE_MANUAL_MODE}"`,
    );
  }
  const entries = String(raw)
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
  if (entries.length === 0) {
    throw invalid(
      `${field} is required with filamentMapMode "${NOZZLE_MANUAL_MODE}"`,
    );
  }
  const pattern = allowZero ? /^(0|[1-9][0-9]*)$/ : /^[1-9][0-9]*$/;
  for (const e of entries) {
    if (!pattern.test(e)) {
      const shown = e.length > 32 ? `${e.slice(0, 32)}…` : e;
      throw invalid(
        allowZero
          ? `${field} must be a comma-separated list of integers, got "${shown}"`
          : `${field} must be a comma-separated list of 1-based extruder ids, got "${shown}"`,
      );
    }
  }
  return entries;
}

// NozzleVolumeType (PrintConfig.hpp): 0 Standard, 1 High Flow, 2 Hybrid,
// 3 TPU High Flow, 4 TPU285, 5 E3D High Flow.
const MAX_FILAMENT_VOLUME_TYPE = 5;

/** A profile value that may be a JSON array or a comma/semicolon list. */
function profileList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.flatMap((v) => listOf(v));
  return listOf(raw);
}

/**
 * The rack a Nozzle Manual slice is routed onto: the one sent with the
 * request, else one read from the printer profile's `extruder_nozzle_count`
 * and `extruder_nozzle_volume_type`.
 *
 * Either way the rack must reach the CLI as `--extruder-nozzle-count` and
 * `--extruder-nozzle-volume-type`: the 02.09.02.65 CLI checks those keys on
 * its command-line config only (BambuStudio.cpp, `m_extra_config.has(...)`
 * in the Nozzle Manual guard) and exits CLI_INVALID_PARAMS without them,
 * whatever the loaded printer preset holds. So `sliceModel` passes a rack
 * read from the profile on as flags. No rack anywhere is a 400 here instead
 * of that CLI failure.
 */
export function nozzleLayout(
  rack: NozzleRack | undefined,
  printerProfile: ProfileJson | undefined,
  flavor: string | undefined = process.env.SLICER_FLAVOR,
): NozzleRack {
  if (rack) return rack;
  const counts = profileList(printerProfile?.extruder_nozzle_count);
  const types = profileList(printerProfile?.extruder_nozzle_volume_type);
  const missing = [
    counts.length === 0 ? "extruder_nozzle_count" : null,
    types.length === 0 ? "extruder_nozzle_volume_type" : null,
  ].filter((k): k is string => k !== null);
  if (missing.length > 0) {
    throw new AppError(
      400,
      "Invalid nozzle manual map",
      `filamentMapMode "${NOZZLE_MANUAL_MODE}" needs the printer's nozzle count and nozzle volume types, ` +
        `but the printer profile has no ${missing.join(" or ")}. ` +
        "Send extruderNozzleCount and extruderNozzleVolumeType, or use a printer profile that sets them.",
    );
  }
  try {
    return parseNozzleRack(
      {
        extruderNozzleCount: counts.join(","),
        extruderNozzleVolumeType: types.join(","),
      },
      flavor,
    )!;
  } catch (err) {
    if (err instanceof AppError) {
      throw new AppError(
        400,
        "Invalid nozzle manual map",
        `The printer profile's nozzle data is unusable: ${err.causeMessage ?? err.message}`,
      );
    }
    throw err;
  }
}

/**
 * Parse the H3C Nozzle Manual fields, or undefined when none were sent.
 *
 * `filamentCount` is the number of filament profiles loaded for the slice.
 * Each list must be that long. Anything else is a 400: a mode other than
 * "Nozzle Manual", a token that is not an integer, a list of the wrong
 * length, or a dual-nozzle `filamentMap` sent alongside this mode.
 *
 * The values are range-checked against the printer's nozzles (`hardware`:
 * the request's rack, else the printer profile; see `nozzleLayout`):
 * extruder ids 1..extruder count, nozzle indexes 0..nozzle count - 1,
 * volume types 0-5. No nozzle data at all is a 400 too.
 *
 * Nozzle indexes are 0-based, as Bambu Studio 02.09.02.65 reads them: the
 * CLI indexes its hotend list (one entry per hotend, all extruders in order)
 * with the value directly and refuses `>= nozzle count`
 * (ToolOrdering.cpp, Nozzle Manual branch of get_recommended_filament_maps;
 * MultiNozzleUtils.cpp resolve_manual_nozzle_map_to_index). The CLI's own
 * sample sends "0,0,3,4,1,5,2,6" for 1+6 hotends, and an H3C project saved
 * by the GUI keeps its TPU285 hotend (the 8th) as 7. On an H3C rack of 9,
 * hotend 9 is index 8. When any value is not a usable index, the CLI reads
 * the whole map as grouping keys instead and moves each group to the first
 * free hotend of the right type, so a filament can print on a hotend nobody
 * picked. An out-of-range value is refused here rather than left to that. The returned tokens
 * are what `buildSliceArgs` joins with commas; the raw string is never placed
 * on the command line.
 */
export function parseNozzleManual(
  settings: SlicingSettings,
  filamentCount: number,
  hardware: { rack?: NozzleRack; printerProfile?: ProfileJson; flavor?: string } = {},
): NozzleManualMap | undefined {
  const modeBlank = isBlank(settings.filamentMapMode);
  const listsBlank =
    listBlank(settings.filamentExtruderMap) &&
    listBlank(settings.filamentNozzleMap) &&
    listBlank(settings.filamentVolumeMap);
  if (modeBlank && listsBlank) return undefined;

  const invalid = (detail: string) =>
    new AppError(400, "Invalid nozzle manual map", detail);
  const mode = isBlank(settings.filamentMapMode)
    ? ""
    : String(settings.filamentMapMode).trim();
  if (mode !== NOZZLE_MANUAL_MODE) {
    throw invalid(`filamentMapMode must be "${NOZZLE_MANUAL_MODE}"`);
  }
  if (parseFilamentMap(settings)) {
    throw invalid(
      "Leave filamentMap unset. Nozzle Manual reads the extruder id from filamentExtruderMap.",
    );
  }
  const extruders = integerList(
    settings.filamentExtruderMap,
    "filamentExtruderMap",
    false,
  );
  const nozzles = integerList(
    settings.filamentNozzleMap,
    "filamentNozzleMap",
    true,
  );
  const volumes = integerList(
    settings.filamentVolumeMap,
    "filamentVolumeMap",
    true,
  );
  if (
    extruders.length !== filamentCount ||
    nozzles.length !== filamentCount ||
    volumes.length !== filamentCount
  ) {
    throw invalid(
      `filamentExtruderMap, filamentNozzleMap and filamentVolumeMap must each have ${filamentCount} entries, one per filament, got ${extruders.length}, ${nozzles.length} and ${volumes.length}`,
    );
  }
  volumes.forEach((v, i) => {
    if (Number(v) > MAX_FILAMENT_VOLUME_TYPE) {
      throw invalid(
        `filamentVolumeMap entry ${i + 1} is ${v}; volume types run from 0 to ${MAX_FILAMENT_VOLUME_TYPE} (0 Standard, 1 High Flow, 2 Hybrid, 3 TPU High Flow, 4 TPU285, 5 E3D High Flow)`,
      );
    }
  });
  const layout = nozzleLayout(hardware.rack, hardware.printerProfile, hardware.flavor);
  const extruderCount = layout.counts.length;
  const nozzleCount = layout.counts.reduce((a, b) => a + b, 0);
  extruders.forEach((e, i) => {
    if (Number(e) > extruderCount) {
      throw invalid(
        `filamentExtruderMap entry ${i + 1} is extruder ${e}, but the printer has ${extruderCount} extruder${extruderCount === 1 ? "" : "s"} (ids 1 to ${extruderCount})`,
      );
    }
  });
  nozzles.forEach((n, i) => {
    if (Number(n) >= nozzleCount) {
      throw invalid(
        `filamentNozzleMap entry ${i + 1} is nozzle ${n}, but the printer has ${nozzleCount} nozzle${nozzleCount === 1 ? "" : "s"}. Indexes are 0-based, so they run from 0 to ${nozzleCount - 1}`,
      );
    }
  });
  return { extruders, nozzles, volumes };
}

// The flows the CLI's `nozzle_volume_type` takes in both BambuStudio and
// OrcaSlicer, spelt as the enum names it parses.
const NOZZLE_VOLUME_TYPES = new Map(
  ["Standard", "High Flow"].map((name) => [name.toLowerCase(), name]),
);

// What a rack printer's extruder is when its hotends differ (bambuddy#3987):
// Bambu Studio's own value for an H3C with a TPU285 hotend. BambuStudio only.
const MIXED_NOZZLE_VOLUME_TYPE = "Hybrid";

// The types one hotend of a rack can be, as the BambuStudio CLI spells them
// for `extruder_nozzle_volume_type`.
const RACK_NOZZLE_VOLUME_TYPES = new Map(
  ["Standard", "High Flow", "TPU High Flow", "TPU285", "E3D High Flow"].map(
    (name) => [name.toLowerCase(), name],
  ),
);

/**
 * Each extruder's `nozzle_volume_type` for a rack: its hotends' type when they
 * all have one, else "Hybrid", as Bambu Studio writes it for an H3C with a
 * TPU285 hotend among Standard ones. Derived here rather than sent by the
 * caller, so a caller can send a rack without risking a 400 from an older
 * sidecar that knows neither the rack nor "Hybrid".
 */
export function rackNozzleVolumeTypes(rack: NozzleRack): string[] {
  const out: string[] = [];
  let next = 0;
  for (const count of rack.counts) {
    const own = new Set(rack.volumeTypes.slice(next, next + count));
    next += count;
    out.push(own.size === 1 ? [...own][0] : MIXED_NOZZLE_VOLUME_TYPE);
  }
  return out;
}

/** The hotends of a rack printer, for the CLI's `extruder_nozzle_*` options. */
export interface NozzleRack {
  // Hotends per extruder, in extruder order.
  counts: number[];
  // One type per hotend, extruders in order, each extruder's in rack order.
  volumeTypes: string[];
  // One diameter per hotend, same order; undefined when not given.
  diameters?: string[];
}

function listOf(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  return String(raw)
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
}

/**
 * Parse `extruderNozzleCount`, `extruderNozzleVolumeType` and
 * `extruderNozzleDiameter` into a rack.
 *
 * Returns undefined when no rack was given, which leaves the CLI arguments
 * untouched. Anything the CLI could misread is a 400: a count that is not a
 * whole number, a type it does not know, lists that do not add up, or a rack
 * on the OrcaSlicer image, whose CLI was never checked with these options.
 */
export function parseNozzleRack(
  settings: SlicingSettings,
  flavor: string | undefined = process.env.SLICER_FLAVOR,
): NozzleRack | undefined {
  const counts = listOf(settings.extruderNozzleCount);
  const types = listOf(settings.extruderNozzleVolumeType);
  const diameters = listOf(settings.extruderNozzleDiameter);
  if (counts.length === 0 && types.length === 0 && diameters.length === 0) {
    return undefined;
  }
  const invalid = (detail: string) =>
    new AppError(400, "Invalid nozzle rack", detail);
  if (!bambuCliQuirksApply(flavor)) {
    throw invalid("A nozzle rack is only supported by the BambuStudio sidecar");
  }
  const parsedCounts = counts.map((c) => {
    if (!/^[1-9]\d*$/.test(c)) {
      throw invalid(`extruderNozzleCount must list whole numbers, got "${c}"`);
    }
    return Number(c);
  });
  if (parsedCounts.length === 0) {
    throw invalid("extruderNozzleCount is required with a nozzle rack");
  }
  const total = parsedCounts.reduce((a, b) => a + b, 0);
  if (types.length !== total) {
    throw invalid(
      `extruderNozzleVolumeType must list one type per hotend (${total}), got ${types.length}`,
    );
  }
  const volumeTypes = types.map((t) => {
    const name = RACK_NOZZLE_VOLUME_TYPES.get(t.toLowerCase());
    if (!name) {
      throw invalid(
        `Unknown hotend type "${t}"; expected one of ${[...RACK_NOZZLE_VOLUME_TYPES.values()].join(", ")}`,
      );
    }
    return name;
  });
  if (diameters.length > 0) {
    if (diameters.length !== total) {
      throw invalid(
        `extruderNozzleDiameter must list one diameter per hotend (${total}), got ${diameters.length}`,
      );
    }
    for (const d of diameters) {
      if (!/^\d+(\.\d+)?$/.test(d) || Number(d) <= 0) {
        throw invalid(`extruderNozzleDiameter must list diameters in mm, got "${d}"`);
      }
    }
  }
  return {
    counts: parsedCounts,
    volumeTypes,
    diameters: diameters.length > 0 ? diameters : undefined,
  };
}

/**
 * Parse `settings.nozzleVolumeType` into one flow per extruder.
 *
 * Returns undefined when none was given, which leaves the CLI arguments
 * untouched. An unknown flow is answered with a 400 rather than dropped: the
 * CLI would fall back to Standard, which is the very mismatch this is for.
 */
export function parseNozzleVolumeType(
  settings: SlicingSettings,
): string[] | undefined {
  const raw = settings.nozzleVolumeType;
  if (raw === undefined || raw === null) return undefined;
  const entries = String(raw)
    .split(/[,;]/)
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
  if (entries.length === 0) return undefined;
  return entries.map((e) => {
    const name = NOZZLE_VOLUME_TYPES.get(e.toLowerCase());
    if (!name) {
      throw new AppError(
        400,
        `Invalid nozzleVolumeType "${String(raw)}"`,
        'nozzleVolumeType must list "Standard" or "High Flow" per extruder, e.g. "High Flow,Standard"',
      );
    }
    return name;
  });
}

export function parseDiskFilamentNames(settings: SlicingSettings): string[] {
  // settings.filaments wins over the legacy single settings.filament so a
  // multi-color caller can drop the legacy field without it sneaking back in.
  if (settings.filaments && settings.filaments.length > 0) {
    return settings.filaments
      .split(/[,;]/)
      .map((n) => n.trim())
      .filter((n) => n.length > 0);
  }
  if (settings.filament && settings.filament.length > 0) {
    return [settings.filament];
  }
  return [];
}

export function parseBundleFilamentNames(settings: SlicingSettings): string[] {
  // Mirrors parseDiskFilamentNames but reads the bundle-specific fields.
  // Exists as a separate function rather than overloading filaments/filament
  // because the bundle path may want to coexist with legacy disk-name input
  // (e.g. printer/process from bundle, single legacy filament from disk).
  if (settings.filamentNames && settings.filamentNames.length > 0) {
    return settings.filamentNames
      .split(/[,;]/)
      .map((n) => n.trim())
      .filter((n) => n.length > 0);
  }
  if (settings.filamentName && settings.filamentName.length > 0) {
    return [settings.filamentName];
  }
  return [];
}

// Convenience wrapper that returns undefined when either the bundle id or
// preset name is missing — lets the caller pass the result straight to
// materializeProfile's `directPath`, where undefined means "no bundle
// source, fall back to upload/disk lookup as usual".
async function bundlePathOrUndefined(
  bundleId: string | undefined,
  category: "printer" | "process" | "filament",
  presetName: string | undefined,
): Promise<string | undefined> {
  if (!bundleId || !presetName) return undefined;
  return await resolveBundlePresetPath(bundleId, category, presetName);
}

/**
 * Pull print time and filament usage out of a G-code header.
 *
 * The two slicers write the same facts in different words, and only
 * OrcaSlicer's spelling was ever handled:
 *
 *   OrcaSlicer     ; filament used [mm] = 237.97
 *                  ; filament used [g] = 0.72
 *   BambuStudio    ; total filament length [mm] : 240.69
 *                  ; total filament weight [g] : 0.72
 *
 * So every slice through the BambuStudio image reported
 * `X-Filament-Used-G: 0` and `X-Filament-Used-Mm: 0`. Print time survived by
 * luck -- BambuStudio happens to write "total estimated time:", which the
 * first pattern already matched -- which is why the gap went unnoticed:
 * the response looked populated.
 *
 * Patterns are tried in order and the first that matches wins. Anchoring on
 * the full label matters: the CONFIG_BLOCK further down the same file is full
 * of `filament_*` keys that a looser pattern would happily match.
 */
const PRINT_TIME_PATTERNS = [
  // BambuStudio, and OrcaSlicer's "; model printing time: ...; total estimated time: ..."
  /total estimated time:\s*((?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?)/i,
  // PrusaSlicer-descended spelling, still emitted by some OrcaSlicer builds
  /; estimated printing time \(normal mode\) =\s*((?:(\d+)d\s*)?(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?)/i,
];

// A print with several filaments gets one value per filament on the same
// line: "; total filament weight [g] : 18.40,18.33" (BambuStudio) or
// "; filament used [g] = 18.40, 18.33" (OrcaSlicer). The print's total is
// their sum (bambuddy#3764).
const NUMBER_LIST = String.raw`(\d+(?:\.\d+)?(?:[ \t]*,[ \t]*\d+(?:\.\d+)?)*)`;

const FILAMENT_MM_PATTERNS = [
  new RegExp(String.raw`; filament used \[mm\] =[ \t]*` + NUMBER_LIST),
  new RegExp(String.raw`; total filament length \[mm\][ \t]*:[ \t]*` + NUMBER_LIST),
];

const FILAMENT_G_PATTERNS = [
  new RegExp(String.raw`; filament used \[g\] =[ \t]*` + NUMBER_LIST),
  new RegExp(String.raw`; total filament weight \[g\][ \t]*:[ \t]*` + NUMBER_LIST),
];

function summedNumbers(content: string, patterns: RegExp[]): number {
  for (const pattern of patterns) {
    const match = content.match(pattern);
    if (match) {
      const total = match[1]
        .split(",")
        .reduce((sum, value) => sum + parseFloat(value), 0);
      return Math.round(total * 100) / 100;
    }
  }
  return 0;
}

function parseDuration(content: string, patterns: RegExp[]): number {
  for (const pattern of patterns) {
    const match = content.match(pattern);
    if (!match) continue;
    const days = parseInt(match[2] || "0");
    const hours = parseInt(match[3] || "0");
    const minutes = parseInt(match[4] || "0");
    const seconds = parseInt(match[5] || "0");
    return days * 86400 + hours * 3600 + minutes * 60 + seconds;
  }
  return 0;
}

function parseMetaDataFromString(content: string): SliceMetaData {
  try {
    return {
      printTime: parseDuration(content, PRINT_TIME_PATTERNS),
      filamentUsedG: summedNumbers(content, FILAMENT_G_PATTERNS),
      filamentUsedMm: summedNumbers(content, FILAMENT_MM_PATTERNS),
    };
  } catch (err) {
    console.error("Failed to parse metadata from string:", err);
    return { printTime: 0, filamentUsedG: 0, filamentUsedMm: 0 };
  }
}

interface MaterializeProfileArgs {
  inputDir: string;
  filename: string;
  category: ProfileCategory;
  uploaded: Buffer | undefined;
  // Pre-resolved on-disk path. Used by the bundle selector to point at a
  // file inside DATA_PATH/bundles/<id>/<category>/. Skips diskName's
  // implicit "<base>/<categoryDir>/<name>.json" composition because the
  // bundle layout doesn't follow that flat shape.
  directPath?: string | undefined;
  diskName: string | undefined;
  diskBase: string;
  diskCategoryDir: string;
  bundledProfilesPath: string | undefined;
  // The printer preset already materialised for this slice, for the
  // process and filament ones (see acceptPrinterParent).
  printer?: PrinterIdentity | null;
  // Its resolved profile, for the filament ones (see nameFilamentVariants).
  printerProfile?: ProfileJson;
}

async function materializeProfile(
  args: MaterializeProfileArgs,
): Promise<{ path: string; profile: ProfileJson } | undefined> {
  let raw: string;
  let isUserUpload: boolean;

  if (args.uploaded && args.uploaded.length > 0) {
    raw = args.uploaded.toString("utf-8");
    isUserUpload = true;
  } else if (args.directPath) {
    try {
      raw = await fs.readFile(args.directPath, "utf-8");
    } catch (err) {
      throw new AppError(
        500,
        `Failed to read ${args.category} profile from bundle: ${args.directPath}`,
        err instanceof Error ? err.message : String(err),
      );
    }
    isUserUpload = false;
  } else if (args.diskName) {
    const diskPath = path.join(
      args.diskBase,
      args.diskCategoryDir,
      `${args.diskName}.json`,
    );
    try {
      raw = await fs.readFile(diskPath, "utf-8");
    } catch (err) {
      throw new AppError(
        500,
        `Failed to read stored ${args.category} profile "${args.diskName}"`,
        err instanceof Error ? err.message : String(err),
      );
    }
    isUserUpload = false;
  } else {
    return undefined;
  }

  let profile: ProfileJson;
  try {
    profile = JSON.parse(raw) as ProfileJson;
  } catch (err) {
    const status = isUserUpload ? 400 : 500;
    const sourceLabel = isUserUpload ? "uploaded" : "stored";
    throw new AppError(
      status,
      `Invalid JSON in ${sourceLabel} ${args.category} profile`,
      err instanceof Error ? err.message : String(err),
    );
  }

  if (typeof profile.inherits === "string" && profile.inherits.length > 0) {
    if (!args.bundledProfilesPath) {
      throw new AppError(
        500,
        `Profile resolution required but bundled profiles path is not configured (category=${args.category} inherits="${profile.inherits}")`,
        "Set BUNDLED_PROFILES_PATH or ORCASLICER_PATH so the resolver can locate resources/profiles/BBL.",
      );
    }
    profile = await resolveProfile(profile, args.category, {
      bundledProfilesPath: args.bundledProfilesPath,
      // Only a printer preset's name is checked by the CLI (bambuddy#3250).
      keepSystemParent: args.category === "machine",
    });
  }

  ensureProfileType(profile, args.category);
  normalizeFromField(profile);
  if (args.category !== "machine") {
    acceptPrinterParent(profile, args.printer ?? null);
  }
  if (args.category === "filament") {
    nameFilamentVariants(profile, args.printerProfile);
  }

  const outPath = path.join(args.inputDir, args.filename);
  try {
    const forCli = args.category === "machine" ? cliPrinterPreset(profile) : profile;
    await fs.writeFile(outPath, JSON.stringify(forCli));
  } catch (err) {
    throw new AppError(
      500,
      `Failed to write resolved ${args.category} profile`,
      err instanceof Error ? err.message : String(err),
    );
  }
  return { path: outPath, profile };
}
