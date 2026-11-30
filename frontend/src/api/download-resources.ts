export type DownloadResourceRef =
  | { kind: "runtime" | "core-cache" | "core" | "inbox-file"; id: string }
  | { kind: "component" | "archive" | "installer" | "imported-mod"; id: string; instanceId: string };

export interface ResourceAnnotation {
  title: string;
  note: string;
  revision: string;
}

export interface DownloadResource {
  name: string;
  owner: string;
  location: string;
  annotation: ResourceAnnotation;
  canEdit: boolean;
  canReveal: boolean;
  cacheRemoval: { revision: string; blocked: string | null } | null;
  componentRemoval: { revision: string; blocked: string | null } | null;
}

export function downloadResourcePath(ref: DownloadResourceRef): string {
  return "/download-resources?" + new URLSearchParams(ref);
}
