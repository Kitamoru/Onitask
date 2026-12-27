// lib/boardOnboarding.ts (src/lib/boardOnboarding.ts)
// Клиент- и сервер-безопасные константы/типы онбординга и сборка payload
// для существующего POST /api/workspaces.

export const BOARD_SETUP_MAX_CONTEXT_LENGTH = 2500;
export const BOARD_SUMMARY_MAX_LENGTH = 1200;

export interface BoardSetupSettings {
  sprint_enabled: boolean;
  story_points_enabled: boolean;
  cognitive_budget_enabled: boolean;
  deadline_signals_enabled: boolean;
}

export const DEFAULT_BOARD_SETTINGS: BoardSetupSettings = {
  sprint_enabled: false,
  story_points_enabled: false,
  cognitive_budget_enabled: false,
  deadline_signals_enabled: false,
};

export interface BuildBoardCreationPayloadParams {
  initData: string;
  name: string;
  prefix: string;
  summary: string;
  settings: BoardSetupSettings;
}

export function buildBoardCreationPayload(
  params: BuildBoardCreationPayloadParams,
): Record<string, unknown> {
  const summary = params.summary.trim().slice(0, BOARD_SUMMARY_MAX_LENGTH);
  const payload: Record<string, unknown> = {
    init_data: params.initData,
    name: params.name.trim(),
    slug: params.prefix.toLowerCase(),
    story_points_config: {
      enabled: params.settings.story_points_enabled,
      sprint_enabled: params.settings.sprint_enabled,
      values: [1, 2, 3, 5, 8],
    },
    enable_cognitive_budget: params.settings.cognitive_budget_enabled,
    doc_kb_enabled: false,
  };
  if (summary) payload.workspace_context = summary;
  if (params.settings.deadline_signals_enabled) {
    payload.deadline_signals = [
      { value: 3, label: '3 дня' },
      { value: 1, label: '1 день' },
    ];
  }
  return payload;
}
