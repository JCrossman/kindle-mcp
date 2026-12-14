import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig, readSettingsFile, seedSharedVault, vaultMismatch, vaultProblem, writeSettingsFile } from "../src/config.js";

// Each test gets its own home, so one test's settings file never reaches the next.
beforeEach(() => {
  vi.stubEnv("HOME", mkdtempSync(join(tmpdir(), "kindle-home-")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("loadConfig", () => {
  it("treats unexpanded bundle placeholders as unset", () => {
    const cfg = loadConfig({
      KINDLE_MCP_HOME: "${user_config.kindle_home}",
      KINDLE_VAULT: "${user_config.vault}",
      KINDLE_VAULT_FOLDER: "${user_config.vault_folder}",
      KINDLE_BROWSER_PATH: "${user_config.browser_path}",
    });
    expect(cfg.home).toBe(join(homedir(), ".kindle-mcp"));
    expect(cfg.vault).toBeNull();
    expect(cfg.vaultFolder).toBe("Kindle");
    expect(cfg.browserPath).toBeNull();
  });
  it("treats an unexpanded ${HOME} default as unset rather than a literal folder", () => {
    expect(loadConfig({ KINDLE_MCP_HOME: "${HOME}/.kindle-mcp" }).home).toBe(join(homedir(), ".kindle-mcp"));
  });
  it("keeps real values, including shell references inside the on-pending command", () => {
    const cfg = loadConfig({ KINDLE_MCP_HOME: "/data/kindle", KINDLE_VAULT: "/vault", KINDLE_ON_PENDING: 'claude -p "${PROMPT}"', KINDLE_REQUEST_DELAY: "2" });
    expect(cfg.home).toBe("/data/kindle");
    expect(cfg.vault).toBe("/vault");
    expect(cfg.onPending).toBe('claude -p "${PROMPT}"');
    expect(cfg.requestDelayMs).toBe(2000);
    expect(loadConfig({ KINDLE_ON_PENDING: "${user_config.hook}" }).onPending).toBeNull();
    expect(loadConfig({ KINDLE_REQUEST_DELAY: "soon" }).requestDelayMs).toBe(1500);
  });
  it("reads the 1.1 settings: on by default, off by word, placeholders ignored", () => {
    const d = loadConfig({});
    expect([d.actOnCommands, d.autoFile, d.linkNotes, d.linkExclude, d.syncBudgetMs]).toEqual([true, true, true, [], 40_000]);
    const off = loadConfig({ KINDLE_ACT_ON_COMMANDS: "false", KINDLE_AUTO_FILE: "0", KINDLE_LINK_NOTES: "No", KINDLE_LINK_EXCLUDE: " Journal , Private/Health ,", KINDLE_SYNC_BUDGET_MS: "5000" });
    expect([off.actOnCommands, off.autoFile, off.linkNotes, off.linkExclude, off.syncBudgetMs]).toEqual([false, false, false, ["Journal", "Private/Health"], 5000]);
    const unset = loadConfig({ KINDLE_ACT_ON_COMMANDS: "${user_config.act_on_commands}", KINDLE_LINK_EXCLUDE: "${user_config.link_exclude}" });
    expect([unset.actOnCommands, unset.linkExclude]).toEqual([true, []]);
    expect(loadConfig({ KINDLE_VAULT_FOLDER: "\\Reading\\Kindle\\" }).vaultFolder).toBe("Reading/Kindle");
    expect(loadConfig({ KINDLE_VAULT_FOLDER: "../outside" }).vaultFolder).toBe("Kindle");
  });

  it("reads the settings file, and the environment overrides it key by key", () => {
    const home = mkdtempSync(join(tmpdir(), "kindle-cfg-"));
    const vault = mkdtempSync(join(tmpdir(), "kindle-vault-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({
      vault: vault, vault_folder: "Reading/Kindle", act_on_commands: false, link_exclude: ["Journal", "Private"], unknown: 1,
    }));
    const cfg = loadConfig({ KINDLE_MCP_HOME: home });
    expect([cfg.vault, cfg.vaultFolder, cfg.actOnCommands, cfg.linkExclude]).toEqual([vault, "Reading/Kindle", false, ["Journal", "Private"]]);
    expect(cfg.sources).toMatchObject({ vault: "config file", act_on_commands: "config file", auto_file: "default" });
    expect(cfg.settingsPath).toBe(join(home, "config.json"));

    const env = loadConfig({ KINDLE_MCP_HOME: home, KINDLE_VAULT: "/elsewhere", KINDLE_ACT_ON_COMMANDS: "true" });
    expect([env.vault, env.actOnCommands, env.vaultFolder]).toEqual(["/elsewhere", true, "Reading/Kindle"]);
    expect(env.sources).toMatchObject({ vault: "environment", vault_folder: "config file" });

    // What an extension or plugin passes for a setting left empty: the file still applies.
    const empty = loadConfig({ KINDLE_MCP_HOME: home, KINDLE_VAULT: "", KINDLE_VAULT_FOLDER: "${user_config.vault_folder}" });
    expect([empty.vault, empty.vaultFolder]).toEqual([vault, "Reading/Kindle"]);
  });

  it("inside a plugin, the settings file beats the bundle's built-in defaults", () => {
    const home = mkdtempSync(join(tmpdir(), "kindle-cfg-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ act_on_commands: false, vault_folder: "Reading" }));
    // What a plugin's bundle passes: its defaults, since it has no settings screen.
    const bundle = { KINDLE_MCP_HOME: home, KINDLE_ACT_ON_COMMANDS: "true", KINDLE_AUTO_FILE: "true", KINDLE_VAULT_FOLDER: "" };
    const plugin = loadConfig({ ...bundle, CLAUDE_PLUGIN_ROOT: "/plugins/kindle" });
    expect([plugin.inPlugin, plugin.actOnCommands, plugin.autoFile, plugin.vaultFolder]).toEqual([true, false, true, "Reading"]);
    expect(plugin.sources).toMatchObject({ act_on_commands: "config file", auto_file: "environment" });
    // The Desktop extension passes what the user set in its settings: that wins.
    const extension = loadConfig(bundle);
    expect([extension.inPlugin, extension.actOnCommands]).toEqual([false, true]);
  });

  it("ignores an unreadable settings file, with a warning", () => {
    const home = mkdtempSync(join(tmpdir(), "kindle-cfg-"));
    writeFileSync(join(home, "config.json"), "{ not json");
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(loadConfig({ KINDLE_MCP_HOME: home }).vault).toBeNull();
    expect(warn.mock.calls[0][0]).toMatch(/ignoring .*config\.json/);
  });

  it("ignores a value of the wrong type for its key, with a warning", () => {
    const home = mkdtempSync(join(tmpdir(), "kindle-cfg-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({
      browser_path: false, vault: 3, act_on_commands: "maybe", link_exclude: [1], auto_file: "no", vault_folder: "K",
    }));
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const cfg = loadConfig({ KINDLE_MCP_HOME: home });
    expect([cfg.browserPath, cfg.vault, cfg.actOnCommands, cfg.linkExclude, cfg.autoFile, cfg.vaultFolder]).toEqual([null, null, true, [], false, "K"]);
    expect(warn.mock.calls[0][0]).toMatch(/ignoring vault, act_on_commands, link_exclude, browser_path in .*: wrong type/);
  });

  it("changes the settings file one process at a time", () => {
    const path = join(mkdtempSync(join(tmpdir(), "kindle-cfg-")), "config.json");
    writeSettingsFile(path, { vault_folder: "K" });
    expect(existsSync(`${path}.lock`)).toBe(false); // released after each write
    writeFileSync(`${path}.lock`, ""); // another process is writing
    expect(() => writeSettingsFile(path, { vault_folder: "X" }, 50)).toThrow(/being changed by another process/);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.lock`, old, old); // ...or crashed long ago
    writeSettingsFile(path, { vault_folder: "Y" }, 50);
    expect([readSettingsFile(path).vault_folder, existsSync(`${path}.lock`)]).toEqual(["Y", false]);
  });

  it("writes settings without losing the others, and removes one with null", () => {
    const path = join(mkdtempSync(join(tmpdir(), "kindle-cfg-")), "sub", "config.json");
    writeSettingsFile(path, { vault: "/v", act_on_commands: false });
    writeSettingsFile(path, { vault_folder: "K" });
    expect(readSettingsFile(path)).toEqual({ vault: "/v", act_on_commands: false, vault_folder: "K" });
    writeSettingsFile(path, { act_on_commands: null });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ vault: "/v", vault_folder: "K" });
  });

  it("keeps what it doesn't know in the settings file, and never overwrites one it can't read", () => {
    const path = join(mkdtempSync(join(tmpdir(), "kindle-cfg-")), "config.json");
    // A key from a newer version, and a value this version reads as the wrong type: both survive a write.
    writeFileSync(path, JSON.stringify({ future_key: { a: 1 }, link_exclude: { b: 2 } }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    writeSettingsFile(path, { vault_folder: "K" });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ future_key: { a: 1 }, link_exclude: { b: 2 }, vault_folder: "K" });
    writeFileSync(path, "{ half-edited");
    expect(() => writeSettingsFile(path, { vault_folder: "X" })).toThrow(/Left .*config\.json unchanged/);
    expect(readFileSync(path, "utf8")).toBe("{ half-edited");
    writeFileSync(path, "\n"); // empty: nothing to keep
    writeSettingsFile(path, { vault_folder: "Y" });
    expect(readSettingsFile(path)).toEqual({ vault_folder: "Y" });
  });

  it("saves the app's own vault for the other apps once, and reports when they differ", () => {
    const home = mkdtempSync(join(tmpdir(), "kindle-cfg-"));
    const vault = join(home, "Vault");
    const other = join(home, "Other");
    mkdirSync(join(vault, ".settings"), { recursive: true });
    mkdirSync(join(other, ".settings"), { recursive: true });
    const env = { KINDLE_MCP_HOME: home, KINDLE_VAULT: vault };
    expect(seedSharedVault(loadConfig({ ...env, CLAUDE_PLUGIN_ROOT: "/plugins/kindle" }))).toBe(false); // a plugin's vault comes from the file
    expect(seedSharedVault(loadConfig({ ...env, KINDLE_VAULT: join(home, "NotAVault") }))).toBe(false);
    expect(existsSync(join(home, "config.json"))).toBe(false);

    const cfg = loadConfig(env);
    expect(vaultMismatch(cfg)).toBeNull();
    expect(seedSharedVault(cfg)).toBe(true);
    expect(readSettingsFile(join(home, "config.json")).vault).toBe(vault);
    expect(seedSharedVault(loadConfig({ ...env, KINDLE_VAULT: other }))).toBe(false); // never replaces a saved vault
    expect(readSettingsFile(join(home, "config.json")).vault).toBe(vault);

    expect(vaultMismatch(loadConfig(env))).toBeNull();
    expect(vaultMismatch(loadConfig({ ...env, KINDLE_VAULT: `${vault}/` }))).toBeNull(); // the same folder, written differently
    expect(vaultMismatch(loadConfig({ ...env, KINDLE_VAULT: other }))).toMatchObject({ this_app: other, saved: vault });
    expect(vaultMismatch(loadConfig({ ...env, KINDLE_VAULT: other, CLAUDE_PLUGIN_ROOT: "/plugins/kindle" }))).toBeNull();
    // With a vault saved, another app's folder is never paired with it.
    expect(seedSharedVault(loadConfig({ ...env, KINDLE_VAULT: other, KINDLE_VAULT_FOLDER: "Reading" }))).toBe(false);
    expect(readSettingsFile(join(home, "config.json"))).toEqual({ vault: vault });
  });

  it("accepts a folder of Markdown notes as the vault", () => {
    const dir = mkdtempSync(join(tmpdir(), "kindle-vault-"));
    expect(vaultProblem(join(dir, "missing"))).toMatch(/There is no folder/);
    expect(vaultProblem("Documents/Notes")).toMatch(/full path/);
    expect(vaultProblem(dir)).toBeNull(); // an empty folder starts a new vault
    writeFileSync(join(dir, "notes.txt"), "x");
    expect(vaultProblem(dir)).toMatch(/has no Markdown notes/);
    mkdirSync(join(dir, "Ideas"));
    writeFileSync(join(dir, "Ideas", "Idea.md"), "x");
    expect(vaultProblem(`${dir} `)).toBeNull();
    const other = mkdtempSync(join(tmpdir(), "kindle-vault-"));
    writeFileSync(join(other, "Welcome.md"), "x");
    expect(vaultProblem(other)).toBeNull();
    expect(vaultProblem("/")).toMatch(/whole disk/);
  });
});
