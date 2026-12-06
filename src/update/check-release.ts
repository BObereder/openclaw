// Offline check: inspect candidate metadata without booting or migrating live state.
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { quietPluginJsonLogger } from "../cli/plugins-json-logger.js";
import { projectLegacyConfigForUpdateAdmission } from "../commands/doctor-automatic-heartbeat-repair.js";
import { planLegacyConfigWithPluginContracts } from "../commands/doctor/legacy-config-repair.js";
import { getConfigValueAtPath, unsetConfigValueAtPath } from "../config/config-paths.js";
import { createConfigIO } from "../config/io.factory.js";
import {
  normalizeConfigIoDeps,
  parseConfigJson5,
  readConfigFileIfPresent,
  resolveConfigForRead,
  resolveConfigIncludesForRead,
  resolveConfigPathForDeps,
} from "../config/io.read-helpers.js";
import { resolveConfigIncludeWriteBoundary } from "../config/mutate.js";
import { resolveStateDir } from "../config/paths.js";
import { cloneConfigWithResolutionFacts } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { validateConfigObjectRaw } from "../config/validation-core.js";
import { validateConfigObjectRawWithPlugins } from "../config/validation.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveOpenClawPackageRoot } from "../infra/openclaw-root.js";
import { prepareBundledDiscoveryMode } from "../plugins/bundled-discovery-state.js";
import { isConfiguredPluginPathDiagnosticCode } from "../plugins/discovery-availability.js";
import { readPluginDoctorContracts } from "../plugins/doctor-contract-registry.js";
import { getPersistedInstalledPluginIndexCacheEntry } from "../plugins/installed-plugin-index-record-state.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { buildPluginRegistrySnapshotReport } from "../plugins/status-snapshot.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import {
  isUpgradeFileMount,
  isUpgradeRestorePath,
  preflightStateUpgrade,
} from "../state/state-upgrade-databases.js";
import { restoreBundledFiles } from "./bundled-files.js";

const LEGACY_WORKSHOP_SETTINGS = new Set([
  "autonomous",
  "maxSkillBytes",
  "approvalPolicy",
  "maxPending",
  "allowSymlinkTargetWrites",
]);
const LEGACY_WORKSHOP_AUTONOMOUS_SETTINGS = new Set(["mode", "channelNotices", "enabled"]);

type ReleaseSurface = { plugin: string; surface: string; error?: string };
export type CheckReleaseResult = {
  ok: boolean;
  reason?: string;
  surfaces: ReleaseSurface[];
  // Older releases do not include warnings in their result.
  warnings?: { code: string; message: string }[];
};

function inspectSingleFileLegacyConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): { retireLegacyHeartbeat: boolean } | null {
  if (!isRecord(raw)) {
    return null;
  }
  // Doctor can repair more than this release check admits. Validate the rest independently.
  const remaining = cloneConfigWithResolutionFacts(raw);
  let retireLegacyHeartbeat = unsetConfigValueAtPath(
    remaining,
    ["agents", "defaults", "heartbeat"],
    raw,
  );
  const entries = getConfigValueAtPath(remaining, ["agents", "entries"]);
  if (isRecord(entries)) {
    for (const id of Object.keys(entries)) {
      if (unsetConfigValueAtPath(remaining, ["agents", "entries", id, "heartbeat"], raw)) {
        retireLegacyHeartbeat = true;
      }
    }
  }
  unsetConfigValueAtPath(remaining, ["skills", "workshop"], raw);
  return validateConfigObjectRaw(remaining, { env }).ok ? { retireLegacyHeartbeat } : null;
}

function canProjectLegacyWorkshop(workshop: unknown): boolean {
  if (!isRecord(workshop)) {
    return false;
  }
  // The legacy migration deliberately removes retired fields. Refuse unknown inputs here before
  // that projection discards them, and preserve the original boolean switch's meaning.
  const autonomous = workshop.autonomous;
  return (
    Object.keys(workshop).every((key) => LEGACY_WORKSHOP_SETTINGS.has(key)) &&
    (autonomous === undefined ||
      (isRecord(autonomous) &&
        Object.keys(autonomous).every((key) => LEGACY_WORKSHOP_AUTONOMOUS_SETTINGS.has(key)) &&
        (autonomous.enabled === undefined || typeof autonomous.enabled === "boolean")))
  );
}

/** The upgrade inventory owns schema and recovery admission before the old Gateway stops. */
export async function checkRelease(
  options: {
    env?: NodeJS.ProcessEnv;
    configPath?: string;
    /** The whole check's budget; restoring bundled files may use half of it. */
    timeoutMs?: number;
  } = {},
): Promise<CheckReleaseResult> {
  const env = { ...(options.env ?? process.env) };
  const surfaces: ReleaseSurface[] = [];
  const warnings: NonNullable<CheckReleaseResult["warnings"]> = [];
  const refuse = (reason: string): CheckReleaseResult => ({
    ok: false,
    reason,
    surfaces,
    warnings,
  });
  const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
  if (root) {
    try {
      await restoreBundledFiles({ root, env, timeoutMs: (options.timeoutMs ?? 3 * 60_000) / 2 });
    } catch (error) {
      return refuse(
        `its bundled packages were changed while it was staged and could not be restored: ${formatErrorMessage(error)}`,
      );
    }
  }
  try {
    const deps = normalizeConfigIoDeps({ env, configPath: options.configPath, observe: false });
    const configPath = resolveConfigPathForDeps(deps);
    const authored = readConfigFileIfPresent(deps, configPath);
    const parsed = parseConfigJson5(authored ?? "{}");
    if (!parsed.ok) {
      return refuse(`config-invalid: ${parsed.error}`);
    }
    const included = resolveConfigIncludesForRead(parsed.parsed, configPath, deps);
    const { resolvedConfigRaw } = resolveConfigForRead(included, env);
    const validated = validateConfigObjectRaw(resolvedConfigRaw, { env });
    let config: OpenClawConfig;
    let legacyConfig: { retireLegacyHeartbeat: boolean } | null = null;
    if (validated.ok) {
      config = validated.config;
    } else {
      const { snapshot, writeOptions } = await createConfigIO({
        env,
        configPath,
        observe: false,
        pluginValidation: "core-only",
      }).readConfigFileSnapshotForWrite();
      const configError = `config-invalid: ${validated.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`;
      if (!snapshot.includedPaths?.length) {
        if (snapshot.raw !== authored) {
          return refuse("The config changed during release admission. Retry the update.");
        }
        const source = snapshot.sourceConfigBeforeMigrations ?? snapshot.sourceConfig;
        legacyConfig = inspectSingleFileLegacyConfig(source, env);
        if (!legacyConfig) {
          return refuse(configError);
        }
        if (isUpgradeFileMount(configPath)) {
          return refuse(
            "Changed config is a single-file mount and cannot be safely restored. Run openclaw doctor --fix before retrying the update. Nothing live was changed.",
          );
        }
        const workshop = getConfigValueAtPath(source, ["skills", "workshop"]);
        if (workshop !== undefined && !canProjectLegacyWorkshop(workshop)) {
          return refuse("config-invalid: skills.workshop: Unsupported legacy Workshop settings.");
        }
        // Check the repaired view only. Startup owns migration and rollback.
        const projected = await withArtifactPreservingStateReads(() =>
          projectLegacyConfigForUpdateAdmission(snapshot, env, false),
        );
        if (!projected) {
          return refuse(configError);
        }
        config = projected;
      } else {
        // Candidate checks never publish the include repair or flatten the authored graph.
        const plan = await withArtifactPreservingStateReads(async () =>
          planLegacyConfigWithPluginContracts(
            await readPluginDoctorContracts({
              config: snapshot.sourceConfig,
              env,
              surface: "configRepair",
            }),
            snapshot,
            writeOptions,
          ),
        );
        if (!plan?.changes.length) {
          return refuse(configError);
        }
        const boundary = resolveConfigIncludeWriteBoundary({
          snapshot,
          nextConfig: plan.nextConfig,
        });
        const includeTarget =
          boundary && writeOptions.includeFileTargetsForWrite?.[boundary.includePath];
        if (
          includeTarget &&
          !isUpgradeRestorePath(path.resolve(resolveStateDir(env)), includeTarget)
        ) {
          return refuse(
            `The release trial cannot restore changed included config ${includeTarget}. Run openclaw doctor --fix before retrying the update. Nothing live was changed.`,
          );
        }
        config = plan.config;
      }
    }
    const { metadataRows } = await preflightStateUpgrade(env, config, legacyConfig ?? undefined);
    return await withPluginCache(createPluginCache(), async () => {
      const activateDiscovery = await prepareBundledDiscoveryMode(env, async () =>
        metadataRows.find((row) => row.state_key === "plugins.bundledDiscovery"),
      );
      activateDiscovery();
      getPersistedInstalledPluginIndexCacheEntry({ env }, () =>
        metadataRows.find((row) => row.state_key === "plugins.installedIndex"),
      );
      return withArtifactPreservingStateReads(() => {
        if (legacyConfig) {
          const result = validateConfigObjectRawWithPlugins(config, { env });
          if (!result.ok) {
            return refuse(
              `config-invalid: ${result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`,
            );
          }
        }
        const report = buildPluginRegistrySnapshotReport({
          config,
          env,
          logger: quietPluginJsonLogger,
        });
        for (const plugin of report.plugins) {
          surfaces.push({
            plugin: plugin.id,
            surface: "manifest",
            ...(plugin.error ? { error: plugin.error } : {}),
          });
        }
        for (const diagnostic of [...report.diagnostics, ...report.registryDiagnostics]) {
          if (
            diagnostic.level === "warn" &&
            isConfiguredPluginPathDiagnosticCode(diagnostic.code)
          ) {
            warnings.push({ code: diagnostic.code, message: diagnostic.message });
          }
          if (diagnostic.level === "error") {
            surfaces.push({
              plugin: diagnostic.pluginId ?? "core",
              surface: "inventory",
              error: diagnostic.message,
            });
          }
        }
        const coreError = surfaces.find((surface) => surface.plugin === "core" && surface.error);
        return coreError ? refuse(coreError.error!) : { ok: true, surfaces, warnings };
      });
    });
  } catch (error) {
    return refuse(formatErrorMessage(error));
  }
}
