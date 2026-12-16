import { execFileSync } from "child_process";
import { promises as fs, readdirSync, readFileSync } from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";

// The CI workflows are YAML that GitHub runs; these checks read them as text
// so they need no YAML parser and no GitHub runner.
const WORKFLOWS = path.join(__dirname, "../../.github/workflows");
const IMAGE_WORKFLOW = path.join(WORKFLOWS, "bambu-studio-image.yaml");

const workflowFiles = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));

describe("GitHub Actions pins", () => {
  it.each(workflowFiles)("%s pins every action to a full commit SHA with a version comment", (file) => {
    const text = readFileSync(path.join(WORKFLOWS, file), "utf-8");
    const uses = [...text.matchAll(/^\s*(?:-\s*)?uses:\s*(.+)$/gm)].map((m) => m[1].trim());
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) {
      if (ref.startsWith("./")) continue; // a local action has nothing to pin
      expect(ref).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+){0,2}$/);
    }
  });
});

/** The bash of the image workflow's "Choose tags" step, dedented. */
function chooseTagsScript(text: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^\s*- name: Choose tags\s*$/.test(l));
  expect(start).toBeGreaterThanOrEqual(0);
  const run = lines.findIndex((l, i) => i > start && /^\s*run: \|\s*$/.test(l));
  expect(run).toBeGreaterThan(start);
  const indent = lines[run + 1].match(/^\s*/)![0].length;
  const body: string[] = [];
  for (let i = run + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() !== "" && l.match(/^\s*/)![0].length < indent) break;
    body.push(l.slice(indent));
  }
  return body.join("\n");
}

function envValue(text: string, key: string): string {
  const m = text.match(new RegExp(`^\\s*${key}:\\s*(\\S+)\\s*$`, "m"));
  expect(m).not.toBeNull();
  return m![1];
}

describe("Bambu Studio image workflow", () => {
  const text = readFileSync(IMAGE_WORKFLOW, "utf-8");
  const script = chooseTagsScript(text);
  const IMAGE = envValue(text, "IMAGE");
  const RELEASE_REF = envValue(text, "RELEASE_REF");
  const SHA = "0123456789abcdef0123456789abcdef01234567";

  async function choose(event: string, ref: string): Promise<Record<string, string>> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ci-tags-"));
    try {
      const out = path.join(dir, "out");
      await fs.writeFile(out, "");
      execFileSync("bash", ["-e", "-c", script], {
        env: { PATH: process.env.PATH, EVENT: event, REF: ref, SHA, IMAGE, RELEASE_REF, GITHUB_OUTPUT: out },
        stdio: "pipe",
      });
      const result: Record<string, string> = {};
      for (const line of (await fs.readFile(out, "utf-8")).split("\n")) {
        const eq = line.indexOf("=");
        if (eq > 0) result[line.slice(0, eq)] = line.slice(eq + 1);
      }
      return result;
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  it("only lets bambuddy/profile-resolver move :h3c", () => {
    expect(RELEASE_REF).toBe("refs/heads/bambuddy/profile-resolver");
    expect(IMAGE).toBe("ghcr.io/cuaalbert-hash/bambu-studio-api");
  });

  it("pushes :sha and :h3c from bambuddy/profile-resolver", async () => {
    for (const event of ["push", "workflow_dispatch"]) {
      expect(await choose(event, RELEASE_REF)).toEqual({
        push: "true",
        tags: `${IMAGE}:${SHA},${IMAGE}:h3c`,
      });
    }
  });

  it.each([
    ["push", "refs/heads/cursor/h3c-nozzle-manual-slice-234c"],
    ["push", "refs/heads/claude/project-thread-sd4m5y"],
    ["workflow_dispatch", "refs/heads/cursor/anything"],
    ["push", "refs/heads/bambuddy/profile-resolver-old"],
    ["push", "refs/tags/bambuddy/profile-resolver"],
  ])("never pushes :h3c on a %s to %s", async (event, ref) => {
    const out = await choose(event, ref);
    expect(out.tags).toBe(`${IMAGE}:${SHA}`);
    expect(out.tags).not.toContain(":h3c");
  });

  it("pushes nothing for a pull request, even one into bambuddy/profile-resolver", async () => {
    for (const ref of ["refs/pull/7/merge", RELEASE_REF]) {
      const out = await choose("pull_request", ref);
      expect(out.push).toBe("false");
      expect(out.tags).not.toContain(":h3c");
    }
  });

  it("runs one build per ref at a time, so pushes can't race for :h3c", () => {
    expect(text).toMatch(/^concurrency:\n {2}group: bambu-studio-image-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}\n/m);
  });

  it("feeds the chosen tags and push flag to the build, and names :h3c nowhere else", () => {
    expect(text).toMatch(/^\s*push: \$\{\{ steps\.tags\.outputs\.push == 'true' \}\}\s*$/m);
    expect(text).toMatch(/^\s*tags: \$\{\{ steps\.tags\.outputs\.tags \}\}\s*$/m);
    expect(text).toMatch(/- name: Log in to GitHub Container Registry\n\s*if: steps\.tags\.outputs\.push == 'true'/);
    const tagLines = text
      .split("\n")
      .filter((l) => l.includes(":h3c") && !l.trim().startsWith("#"))
      .map((l) => l.trim());
    expect(tagLines).toEqual(['TAGS="${TAGS},${IMAGE}:h3c"']);
  });
});
