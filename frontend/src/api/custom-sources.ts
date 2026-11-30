export type CustomSourceKind = "core" | "mod" | "plugin" | "modpack";
export type CustomSourceLoader = "fabric" | "forge" | "neoforge" | "vanilla";

export interface CustomSource {
  id: string;
  name: string;
  host: string;
  kinds: CustomSourceKind[];
  enabled: boolean;
  manifestUrl?: string;
}

export interface CustomSources {
  sources: CustomSource[];
  canManage: boolean;
  canInstall: boolean;
  canImport: boolean;
}

export interface CustomSourceConfiguration {
  name: string;
  manifestUrl: string;
  kinds: CustomSourceKind[];
  trustConfirmed: true;
}

export interface CustomSourceTarget {
  id: string;
  name: string;
  state: string;
  core: string;
  mcVersion: string;
  loader: string;
}

export interface CustomSourceSearch {
  kind: CustomSourceKind;
  instanceId?: string;
  q?: string;
  gameVersion?: string;
  loader?: CustomSourceLoader;
}

export interface CustomSourceFile {
  fileName: string;
  size: number;
  sha256: string;
}

export interface CustomSourceEntry {
  id: string;
  kind: CustomSourceKind;
  name: string;
  version: string;
  gameVersion: string;
  loader: CustomSourceLoader | null;
  provider: "paper" | "folia" | null;
  build: string | null;
  license: string | null;
  foliaCompatible: boolean;
  file: CustomSourceFile;
}

export interface CustomSourceSelection {
  kind: CustomSourceKind;
  entryId: string;
  instanceId?: string;
}

export interface CustomSourcePlan extends Omit<CustomSourceEntry, "id" | "foliaCompatible">, CustomSourceSelection {
  sourceId: string;
  sourceName: string;
  host: string;
  target: CustomSourceTarget | null;
  reviewId: string;
  blockers: { code: string; message: string }[];
  warnings: { code: string; message: string }[];
  installable: boolean;
  verification: "official-sha256-matched" | "source-sha256-required";
}

export interface CustomSourceInstall extends CustomSourceSelection {
  expectedSha256: string;
  reviewId: string;
  name?: string;
  confirm: true;
  trustConfirmed: true;
}
