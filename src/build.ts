import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type TargetConfig = Record<string, string>;

const targetNames = ["claude", "codex"] as const;
const outputMode = 0o644;
const blockFiles = {
  PLATFORM_PREAMBLE: "platform-preamble.md",
  ROLES: "roles.md",
  MODEL_LIFECYCLE: "model-lifecycle.md",
  POST_LIFECYCLE: "post-lifecycle.md",
} as const;
const optionalBlocks = new Set([
  "PLATFORM_PREAMBLE",
  "POST_LIFECYCLE",
]);

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDir = join(projectDir, "src");
const dashboardDir = join(projectDir, "skills", "dashboard");
const outputDir = join(projectDir, "dist");
// Development-only files of the dashboard skill that are not installed.
const dashboardExcludes = ["tests/"];

if (outputDir === projectDir || !outputDir.endsWith("/dist")) {
  throw new Error(`Refusing to use unsafe output directory: ${outputDir}`);
}

function renderTemplate(template: string, values: Record<string, string>): string {
  const getValue = (key: string): string => {
    const value = values[key];
    if (value === undefined) {
      throw new Error(`Missing template value: ${key}`);
    }

    return value;
  };

  let rendered = template.replace(
    /^\{\{([A-Z0-9_]+)}}\r?\n/gm,
    (_match, key: string) => {
      const value = getValue(key).trimEnd();
      return value ? `${value}\n\n` : "";
    },
  );

  rendered = rendered.replace(/\{\{([A-Z0-9_]+)}}/g, (_match, key: string) => {
    return getValue(key);
  });

  const unresolved = rendered.match(/\{\{[A-Z0-9_]+}}/g);
  if (unresolved) {
    throw new Error(`Unresolved template values: ${unresolved.join(", ")}`);
  }

  return `${rendered.trimEnd()}\n`;
}

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }

    throw error;
  }
}

async function createOutputs(): Promise<Map<string, string>> {
  const skillTemplate = await readFile(join(sourceDir, "skill.template.md"), "utf8");
  const outputs = new Map<string, string>();

  for (const targetName of targetNames) {
    const targetDir = join(sourceDir, "targets", targetName);
    const config = JSON.parse(
      await readFile(join(targetDir, "target.json"), "utf8"),
    ) as TargetConfig;
    // Each camelCase key in target.json fills the matching UPPER_SNAKE_CASE template value.
    const values: Record<string, string> = Object.fromEntries(
      Object.entries(config).map(([key, value]) => [
        key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase(),
        value,
      ]),
    );
    const unusedKeys = Object.keys(values).filter((key) => !skillTemplate.includes(`{{${key}}}`));
    if (unusedKeys.length > 0) {
      throw new Error(`Unused ${targetName} target.json values: ${unusedKeys.join(", ")}`);
    }

    for (const [key, filename] of Object.entries(blockFiles)) {
      const path = join(targetDir, filename);
      values[key] = optionalBlocks.has(key)
        ? await readOptional(path)
        : await readFile(path, "utf8");
    }

    outputs.set(join(targetName, "SKILL.md"), renderTemplate(skillTemplate, values));
  }

  // The installer copies these files from skills/dashboard; the compiled executable cannot list embedded directories.
  const dashboardFiles = (await listFiles(dashboardDir))
    .map((path) => relative(dashboardDir, path))
    .filter((path) => !dashboardExcludes.some((prefix) => path.startsWith(prefix)))
    .filter((path) => basename(path) !== ".DS_Store")
    .sort();
  outputs.set("dashboard-files.json", `${JSON.stringify(dashboardFiles, null, 2)}\n`);

  return outputs;
}

async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const path = join(directory, entry.name);
      return entry.isDirectory() ? listFiles(path) : [path];
    }),
  );

  return files.flat();
}

async function build(outputs: Map<string, string>): Promise<void> {
  await rm(outputDir, { recursive: true, force: true });

  for (const [relativePath, content] of outputs) {
    const path = join(outputDir, relativePath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
    await chmod(path, outputMode);
  }

  console.log(`Generated ${outputs.size} files in ${relative(projectDir, outputDir)}.`);
}

async function check(outputs: Map<string, string>): Promise<void> {
  const expectedPaths = [...outputs.keys()].sort();
  let actualPaths: string[];

  try {
    actualPaths = (await listFiles(outputDir))
      .map((path) => relative(outputDir, path))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("dist is missing; run `bun run build`.", { cause: error });
    }

    throw error;
  }

  if (actualPaths.join("\n") !== expectedPaths.join("\n")) {
    throw new Error("dist contains missing or unexpected files; run `bun run build`.");
  }

  const staleFiles: string[] = [];

  for (const [relativePath, expectedContent] of outputs) {
    const path = join(outputDir, relativePath);
    const [content, metadata] = await Promise.all([
      readFile(path, "utf8"),
      stat(path),
    ]);

    if (content !== expectedContent || (metadata.mode & 0o777) !== outputMode) {
      staleFiles.push(relativePath);
    }
  }

  if (staleFiles.length > 0) {
    throw new Error(`Generated files are stale: ${staleFiles.join(", ")}`);
  }

  console.log(`Verified ${outputs.size} generated files.`);
}

const outputs = await createOutputs();

if (Bun.argv.includes("--check")) {
  await check(outputs);
} else {
  await build(outputs);
}
