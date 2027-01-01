// lib/domain/agent/queryBoardAnalytics.ts
// MCP/assistant tool query_board_analytics. Read-only, без квоты.
// Валидирует аргументы (строгая схема, только белый список метрик/фильтров)
// и вызывает серверный аналитический слой: цифры считаются на сервере по
// каталогу метрик, модель получает готовые значения.

import { invalidParams, internalError, DomainError } from '../../shared/errors';
import type { DomainResult } from '../../shared/types';
import type { AgentKeyContext } from '../../shared/mcpAuth';
import {
  GROUP_BY_OPTIONS,
  isGroupBy,
  validateMetricList,
  type GroupBy,
} from '../../../src/lib/server/reporting/catalog';
import { parsePeriodInput, type PeriodInput } from '../../../src/lib/server/reporting/periods';
import { parseAnalyticsFilters } from '../../../src/lib/server/reporting/validation';
import {
  loadBoardAnalytics,
  type AnalyticsCompare,
  type BoardAnalyticsResult,
} from '../../../src/lib/server/reporting/loadBoardAnalytics';

export interface QueryBoardAnalyticsParams {
  key: AgentKeyContext;
  agentName?: string;
  metrics: unknown;
  period?: unknown;
  compare?: unknown;
  filters?: unknown;
  group_by?: unknown;
  limit?: unknown;
}

export type QueryBoardAnalyticsResult = BoardAnalyticsResult;

export async function queryBoardAnalytics(
  params: QueryBoardAnalyticsParams,
): Promise<DomainResult<QueryBoardAnalyticsResult>> {
  const metricsResult = validateMetricList(params.metrics);
  if (!metricsResult.ok) throw invalidParams(metricsResult.error);

  const periodResult = parsePeriodInput(params.period);
  if (!periodResult.ok) throw invalidParams(periodResult.error);

  let compare: AnalyticsCompare | null = null;
  if (params.compare !== undefined && params.compare !== null) {
    if (params.compare !== 'previous_period' && params.compare !== 'previous_sprint') {
      throw invalidParams('compare must be previous_period or previous_sprint.');
    }
    compare = params.compare;
  }

  const filtersResult = parseAnalyticsFilters(params.filters);
  if (!filtersResult.ok) throw invalidParams(filtersResult.error);

  let groupBy: GroupBy | null = null;
  if (params.group_by !== undefined && params.group_by !== null) {
    if (!isGroupBy(params.group_by)) {
      throw invalidParams('group_by must be one of: ' + GROUP_BY_OPTIONS.join(', ') + '.');
    }
    groupBy = params.group_by;
  }

  let limit: number | undefined;
  if (params.limit !== undefined && params.limit !== null) {
    if (
      typeof params.limit !== 'number' ||
      !Number.isInteger(params.limit) ||
      params.limit < 1 ||
      params.limit > 50
    ) {
      throw invalidParams('limit must be an integer between 1 and 50.');
    }
    limit = params.limit;
  }

  try {
    const result = await loadBoardAnalytics({
      workspaceId: params.key.workspaceId,
      metrics: metricsResult.metrics,
      period: periodResult.period as PeriodInput | undefined,
      compare,
      filters: filtersResult.filters,
      group_by: groupBy,
      limit,
    });
    return { success: true, ...result };
  } catch (error) {
    if (error instanceof DomainError) {
      if (error.type === 'invalid_params') throw error;
      console.error('queryBoardAnalytics: domain error', error.type, error.message);
      throw internalError('Failed to compute board analytics.');
    }
    console.error('queryBoardAnalytics: unexpected error', error);
    throw internalError('Failed to compute board analytics.');
  }
}
