export type AiProviderChoice = "environment" | "ollama" | "openai-compatible" | "deepseek-flash-low";

export interface AiProviderStatus {
  etag: string;
  source: "default" | "environment" | "saved";
  enabled: boolean;
  provider: AiProviderChoice;
  effectiveProvider: Exclude<AiProviderChoice, "environment"> | "dsh" | null;
  baseURL: string | null;
  model: string | null;
  credential: "unset" | "stored" | "environment";
  ready: boolean;
  reasoningEffort?: "low";
}

export interface AiProviderChange {
  enabled: boolean;
  provider: AiProviderChoice;
  baseURL?: string;
  model?: string;
  keyAction: "keep" | "replace" | "clear";
  apiKey?: string;
}
