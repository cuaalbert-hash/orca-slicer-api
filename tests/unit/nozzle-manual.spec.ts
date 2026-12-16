import { describe, expect, it } from "vitest";
import {
  buildSliceArgs,
  nozzleLayout,
  parseNozzleManual,
  parseNozzleRack,
} from "../../src/routes/slicing/slicing.service";
import { AppError } from "../../src/middleware/error";

const base = {
  printerPath: "/w/input/printer.json",
  presetPath: "/w/input/preset.json",
  filamentPaths: ["/w/input/filament_1.json", "/w/input/filament_2.json"],
  outputDir: "/w/output",
  inPath: "/w/input/model.3mf",
};

const settings = { exportType: "3mf" as const };

// PETG on the 2nd hotend (index 1, Standard) and TPU 2.85 on the 8th (index
// 7, the TPU285 hotend). The CLI reads these as 0-based indexes; the sidecar
// does not renumber them.
const h3c = {
  filamentMapMode: "Nozzle Manual",
  filamentExtruderMap: "1,1",
  filamentNozzleMap: "1,7",
  filamentVolumeMap: "0,4",
};

// The H3C rack as print-farm describes it (H3C_VOLUME_TYPES) and as a real
// H3C project stores it: one extruder, nine hotends, the 8th a TPU285.
const H3C_VOLUME_TYPES = [...Array(7).fill("Standard"), "TPU285", "Standard"];
const rack = parseNozzleRack(
  { extruderNozzleCount: "9", extruderNozzleVolumeType: H3C_VOLUME_TYPES.join(",") },
  "bambu",
)!;
const hw = { rack };

describe("parseNozzleManual", () => {
  it("returns undefined when no nozzle-manual field is set", () => {
    expect(parseNozzleManual({}, 2)).toBeUndefined();
    expect(
      parseNozzleManual(
        {
          filamentMapMode: "  ",
          filamentExtruderMap: "",
          filamentNozzleMap: " , ",
          filamentVolumeMap: "",
        },
        2,
      ),
    ).toBeUndefined();
  });

  it("accepts the H3C lists, including a semicolon separator and a zero volume", () => {
    expect(parseNozzleManual(h3c, 2, hw)).toEqual({
      extruders: ["1", "1"],
      nozzles: ["1", "7"],
      volumes: ["0", "4"],
    });
    expect(
      parseNozzleManual(
        {
          filamentMapMode: "  Nozzle Manual  ",
          filamentExtruderMap: "1;1",
          filamentNozzleMap: " 1 , 7 ",
          filamentVolumeMap: "0,4",
        },
        2,
        hw,
      ),
    ).toEqual({
      extruders: ["1", "1"],
      nozzles: ["1", "7"],
      volumes: ["0", "4"],
    });
  });

  it("accepts a 0-based nozzle index, which the CLI's own sample uses", () => {
    expect(
      parseNozzleManual(
        {
          filamentMapMode: "Nozzle Manual",
          filamentExtruderMap: "1",
          filamentNozzleMap: "0",
          filamentVolumeMap: "0",
        },
        1,
        hw,
      )?.nozzles,
    ).toEqual(["0"]);
  });

  it.each([
    ["a mode other than Nozzle Manual", { ...h3c, filamentMapMode: "Manual" }],
    ["a lower-case mode", { ...h3c, filamentMapMode: "nozzle manual" }],
    ["a mode with a second argument", { ...h3c, filamentMapMode: "Nozzle Manual --slice 0" }],
    ["lists without a mode", { ...h3c, filamentMapMode: undefined }],
    ["a missing extruder list", { ...h3c, filamentExtruderMap: "" }],
    ["a missing nozzle list", { ...h3c, filamentNozzleMap: undefined }],
    ["a missing volume list", { ...h3c, filamentVolumeMap: " " }],
    ["a zero extruder id", { ...h3c, filamentExtruderMap: "0,1" }],
    ["a negative nozzle", { ...h3c, filamentNozzleMap: "1,-1" }],
    ["a float", { ...h3c, filamentVolumeMap: "0,4.0" }],
    ["a leading zero", { ...h3c, filamentExtruderMap: "01,1" }],
    ["a word", { ...h3c, filamentNozzleMap: "1,eight" }],
    ["a shell substitution", { ...h3c, filamentVolumeMap: "0,$(id)" }],
    ["a command separator", { ...h3c, filamentExtruderMap: "1;rm -rf /" }],
    ["a newline flag", { ...h3c, filamentNozzleMap: "1\n--slice" }],
    ["a list shorter than the filament count", { ...h3c, filamentNozzleMap: "1" }],
    ["a list longer than the filament count", { ...h3c, filamentVolumeMap: "0,4,0" }],
    ["a dual-nozzle filamentMap as well", { ...h3c, filamentMap: "1,2" }],
  ])("refuses %s", (_label, bad) => {
    expect(() => parseNozzleManual(bad, 2, hw)).toThrow(AppError);
  });

  it("refuses the map when no filament profile was loaded", () => {
    expect(() => parseNozzleManual(h3c, 0, hw)).toThrow(AppError);
  });
});

function refusal(fn: () => unknown): AppError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    return err as AppError;
  }
  throw new Error("expected a 400");
}

describe("parseNozzleManual range checks", () => {
  it("accepts every volume type from 0 to 5", () => {
    for (const v of ["0", "1", "2", "3", "4", "5"]) {
      expect(
        parseNozzleManual({ ...h3c, filamentVolumeMap: `${v},4` }, 2, hw)?.volumes,
      ).toEqual([v, "4"]);
    }
  });

  it.each([
    ["a volume type of 6", { filamentVolumeMap: "0,6" }, /filamentVolumeMap entry 2 is 6; volume types run from 0 to 5/],
    ["a huge volume type", { filamentVolumeMap: "99999999999999999999,0" }, /filamentVolumeMap entry 1/],
    ["extruder 2 on a one-extruder printer", { filamentExtruderMap: "1,2" }, /filamentExtruderMap entry 2 is extruder 2, but the printer has 1 extruder \(ids 1 to 1\)/],
    ["nozzle 9 of 9", { filamentNozzleMap: "9,1" }, /filamentNozzleMap entry 1 is nozzle 9, but the printer has 9 nozzles\. Indexes are 0-based, so they run from 0 to 8/],
    ["a huge nozzle index", { filamentNozzleMap: "1,1000" }, /filamentNozzleMap entry 2 is nozzle 1000/],
  ])("refuses %s with a 400 that says which entry", (_label, patch, message) => {
    const err = refusal(() => parseNozzleManual({ ...h3c, ...patch }, 2, hw));
    expect(err.status).toBe(400);
    expect(err.causeMessage).toMatch(message);
  });

  it("accepts the last nozzle and the last extruder", () => {
    expect(parseNozzleManual({ ...h3c, filamentNozzleMap: "0,7" }, 2, hw)?.nozzles).toEqual(["0", "7"]);
    const twoExtruders = parseNozzleRack(
      { extruderNozzleCount: "1,4", extruderNozzleVolumeType: "Standard,High Flow,High Flow,High Flow,High Flow" },
      "bambu",
    )!;
    expect(
      parseNozzleManual({ ...h3c, filamentExtruderMap: "2,1", filamentNozzleMap: "4,0" }, 2, { rack: twoExtruders }),
    ).toEqual({ extruders: ["2", "1"], nozzles: ["4", "0"], volumes: ["0", "4"] });
    expect(
      refusal(() => parseNozzleManual({ ...h3c, filamentExtruderMap: "3,1" }, 2, { rack: twoExtruders }))
        .causeMessage,
    ).toMatch(/ids 1 to 2/);
    expect(() =>
      parseNozzleManual({ ...h3c, filamentNozzleMap: "5,0" }, 2, { rack: twoExtruders }),
    ).toThrow(AppError);
  });
});

describe("parseNozzleManual nozzle index base (0-based, as the 02.09.02.65 CLI reads it)", () => {
  it("refuses hotend 9 sent as 9 on an H3C rack of 9: the last index is 8", () => {
    const err = refusal(() =>
      parseNozzleManual({ ...h3c, filamentNozzleMap: "0,1,2,3,4,5,6,9", filamentExtruderMap: "1,1,1,1,1,1,1,1", filamentVolumeMap: "0,0,0,0,0,0,0,0" }, 8, hw),
    );
    expect(err.status).toBe(400);
    expect(err.causeMessage).toMatch(/entry 8 is nozzle 9, but the printer has 9 nozzles\. Indexes are 0-based, so they run from 0 to 8/);
  });

  it("accepts hotend 9 as index 8, the last one on the rack", () => {
    expect(
      parseNozzleManual(
        { ...h3c, filamentNozzleMap: "0,1,2,3,4,5,6,8", filamentExtruderMap: "1,1,1,1,1,1,1,1", filamentVolumeMap: "0,0,0,0,0,0,0,0" },
        8,
        hw,
      )?.nozzles,
    ).toEqual(["0", "1", "2", "3", "4", "5", "6", "8"]);
  });

  it("accepts the TPU285 slot as index 7, where a saved H3C project keeps it", () => {
    // print-farm's app/h3c_project_settings.json: filament_nozzle_map ["5","7"]
    // with extruder_nozzle_volume_type[7] = TPU285.
    expect(H3C_VOLUME_TYPES[7]).toBe("TPU285");
    expect(parseNozzleManual({ ...h3c, filamentNozzleMap: "5,7" }, 2, hw)?.nozzles).toEqual(["5", "7"]);
  });

  it("lets 8 through the range check, but on this rack index 8 is the 9th hotend, a Standard one", () => {
    // A 1-based TPU slot (8) is in range, so it is not refused here. The CLI
    // reads it as the 9th hotend, which is Standard, not the TPU285.
    expect(H3C_VOLUME_TYPES[8]).toBe("Standard");
    expect(parseNozzleManual({ ...h3c, filamentNozzleMap: "1,8" }, 2, hw)?.nozzles).toEqual(["1", "8"]);
  });

  it("passes the indexes to the CLI unchanged", () => {
    const args = buildSliceArgs({
      ...base,
      settings,
      nozzleManual: parseNozzleManual({ ...h3c, filamentNozzleMap: "8,7" }, 2, hw)!,
    });
    expect(args[args.indexOf("--filament-nozzle-map") + 1]).toBe("8,7");
  });
});

describe("parseNozzleManual without nozzle data", () => {
  it("refuses Nozzle Manual with no rack and no printer profile", () => {
    const err = refusal(() => parseNozzleManual(h3c, 2));
    expect(err.status).toBe(400);
    expect(err.causeMessage).toMatch(/needs the printer's nozzle count and nozzle volume types/);
    expect(err.causeMessage).toMatch(/extruder_nozzle_count or extruder_nozzle_volume_type/);
  });

  it("names the one key the printer profile is missing", () => {
    const noTypes = refusal(() =>
      parseNozzleManual(h3c, 2, { printerProfile: { name: "H3C", extruder_nozzle_count: ["9"] } }),
    );
    expect(noTypes.causeMessage).toMatch(/has no extruder_nozzle_volume_type\./);
    const noCount = refusal(() =>
      parseNozzleManual(h3c, 2, {
        printerProfile: { name: "H3C", extruder_nozzle_volume_type: ["Standard"], extruder_nozzle_count: [] },
      }),
    );
    expect(noCount.causeMessage).toMatch(/has no extruder_nozzle_count\./);
  });

  it("reads the nozzle data from the printer profile when the request has no rack", () => {
    const printerProfile = {
      name: "Bambu Lab H3C 0.4 nozzle",
      extruder_nozzle_count: ["9"],
      extruder_nozzle_volume_type: H3C_VOLUME_TYPES,
    };
    expect(nozzleLayout(undefined, printerProfile, "bambu")).toEqual(rack);
    expect(parseNozzleManual(h3c, 2, { printerProfile, flavor: "bambu" })?.nozzles).toEqual(["1", "7"]);
    expect(
      refusal(() =>
        parseNozzleManual({ ...h3c, filamentNozzleMap: "1,9" }, 2, { printerProfile, flavor: "bambu" }),
      ).causeMessage,
    ).toMatch(/from 0 to 8/);
    expect(
      nozzleLayout(
        undefined,
        { name: "x", extruder_nozzle_count: "1;2", extruder_nozzle_volume_type: "Standard,High Flow,High Flow" },
        "bambu",
      ).counts,
    ).toEqual([1, 2]);
  });

  it("hands a rack read from the printer profile to the CLI as flags, which the CLI's guard needs", () => {
    const fromProfile = nozzleLayout(
      undefined,
      { name: "Bambu Lab H3C 0.4 nozzle", extruder_nozzle_count: ["9"], extruder_nozzle_volume_type: H3C_VOLUME_TYPES },
      "bambu",
    );
    const args = buildSliceArgs({
      ...base,
      settings,
      nozzleManual: parseNozzleManual(h3c, 2, hw)!,
      nozzleRack: fromProfile,
    });
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect(value("--extruder-nozzle-count")).toBe("9");
    expect(value("--extruder-nozzle-volume-type")).toBe(H3C_VOLUME_TYPES.join(","));
  });

  it("refuses a printer profile whose volume types do not add up to its nozzle count", () => {
    const err = refusal(() =>
      nozzleLayout(undefined, { name: "x", extruder_nozzle_count: ["9"], extruder_nozzle_volume_type: ["Standard"] }, "bambu"),
    );
    expect(err.status).toBe(400);
    expect(err.causeMessage).toMatch(/printer profile's nozzle data is unusable/);
  });

  it("prefers the request's rack over the printer profile", () => {
    expect(nozzleLayout(rack, { name: "x" })).toBe(rack);
  });

  it("refuses a printer profile whose nozzle count is not a whole number", () => {
    expect(() =>
      nozzleLayout(undefined, { name: "x", extruder_nozzle_count: ["nine"], extruder_nozzle_volume_type: ["Standard"] }, "bambu"),
    ).toThrow(AppError);
  });

  it("checks nothing when Nozzle Manual is not requested", () => {
    expect(parseNozzleManual({}, 2)).toBeUndefined();
  });
});

describe("buildSliceArgs with Nozzle Manual", () => {
  const manual = parseNozzleManual(h3c, 2, hw)!;

  it("passes Nozzle Manual and the three integer lists, and does not pass Manual", () => {
    const args = buildSliceArgs({ ...base, settings, nozzleManual: manual });
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect(value("--filament-map")).toBe("1,1");
    expect(value("--filament-map-mode")).toBe("Nozzle Manual");
    expect(value("--filament-nozzle-map")).toBe("1,7");
    expect(value("--filament-volume-map")).toBe("0,4");
    expect(args.filter((a) => a === "--filament-map-mode")).toHaveLength(1);
    expect(args).not.toContain("Manual");
    expect(args.at(-1)).toBe(base.inPath);
  });

  it("keeps Nozzle Manual when a dual-nozzle map is also passed to the builder", () => {
    const args = buildSliceArgs({
      ...base,
      settings,
      nozzleManual: manual,
      filamentMap: ["2", "1"],
    });
    expect(args.filter((a) => a === "--filament-map")).toHaveLength(1);
    expect(args[args.indexOf("--filament-map") + 1]).toBe("1,1");
    expect(args[args.indexOf("--filament-map-mode") + 1]).toBe("Nozzle Manual");
    expect(args).not.toContain("Manual");
  });

  it("still passes dual-nozzle Manual when no nozzle-manual map is given", () => {
    const args = buildSliceArgs({ ...base, settings, filamentMap: ["1", "2"] });
    expect(args[args.indexOf("--filament-map-mode") + 1]).toBe("Manual");
    expect(args).not.toContain("--filament-nozzle-map");
    expect(args).not.toContain("--filament-volume-map");
  });
});
