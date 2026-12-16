import { describe, expect, it } from "vitest";
import {
  buildSliceArgs,
  parseNozzleManual,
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

// PETG on hotend 1 (Standard) and TPU 2.85 on hotend 8. Print-farm sends
// these integers; the sidecar does not renumber them.
const h3c = {
  filamentMapMode: "Nozzle Manual",
  filamentExtruderMap: "1,1",
  filamentNozzleMap: "1,8",
  filamentVolumeMap: "0,4",
};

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
    expect(parseNozzleManual(h3c, 2)).toEqual({
      extruders: ["1", "1"],
      nozzles: ["1", "8"],
      volumes: ["0", "4"],
    });
    expect(
      parseNozzleManual(
        {
          filamentMapMode: "  Nozzle Manual  ",
          filamentExtruderMap: "1;1",
          filamentNozzleMap: " 1 , 8 ",
          filamentVolumeMap: "0,4",
        },
        2,
      ),
    ).toEqual({
      extruders: ["1", "1"],
      nozzles: ["1", "8"],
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
    expect(() => parseNozzleManual(bad, 2)).toThrow(AppError);
  });

  it("refuses the map when no filament profile was loaded", () => {
    expect(() => parseNozzleManual(h3c, 0)).toThrow(AppError);
  });
});

describe("buildSliceArgs with Nozzle Manual", () => {
  const manual = parseNozzleManual(h3c, 2)!;

  it("passes Nozzle Manual and the three integer lists, and does not pass Manual", () => {
    const args = buildSliceArgs({ ...base, settings, nozzleManual: manual });
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    expect(value("--filament-map")).toBe("1,1");
    expect(value("--filament-map-mode")).toBe("Nozzle Manual");
    expect(value("--filament-nozzle-map")).toBe("1,8");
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
