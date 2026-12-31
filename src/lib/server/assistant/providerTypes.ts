// src/lib/server/assistant/providerTypes.ts
export interface ProviderToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
