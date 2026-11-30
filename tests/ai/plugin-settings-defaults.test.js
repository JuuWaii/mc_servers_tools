import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readPluginSettingsDefaults, readPluginSettingsDescriptor } from "../../backend/ai/plugin-settings-defaults.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "mc001-translation-defaults-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    async archive(name, entries) {
      const path = join(root, name + ".jar");
      execFileSync("zip", ["-qy", path, ...entries], { cwd: root });
      return readFile(path);
    },
  };
}

test("uses the one exact publisher default entry in the verified JAR bytes", async t => {
  const { root, archive } = await fixture(t);
  const source = "# Publisher default\nallow-flight: false\n";
  await mkdir(join(root, "nested"));
  await Promise.all([
    writeFile(join(root, "config.yml"), source),
    writeFile(join(root, "nested", "config.yml"), "another-setting: true\n"),
  ]);
  const jarBuffer = await archive("multiple", ["config.yml", "nested/config.yml"]);
  assert.equal(await readPluginSettingsDefaults({ jarBuffer, file: "config.yml" }), source);
  assert.equal(await readPluginSettingsDefaults({ jarBuffer, file: "nested/config.yml" }), null);
  assert.equal(await readPluginSettingsDefaults({ jarBuffer, file: "config.json" }), null);
  const onlyNested = await archive("nested", ["nested/config.yml"]);
  assert.equal(await readPluginSettingsDefaults({ jarBuffer: onlyNested, file: "config.yml" }), null);
});

test("rejects duplicate, linked, oversized, corrupt and non-UTF-8 defaults", async t => {
  const { root, archive } = await fixture(t);
  const readDefault = jarBuffer => readPluginSettingsDefaults({ jarBuffer, file: "config.yml" });
  await writeFile(join(root, "second.yml"), "entry: true");
  await symlink("second.yml", join(root, "config.yml"));
  assert.equal(await readDefault(await archive("linked", ["config.yml"])), null);
  await rm(join(root, "config.yml"));
  await writeFile(join(root, "config.yml"), "x".repeat(256 * 1024 + 1));
  assert.equal(await readDefault(await archive("oversized", ["config.yml"])), null);
  await writeFile(join(root, "config.yml"), Buffer.from([0xff]));
  assert.equal(await readDefault(await archive("not-utf8", ["config.yml"])), null);
  await writeFile(join(root, "config.yml"), "entry: false");
  const duplicate = await archive("duplicate", ["config.yml", "second.yml"]);
  const old = Buffer.from("second.yml");
  const replacement = Buffer.from("config.yml");
  for (let offset = duplicate.indexOf(old); offset !== -1; offset = duplicate.indexOf(old, offset + old.length)) {
    replacement.copy(duplicate, offset);
  }
  assert.equal(await readDefault(duplicate), null);
  assert.equal(await readDefault(Buffer.from("incorrect ZIP")), null);
});

test("descriptor reads support only the two literal server plugin manifests", async t => {
  const { root, archive } = await fixture(t);
  const descriptor = "name: FixturePlugin\nversion: 1.0\nmain: fixture.Plugin\n";
  await Promise.all([
    writeFile(join(root, "plugin.yml"), descriptor),
    writeFile(join(root, "paper-plugin.yml"), descriptor),
    writeFile(join(root, "other.yml"), descriptor),
  ]);
  const jarBuffer = await archive("descriptor", ["plugin.yml", "paper-plugin.yml", "other.yml"]);
  assert.equal(await readPluginSettingsDescriptor({ jarBuffer, file: "plugin.yml" }), descriptor);
  assert.equal(await readPluginSettingsDescriptor({ jarBuffer, file: "paper-plugin.yml" }), descriptor);
  assert.equal(await readPluginSettingsDescriptor({ jarBuffer, file: "other.yml" }), null);
  assert.equal(await readPluginSettingsDefaults({ jarBuffer, file: "plugin.yml" }), null);
});
