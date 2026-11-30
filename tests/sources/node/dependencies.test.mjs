import assert from "node:assert/strict";
import test from "node:test";

import { dependencyCheck } from "../../../backend/components/dependencies.mjs";

const installed = {
  "modrinth:a": { project: { id: "a" } },
  "modrinth:b": { project: { id: "b" } },
};

test("required dependency missing blocks without auto-install", () => {
  const r = dependencyCheck({
    selfProjectId: "self",
    installed,
    dependencies: [
      { project_id: "a", dependency_type: "required" },
      { project_id: "missing", dependency_type: "required", file_name: "dep.jar" },
    ],
  });
  assert.equal(r.dependencies.autoInstall, false);
  assert.equal(r.dependencies.required.length, 2);
  assert.equal(r.dependencies.missing.length, 1);
  assert.equal(r.dependencies.missing[0].projectId, "missing");
  assert.ok(r.blockers.some((b) => b.code === "DEPENDENCY_MISSING"));
});

test("optional/incompatible dependency handling", () => {
  const optional = dependencyCheck({
    selfProjectId: "self",
    installed,
    dependencies: [{ project_id: "optional-x", dependency_type: "optional" }],
  });
  assert.equal(optional.blockers.length, 0);
  assert.ok(optional.warnings.some((w) => w.code === "DEPENDENCY_OPTIONAL"));
  assert.equal(optional.dependencies.optional.length, 1);

  const incompatible = dependencyCheck({
    selfProjectId: "self",
    installed,
    dependencies: [{ project_id: "a", dependency_type: "incompatible" }],
  });
  assert.ok(incompatible.blockers.some((b) => b.code === "DEPENDENCY_INCOMPATIBLE"));
  assert.equal(incompatible.dependencies.incompatible.length, 1);
});

test("installed required dependency passes and self is ignored", () => {
  const r = dependencyCheck({
    selfProjectId: "self",
    installed,
    dependencies: [
      { project_id: "self", dependency_type: "required" },
      { project_id: "a", dependency_type: "required" },
    ],
  });
  assert.equal(r.blockers.length, 0);
  assert.equal(r.dependencies.required.length, 1);
  assert.equal(r.dependencies.missing.length, 0);
});

test("required and incompatible pins use the active artifact version, including version-only dependencies", () => {
  const installed = {
    active: {project: {id: "plugin"}, enabled: true, artifact: {upstream: {versionId: "v1"}}},
    disabled: {project: {id: "mod"}, enabled: false, artifact: {upstream: {versionId: "v2"}}},
  };
  const check = (type, project, version) => dependencyCheck({installed, dependencies: [
    {dependency_type: type, project_id: project, version_id: version},
  ]}).blockers.map(b => b.code);
  assert.deepEqual(check("required", "plugin", "v1"), []);
  assert.deepEqual(check("required", "plugin", "v2"), ["DEPENDENCY_MISSING"]);
  assert.deepEqual(check("required", null, "v1"), []);
  assert.deepEqual(check("required", "mod", "v2"), ["DEPENDENCY_MISSING"]);
  assert.deepEqual(check("incompatible", "plugin", "v2"), []);
  assert.deepEqual(check("incompatible", null, "v1"), ["DEPENDENCY_INCOMPATIBLE"]);
  delete installed.active.artifact;
  assert.deepEqual(check("required", "plugin", "v1"), ["DEPENDENCY_MISSING"]);
  assert.deepEqual(check("incompatible", "plugin", "v1"), ["DEPENDENCY_INCOMPATIBLE"]);
});
