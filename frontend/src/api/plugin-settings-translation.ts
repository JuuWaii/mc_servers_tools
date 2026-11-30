export interface PluginTranslationTarget {
  instanceId: string;
  componentId: string;
  file: string;
  etag: string;
}

export type PluginTranslationRequest =
  | { action: "disable" }
  | { action: "enable"; providerScope: string; confirmOutbound: true }
  | { action: "translate"; providerScope: string };

export interface PluginSettingTranslation {
  label?: string;
  description?: string;
}

export interface PluginTranslationSnapshot {
  etag: string;
  provider: { mode: "local" | "external"; destination: string; scope: string } | null;
  granted: boolean;
  working: boolean;
  pendingCount: number;
  unavailableCount: number;
  translations: Array<PluginSettingTranslation & { id: string }>;
}

export function pluginTranslationPath({ instanceId, componentId, file }: PluginTranslationTarget) {
  return `/instances/${encodeURIComponent(instanceId)}/components/${encodeURIComponent(componentId)}/settings/translation?file=${encodeURIComponent(file)}`;
}
