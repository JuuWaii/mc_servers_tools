export interface PluginSetting {
  id: string;
  path: string[];
  key: string;
  kind: "boolean" | "number" | "enum" | "text" | "unsupported";
  value: string | boolean | null;
  sensitive: boolean;
  label?: string;
  description?: string;
  options?: string[];
}

export interface PluginSettingsView {
  files: string[];
  document: {
    file: string;
    format: string;
    etag: string;
    fields: PluginSetting[];
    readOnlyReason?: string;
  } | null;
  writable: boolean;
  canOperate?: boolean;
}

export interface PluginSettingChange {
  id: string;
  value: string | boolean;
}
