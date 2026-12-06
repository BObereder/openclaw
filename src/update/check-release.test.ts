import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as configIO from "../config/io.factory.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import * as upgradeDatabases from "../state/state-upgrade-databases.js";
import { checkRelease } from "./check-release.js";

let root: string;
let env: NodeJS.ProcessEnv;
let configPath: string;

const retiredConfig = {
  agents: {
    defaults: { heartbeat: { every: "0m" } },
    entries: { main: { heartbeat: { every: "30m" } } },
  },
  skills: { workshop: { autonomous: { mode: "auto" } } },
};

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-check-release-"));
  env = {
    ...process.env,
    OPENCLAW_STATE_DIR: root,
    OPENCLAW_HOME: root,
    HOME: root,
    USERPROFILE: root,
    OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS: undefined,
    OPENCLAW_CONFIG_READONLY: undefined,
    OPENCLAW_NIX_MODE: undefined,
  };
  configPath = path.join(root, "openclaw.json");
  await fs.copyFile("test/fixtures/config-corpus/enabled-only.json", configPath);
  await fs.mkdir(path.join(root, "state"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

it.each(["DELETE", "WAL"])(
  "checks old-schema state without migrating or writing artifacts (%s)",
  async (journalMode) => {
    const file = path.join(root, "state", "openclaw.sqlite");
    const db = openNodeSqliteDatabase(file);
    // An older store need not have any current tables for metadata discovery.
    db.exec(`PRAGMA journal_mode = ${journalMode}`);
    db.exec("PRAGMA user_version=1");
    db.close();
    const before = await fs.readFile(file);
    const configBefore = await fs.readFile(configPath);
    const filesBefore = listDirectoryTreeStrictSync(root);
    const result = await checkRelease({ env, configPath });
    expect(result).toMatchObject({ ok: true });
    expect(result.surfaces).toContainEqual({ plugin: "openai", surface: "manifest" });
    expect(await fs.readFile(file)).toEqual(before);
    expect(await fs.readFile(configPath)).toEqual(configBefore);
    expect(listDirectoryTreeStrictSync(root)).toEqual(filesBefore);
  },
);

it("accepts a config whose agents section has no entries, like every other config reader", async () => {
  // `openclaw models set` on a fresh profile writes this shape; loading adds the implicit `main`.
  await fs.writeFile(
    configPath,
    JSON.stringify({ agents: { defaults: { model: { primary: "openai/gpt-5.5" } } } }),
  );
  expect(await checkRelease({ env, configPath })).toMatchObject({ ok: true });
});

it.each([
  ["default heartbeat", { agents: { defaults: retiredConfig.agents.defaults } }],
  ["agent heartbeat", { agents: { entries: retiredConfig.agents.entries } }],
  ["Skill Workshop", { skills: retiredConfig.skills }],
  ["heartbeat and Skill Workshop together", retiredConfig],
] as const)("admits retired %s without changing the profile", async (_label, config) => {
  const configBefore = JSON.stringify(config);
  await fs.writeFile(configPath, configBefore);
  const filesBefore = listDirectoryTreeStrictSync(root);

  const result = await checkRelease({ env, configPath });
  expect(result, result.reason).toMatchObject({ ok: true });
  expect(await fs.readFile(configPath, "utf8")).toBe(configBefore);
  expect(listDirectoryTreeStrictSync(root)).toEqual(filesBefore);
});

it.each([
  [
    "newer-writer metadata",
    { ...retiredConfig, meta: { lastTouchedVersion: "2099.1.1" } },
    "config-invalid: agents.defaults",
  ],
  [
    "an unrelated invalid setting",
    { ...retiredConfig, gateway: { mode: "unsupported" } },
    "gateway.mode",
  ],
  ["an unrelated retired setting alone", { plugins: { installs: {} } }, "plugins"],
  [
    "an unrelated retired setting alongside heartbeat and Workshop",
    { ...retiredConfig, plugins: { installs: {} } },
    'Unrecognized key: "installs"',
  ],
  [
    "an invalid Workshop mode",
    { ...retiredConfig, skills: { workshop: { autonomous: { mode: "not-a-mode" } } } },
    "plugins.entries.skill-workshop.config",
  ],
  [
    "a malformed Workshop autonomous block",
    { ...retiredConfig, skills: { workshop: { autonomous: "auto" } } },
    "skills.workshop",
  ],
  [
    "an unknown legacy Workshop field",
    { ...retiredConfig, skills: { workshop: { autonomous: { modee: "auto" } } } },
    "skills.workshop",
  ],
  [
    "a nonboolean legacy Workshop switch",
    { ...retiredConfig, skills: { workshop: { autonomous: { enabled: "false" } } } },
    "skills.workshop",
  ],
  [
    "an invalid already migrated Workshop config alongside retired heartbeat",
    {
      agents: retiredConfig.agents,
      meta: { migrations: { skillWorkshopPlugin: true } },
      plugins: { entries: { "skill-workshop": { config: { autonomous: { mode: "bogus" } } } } },
    },
    "plugins.entries.skill-workshop.config",
  ],
] as const)("refuses %s without changing the profile", async (_label, config, reason) => {
  const configBefore = JSON.stringify(config);
  await fs.writeFile(configPath, configBefore);
  const filesBefore = listDirectoryTreeStrictSync(root);

  expect(await checkRelease({ env, configPath })).toMatchObject({
    ok: false,
    reason: expect.stringContaining(reason),
  });
  expect(await fs.readFile(configPath, "utf8")).toBe(configBefore);
  expect(listDirectoryTreeStrictSync(root)).toEqual(filesBefore);
});

it("refuses a config replaced during legacy admission", async () => {
  const initial = JSON.stringify({ agents: retiredConfig.agents });
  const updated = JSON.stringify({
    ...retiredConfig,
    skills: { workshop: { autonomous: { mode: "not-a-mode" } } },
  });
  await fs.writeFile(configPath, initial);
  const createConfigIO = configIO.createConfigIO;
  const replacement = vi.spyOn(configIO, "createConfigIO").mockImplementationOnce((options) => {
    const io = createConfigIO(options);
    return {
      ...io,
      readConfigFileSnapshotForWrite: async (...args) => {
        await fs.writeFile(configPath, updated);
        return io.readConfigFileSnapshotForWrite(...args);
      },
    };
  });
  try {
    expect(await checkRelease({ env, configPath })).toMatchObject({ ok: false });
    expect(await fs.readFile(configPath, "utf8")).toBe(updated);
  } finally {
    replacement.mockRestore();
  }
});

it("refuses legacy config on a single-file mount before activation", async () => {
  const authored = JSON.stringify(retiredConfig);
  await fs.writeFile(configPath, authored);
  const mount = vi.spyOn(upgradeDatabases, "isUpgradeFileMount").mockReturnValue(true);
  try {
    expect(await checkRelease({ env, configPath })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("single-file mount"),
    });
    expect(await fs.readFile(configPath, "utf8")).toBe(authored);
  } finally {
    mount.mockRestore();
  }
});

it("checks migrated Workshop config against the explicitly selected plugin", async () => {
  const plugin = path.join(root, "local-workshop-plugin");
  await fs.mkdir(plugin, { mode: 0o755 });
  await fs.writeFile(path.join(plugin, "index.js"), "export default {};");
  await fs.writeFile(
    path.join(plugin, "openclaw.plugin.json"),
    JSON.stringify({
      id: "skill-workshop",
      configSchema: {
        type: "object",
        properties: { siteSpecific: { type: "string" } },
        required: ["siteSpecific"],
      },
    }),
  );
  const authored = JSON.stringify({ ...retiredConfig, plugins: { load: { paths: [plugin] } } });
  await fs.writeFile(configPath, authored);
  const filesBefore = listDirectoryTreeStrictSync(root);

  expect(await checkRelease({ env, configPath })).toMatchObject({
    ok: false,
    reason: expect.stringContaining("siteSpecific"),
  });
  expect(await fs.readFile(configPath, "utf8")).toBe(authored);
  expect(listDirectoryTreeStrictSync(root)).toEqual(filesBefore);
});

it("admits an unavailable configured plugin path and reports its typed warning", async () => {
  const missing = path.join(root, "missing-plugin");
  await fs.writeFile(configPath, JSON.stringify({ plugins: { load: { paths: [missing] } } }));
  const result = await checkRelease({ env, configPath });
  expect(result.ok).toBe(true);
  expect(result.warnings).toContainEqual({
    code: "configured-plugin-path-unavailable",
    message: expect.stringContaining(missing),
  });
});

it.each(["state", "agent"] as const)(
  "refuses a newer %s schema by reading its file directly",
  async (kind) => {
    const dir =
      kind === "state" ? path.join(root, "state") : path.join(root, "agents", "main", "agent");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, kind === "state" ? "openclaw.sqlite" : "openclaw-agent.sqlite");
    const db = openNodeSqliteDatabase(file);
    db.exec(
      `PRAGMA user_version=${(kind === "state" ? OPENCLAW_STATE_SCHEMA_VERSION : OPENCLAW_AGENT_SCHEMA_VERSION) + 1}`,
    );
    db.close();
    const before = await fs.readFile(file);
    const reason = expect.stringContaining(
      kind === "state"
        ? `uses newer schema version ${OPENCLAW_STATE_SCHEMA_VERSION + 1}`
        : "agent-schema-newer",
    );
    expect(await checkRelease({ env, configPath })).toMatchObject({ ok: false, reason });
    await fs.writeFile(configPath, JSON.stringify(retiredConfig));
    expect(await checkRelease({ env, configPath })).toMatchObject({ ok: false, reason });
    expect(await fs.readFile(file)).toEqual(before);
  },
);
