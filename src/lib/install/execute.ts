import type { PreparedConfigs } from "./config-merge";
import type {
  InstallMode,
  InstallPlan,
  ManagedFileMode,
  Manifest,
  PlannedAction,
  PlannedFile,
} from "./types";
import { chmod, cp, lstat, mkdir, realpath, rename, rm, stat, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import process from "node:process";
import { consola } from "consola";
import { backupGlobal } from "../backup";
import { writeConfigFile } from "./config-merge";
import { createManifest, getManifestPath, writeManifest } from "./manifest";
import { isNotFoundError, pathExists } from "./utils";

export interface ExecuteInstallOptions {
  plan: InstallPlan;
  configs: PreparedConfigs;
  backupRoot: string;
  packageVersion: string;
  manifest: Manifest | null;
  dryRun: boolean;
  skipBackup: boolean;
  backupPath?: string;
}

export interface ExecuteInstallResult {
  created: number;
  updated: number;
  unchanged: number;
  kept: number;
  deleted: number;
  backupPath: string | null;
}

/**
 * Applies an installation plan and writes the new ownership manifest.
 *
 * The backup runs before the first write. The caller parses the configurations
 * before calling this function, so a parse error aborts the installation before
 * any file is written.
 *
 * @param options Execution inputs.
 * @returns Action counts and the backup path.
 */
export async function executeInstall(
  options: ExecuteInstallOptions,
): Promise<ExecuteInstallResult> {
  const { plan, configs, dryRun } = options;
  const needsBackup = plan.hasChanges || configs.openCode.changed || configs.cli.changed;
  const backupPath = needsBackup && !options.skipBackup
    ? await backupGlobal({
        configRoot: plan.configRoot,
        backupRoot: options.backupRoot,
        dryRun,
        backupPath: options.backupPath,
      })
    : null;

  if (dryRun) {
    logDryRun(plan);
    return countPlan(plan, backupPath);
  }

  // Validate every delete target before the first change so a refusal leaves
  // the config root untouched, including other safe deletes.
  for (const file of plan.files) {
    if (file.action === "delete") {
      await assertDeleteInsideRoot(file, plan.configRoot);
    }
  }

  const installedModes = new Map<string, ManagedFileMode>();

  for (const file of plan.files) {
    if (file.action === "create" || file.action === "update") {
      installedModes.set(file.relativePath, await installFile(file, plan.mode, plan.configRoot));
    }
    else if (file.action === "delete") {
      await rm(file.destinationPath, { recursive: true, force: true });
      consola.log(`  delete ${file.relativePath}`);
    }
    else if (file.action === "keep") {
      consola.log(`  keep   ${file.relativePath}`);
    }
  }

  if (configs.openCode.changed) {
    await writeConfigFile(configs.openCode.path, configs.openCode.value, false);
  }
  if (configs.cli.changed) {
    await writeConfigFile(configs.cli.path, configs.cli.value, false);
  }

  await persistManifest(options, installedModes);

  return countPlan(plan, backupPath);
}

async function installFile(
  file: PlannedFile,
  mode: InstallMode,
  configRoot: string,
): Promise<ManagedFileMode> {
  if (file.sourcePath === undefined || file.sourcePath === null) {
    throw new Error(`Missing source path for ${file.relativePath}`);
  }

  await assertExistingAncestorInsideRoot(file, configRoot);
  await mkdir(dirname(file.destinationPath), { recursive: true });
  await assertParentInsideRoot(file, configRoot);

  if (mode === "symlink") {
    return createSymlinkOrCopy(
      file.sourcePath,
      file.destinationPath,
      file.action,
      file.relativePath,
    );
  }

  const sourceInfo = await stat(file.sourcePath);
  const copyOptions = sourceInfo.isDirectory() ? { recursive: true } : {};
  const destinationDir = dirname(file.destinationPath);
  const temporaryPath = join(destinationDir, `.agent-skills-tmp-${file.relativePath.replace(/\//g, "_")}`);

  try {
    await cp(file.sourcePath, temporaryPath, copyOptions);
    await preserveMode(file.sourcePath, temporaryPath);

    // Windows can reject a rename over an existing destination (for example
    // a read-only file). The backup already captured it, so clear it only
    // after the temporary copy is complete.
    if (file.action === "update") {
      await rm(file.destinationPath, { recursive: true, force: true });
    }
    await rename(temporaryPath, file.destinationPath);
  }
  catch (error) {
    await rm(temporaryPath, { recursive: true, force: true });
    throw new Error(`Failed to install ${file.relativePath}`, { cause: error });
  }

  consola.log(`  ${file.action === "create" ? "create" : "update"} ${file.relativePath}`);
  return "copy";
}

/**
 * Verifies a delete destination's real parent stays inside the config root.
 *
 * A missing destination is a no-op delete (force: true), so it needs no
 * containment check. The final path component is never followed: removing a
 * symlink removes only the link.
 *
 * @param file Planned file about to be deleted.
 * @param configRoot Absolute OpenCode config root.
 * @throws Error when a symlinked parent resolves outside the config root.
 */
async function assertDeleteInsideRoot(file: PlannedFile, configRoot: string): Promise<void> {
  try {
    await lstat(file.destinationPath);
  }
  catch (error) {
    if (isNotFoundError(error)) {
      return;
    }
    throw error;
  }
  await assertParentInsideRoot(file, configRoot);
}

/**
 * Returns the deepest existing folder at or above a path.
 *
 * @param path Absolute folder path to inspect.
 * @returns The first existing ancestor, or the filesystem root.
 */
async function findExistingAncestor(path: string): Promise<string> {
  let current = path;
  while (!(await pathExists(current))) {
    const parent = dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
  return current;
}

/**
 * Refuses to create directories when the deepest existing ancestor of the
 * destination resolves outside the config root.
 *
 * realpath cannot resolve a folder that does not exist yet, so this check runs
 * before mkdir against the first existing ancestor. When the config root
 * itself is missing (first install), nothing under it exists, so no link
 * inside the root can redirect the write and the check returns; the root is
 * created fresh. Resolved paths are compared (not raw strings) so drive-letter
 * case or short names do not cause false refusals.
 *
 * @param file Planned file whose destination is about to be written.
 * @param configRoot Absolute OpenCode config root.
 * @throws Error when a symlinked ancestor resolves outside the config root.
 */
async function assertExistingAncestorInsideRoot(file: PlannedFile, configRoot: string): Promise<void> {
  let realRoot: string;
  try {
    realRoot = await realpath(configRoot);
  }
  catch (error) {
    if (isNotFoundError(error)) {
      return;
    }
    throw error;
  }

  const realAncestor = await realpath(await findExistingAncestor(dirname(file.destinationPath)));
  const fromRoot = relative(realRoot, realAncestor);

  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`Refusing to write outside ${configRoot}: ${file.relativePath}`);
  }
}

/**
 * Verifies that a destination's real parent directory stays inside the config root.
 *
 * @param file Planned file whose destination is about to be written or deleted.
 * @param configRoot Absolute OpenCode config root.
 * @throws Error when a symlinked parent resolves outside the config root.
 */
async function assertParentInsideRoot(file: PlannedFile, configRoot: string): Promise<void> {
  const [realRoot, realParent] = await Promise.all([
    realpath(configRoot),
    realpath(dirname(file.destinationPath)),
  ]);
  const fromRoot = relative(realRoot, realParent);

  if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`Refusing to write outside ${configRoot}: ${file.relativePath}`);
  }
}

async function createSymlinkOrCopy(
  sourcePath: string,
  destinationPath: string,
  action: PlannedAction,
  relativePath: string,
): Promise<ManagedFileMode> {
  const sourceInfo = await stat(sourcePath);
  const linkType = sourceInfo.isDirectory()
    ? process.platform === "win32" ? "junction" : "dir"
    : "file";

  if (action === "update") {
    // The backup already captured the old destination, so clear it before
    // linking. Otherwise symlink fails with EEXIST and silently degrades to cp.
    await rm(destinationPath, { recursive: true, force: true });
  }

  try {
    await symlink(sourcePath, destinationPath, linkType);
    consola.log(`  symlink ${relativePath}`);
    return "symlink";
  }
  catch (error) {
    if (!isLinkCapabilityError(error)) {
      throw new Error(`Failed to link ${destinationPath}`, { cause: error });
    }

    // Windows may block symlink creation without developer mode. Copying is a
    // safe fallback because the manifest records the actual installed mode.
    await cp(sourcePath, destinationPath, { recursive: sourceInfo.isDirectory() });
    await preserveMode(sourcePath, destinationPath);
    consola.log(`  copy    ${relativePath}`);
    return "copy";
  }
}

/**
 * Reports whether an error means the host cannot create the requested link.
 *
 * @param error Value thrown by a symlink call.
 * @returns True only for known link-capability failures.
 */
function isLinkCapabilityError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }

  const code = (error as { code?: unknown }).code;
  return code === "EPERM" || code === "EACCES" || code === "ENOSYS" || code === "ENOTSUP";
}

async function preserveMode(sourcePath: string, destinationPath: string): Promise<void> {
  if (process.platform === "win32") {
    return;
  }

  const sourceInfo = await stat(sourcePath);
  await chmod(destinationPath, sourceInfo.mode);
}

async function persistManifest(
  options: ExecuteInstallOptions,
  installedModes: Map<string, ManagedFileMode>,
): Promise<void> {
  const { plan } = options;
  const shouldWrite = plan.firstRun
    || plan.hasChanges
    || plan.files.some(file => file.action === "unchanged" && file.previous === null);

  if (!shouldWrite) {
    return;
  }

  const nextManifest = createManifest(options.packageVersion);
  const now = new Date().toISOString();

  for (const file of plan.files) {
    if (file.action === "delete") {
      continue;
    }

    if (file.action === "keep") {
      if (file.previous) {
        nextManifest.files[file.relativePath] = file.previous;
      }
      continue;
    }

    if (file.sourceHash === null) {
      continue;
    }

    nextManifest.files[file.relativePath] = {
      hash: file.sourceHash,
      mode: installedModes.get(file.relativePath) ?? file.previous?.mode ?? "copy",
      installedAt: file.action === "update"
        ? now
        : file.previous?.installedAt ?? now,
    };
  }

  nextManifest.updatedAt = now;
  await writeManifest(plan.configRoot, nextManifest);
  consola.success(`ok  ${getManifestPath(plan.configRoot)}`);
}

function logDryRun(plan: InstallPlan): void {
  for (const file of plan.files) {
    const label = file.action === "keep" ? "keep  " : file.action === "create" ? "create" : file.action;
    consola.log(`  [dry-run] ${label} ${file.relativePath}`);
  }
}

function countPlan(
  plan: InstallPlan,
  backupPath: string | null,
): ExecuteInstallResult {
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let kept = 0;
  let deleted = 0;

  for (const file of plan.files) {
    switch (file.action) {
      case "create":
        created++;
        break;
      case "update":
        updated++;
        break;
      case "unchanged":
        unchanged++;
        break;
      case "keep":
        kept++;
        break;
      case "delete":
        deleted++;
        break;
    }
  }

  return {
    created,
    updated,
    unchanged,
    kept,
    deleted,
    backupPath,
  };
}
