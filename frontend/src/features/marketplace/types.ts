import type { OperationRecord, SourceSearchResult } from "../../api/types";

export type MarketplaceKind = "modpack" | "mod" | "plugin";
export type MarketplacePackLoader = "fabric" | "forge" | "neoforge";

export interface MarketplaceSearch {
  kind: MarketplaceKind;
  q: string;
  instanceId?: string;
  gameVersion?: string;
  loader?: MarketplacePackLoader;
  offset?: number;
  verifyRelease?: boolean;
}

export interface MarketplaceTarget {
  id: string;
  name: string;
  state: string;
  gameVersion: string;
  core: string;
  loader: string;
}

export interface ComponentRelease {
  id: string;
  version: string;
  channel: "release" | "beta" | "alpha";
  publishedAt: string;
  size: number;
  sha512: string;
}

export interface MarketplaceHit extends SourceSearchResult {
  serverSide?: string;
  compatibleVersionId?: string;
  compatibleVersions?: ComponentRelease[];
  versionsTruncated?: boolean;
}

export interface MarketplaceSearchResponse {
  source: "modrinth";
  kind: MarketplaceKind;
  target: MarketplaceTarget | null;
  canInstall: boolean;
  incompatibility: string | null;
  results: MarketplaceHit[];
  nextOffset?: number | null;
  incomplete?: boolean;
  verificationIssue?: Record<string, unknown>;
  totalHits: number;
  offset: number;
  limit: number;
}

export interface MarketplacePackPlan {
  project: { id: string; slug: string; title: string; license?: { id?: string; name?: string } | null };
  version: { id: string; name: string; versionNumber: string };
  artifact: { url: string; fileName: string; size: number; hashes: { sha1: string; sha512: string } };
  gameVersion: string;
  loaders: string[];
  loader: string | null;
  serverSide: string;
  target: "new-instance";
  canImport: boolean;
  warnings: Array<{ code: string; message: string }>;
}

export interface MarketplacePackImportRequest {
  projectId: string;
  versionId: string;
  gameVersion: string;
  loader: string | null;
  expectedSha512: string;
  name: string;
  confirm: true;
}

export interface MarketplaceComponentInstallRequest {
  source: "modrinth";
  projectIdOrSlug: string;
  kind: "mod" | "plugin";
  versionId: string;
  expectedSha512: string;
  confirm: true;
}

export type MarketplaceInstallLookup =
  | { operation: OperationRecord; retryable: boolean; settling?: boolean }
  | { operation: null; pending: true; retryable: false };
