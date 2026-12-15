import type { ClientPlan } from "../../api/client-pack";

export type PlayerFeedback = { kind: "different" } | {
  kind: "full" | "prefix";
  found: number;
  required: number;
  missing: ClientPlan["mods"];
  duplicates: ClientPlan["mods"];
  extras: number;
  unreadable: number;
  optionalMissing: number;
};

const MAX_MODS = 512;
const MAX_JARS = 1024;
const ID = /^[A-Za-z0-9]{8}$/;
const GAME = /^\d{1,4}\.\d{1,4}(?:\.\d{1,4})?$/;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("无法核对摘要，请检查当前清单并粘贴完整的方屿模组核对摘要。");
}

// CheckResult omits zero counts, and omits the entire line when all are zero.
function counts(line?: string) {
  const parts = line?.split(" · ", 6) ?? [];
  function take(label: string) {
    const prefix = label + " ";
    if (!parts[0]?.startsWith(prefix)) return 0;
    const value = parts.shift()!.slice(prefix.length);
    check(/^[1-9]\d{0,3}$/.test(value));
    return Number(value);
  }
  const missing = take("必需未匹配");
  const unreadable = take("无法读取");
  const duplicates = take("重复副本");
  const extras = take("清单外");
  const optionalMissing = take("可选未匹配");
  check(!parts.length);
  return { missing, unreadable, duplicates, extras, optionalMissing };
}

function parse(text: string) {
  check(typeof text === "string" && text.length <= 32 * 1024);
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex(line => line !== "");
  while (lines.at(-1) === "") lines.pop();
  check(first >= 0 && lines.length - first >= 2 && lines.length - first <= MAX_MODS + 3);
  const [header, summary, issues, ...rows] = lines.slice(first);
  const identity = /^方屿模组核对 · Minecraft (\S+) · 清单 ([a-f0-9]{12}|[a-f0-9]{64})$/.exec(header!);
  check(identity && GAME.test(identity[1]!));
  let found = 0, required = 0;
  if (summary !== "只有可选模组") {
    const totals = /^必需模组已匹配 (0|[1-9]\d{0,2}) \/ ([1-9]\d{0,2})$/.exec(summary!);
    check(totals);
    found = Number(totals[1]);
    required = Number(totals[2]);
  }
  const { missing, duplicates, extras, unreadable, optionalMissing } = counts(issues);
  check(required - found === missing && rows.length === missing + duplicates);
  const projects = new Set<string>(), versions = new Set<string>();
  let optionalDuplicates = 0;
  const details = rows.map((line, index) => {
    const row = /^(未匹配|重复) (必需|可选) · ([A-Za-z0-9]{8}) · ([A-Za-z0-9]{8})$/.exec(line);
    check(row && (index < missing ? row[1] === "未匹配" && row[2] === "必需" : row[1] === "重复"));
    const project = row[3]!, version = row[4]!;
    check(!projects.has(project) && !versions.has(version));
    projects.add(project);
    versions.add(version);
    if (row[2] === "可选") optionalDuplicates++;
    return { project, version, client: row[2] === "必需" ? "required" : "optional" };
  });
  // A duplicate row counts a project, not its copies. Each implies at least
  // one extra JAR. Even a different manifest must admit a possible file count.
  const minOptional = Math.max(required ? 0 : 1, optionalMissing + optionalDuplicates);
  const minJars = found + (minOptional - optionalMissing) + duplicates + extras + unreadable;
  check(duplicates - optionalDuplicates <= found && required + minOptional <= MAX_MODS && minJars <= MAX_JARS);
  return { game: identity[1]!, digest: identity[2]!, found, required, extras, unreadable,
    optionalMissing, minOptional, minJars, missing, details };
}

// A matching identifier says nothing about who wrote the text or which files
// are actually installed. Only return mod objects from the owner's own plan.
export function readPlayerFeedback(text: string, plan: ClientPlan): PlayerFeedback {
  const report = parse(text);
  const game = plan?.dependencies?.minecraft;
  check(plan?.ready === true && typeof game === "string" && GAME.test(game) &&
    typeof plan.versionId === "string" && /^[a-f0-9]{64}$/.test(plan.versionId));
  if (game !== report.game || !plan.versionId.startsWith(report.digest)) return { kind: "different" };

  const { found, required, optionalMissing, extras, unreadable } = report;
  const positions = new Map<string, number>(), versions = new Set<string>();
  check(Array.isArray(plan.mods) && plan.mods.length <= MAX_MODS);
  let optional = 0;
  for (const [index, mod] of plan.mods.entries()) {
    check(mod && typeof mod.project === "string" && ID.test(mod.project) && !positions.has(mod.project) &&
      typeof mod.version === "string" && ID.test(mod.version) && !versions.has(mod.version) &&
      typeof mod.title === "string" && mod.title.length <= 100 && mod.title.trim() && !/[\p{Cc}\p{Cf}]/u.test(mod.title) &&
      (mod.client === "required" || mod.client === "optional"));
    positions.set(mod.project, index);
    versions.add(mod.version);
    if (mod.client === "optional") optional++;
  }
  // Every additional optional mod not counted as missing also matched a JAR.
  check(required === plan.mods.length - optional && optional >= report.minOptional &&
    report.minJars + (optional - report.minOptional) <= MAX_JARS);

  // Both groups preserve manifest order independently, even across pages.
  const missing: ClientPlan["mods"] = [], duplicates: ClientPlan["mods"] = [];
  let previous = -1;
  for (const [index, row] of report.details.entries()) {
    if (index === report.missing) previous = -1;
    const position = positions.get(row.project);
    check(position !== undefined && position > previous);
    const mod = plan.mods[position]!;
    check(mod.version === row.version && mod.client === row.client);
    (index < report.missing ? missing : duplicates).push(mod);
    previous = position;
  }
  return { kind: report.digest.length === 64 ? "full" : "prefix", found, required,
    missing, duplicates, extras, unreadable, optionalMissing };
}
