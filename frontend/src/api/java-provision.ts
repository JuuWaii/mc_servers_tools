export interface JavaProvisionPlan {
  instanceId: string;
  gameVersion: string;
  core: string;
  loader: string | null;
  loaderVersion: string | null;
  requiredMajor: number | null;
  architecture: "arm64" | "x86_64" | null;
  revision: string;
  available: boolean;
  canProvision: boolean;
  reason: "unsupported_platform" | "unknown_requirement" | null;
  activeOperationId: string | null;
}
