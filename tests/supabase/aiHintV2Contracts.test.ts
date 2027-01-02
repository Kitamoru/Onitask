import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

/**
 * AST-контракты ai_hint v2 (ТР 2027-01-02, §3.8/§3.9).
 * Проверяем реальные узлы: вызовы, импорты и свойства объектных литералов,
 * а не подстроки в комментариях.
 */
const ROOT = process.cwd();

function parse(rel: string): ts.SourceFile {
  return ts.createSourceFile(
    rel,
    readFileSync(resolve(ROOT, rel), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
}

function callNames(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      names.add(node.expression.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

function objectPropNames(obj: ts.ObjectLiteralExpression): string[] {
  const out: string[] = [];
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
      out.push(p.name.getText());
    }
  }
  return out;
}

function findObjects(source: ts.SourceFile, required: string[]): ts.ObjectLiteralExpression[] {
  const found: ts.ObjectLiteralExpression[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const names = objectPropNames(node);
      if (required.every((r) => names.includes(r))) found.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function propertyValue(source: ts.SourceFile, obj: ts.ObjectLiteralExpression, name: string): string | null {
  for (const p of obj.properties) {
    if (
      (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
      p.name.getText(source) === name
    ) {
      return p.getText(source);
    }
  }
  return null;
}

describe('AST: enrich-task v2 использует hintOrchestrator/новые модули', () => {
  const rel = 'supabase/functions/enrich-task/index.ts';
  const source = parse(rel);
  const calls = callNames(source);

  it('импортирует и вызывает buildEnrichmentMessages, evaluateHintOptions, gateAnomaly, buildRelatedCards', () => {
    for (const fn of [
      'createDataWrapper',
      'buildEnrichmentMessages',
      'evaluateHintOptions',
      'gateAnomaly',
      'buildRelatedCards',
      'buildCommentCards',
      'buildHistoryCard',
      'buildSubtasksCard',
      'buildDocCards',
      'loadHintContext',
    ]) {
      expect(calls.has(fn), `index.ts должен вызывать ${fn}`).toBe(true);
    }
  });

  it('upsert task_enrichments пишет все поля v2 и сбрасывает retry-поля', () => {
    const payloads = findObjects(source, ['ai_hint', 'hint_sources']);
    expect(payloads.length).toBeGreaterThan(0);
    const payload = payloads[payloads.length - 1];
    const names = objectPropNames(payload);
    for (const field of [
      'prompt_version',
      'task_version',
      'hint_null_reason',
      'hint_evidence_card',
      'hint_truncated',
      'option_fallback',
      'hint_options_count',
      'evidence_hash',
      'attempts',
      'failed_at',
      'enrichment_notes',
    ]) {
      expect(names, `payload upsert должен содержать ${field}`).toContain(field);
    }
    expect(propertyValue(source, payload, 'attempts')).toContain('attempts: 0');
    expect(propertyValue(source, payload, 'failed_at')).toContain('null');
    expect(propertyValue(source, payload, 'enrichment_notes')).toContain('null');
  });

  it('убраны deadline_urgency/structural/operational-хвост из enrich-task', () => {
    const text = readFileSync(resolve(ROOT, rel), 'utf8');
    expect(text).not.toContain('deadline_urgency');
    expect(text).not.toContain('operational-context');
    expect(text).not.toContain('structural-context');
  });

  it('batch-claim через claim_next_card_jobs/release_card_jobs и бюджет пачки', () => {
    const text = readFileSync(resolve(ROOT, rel), 'utf8');
    expect(text).toContain(".rpc('claim_next_card_jobs'");
    expect(text).toContain(".rpc('release_card_jobs'");
    expect(text).toMatch(/p_limit: BATCH_CLAIM_LIMIT/);
    expect(text).toMatch(/p_lease_seconds: BATCH_LEASE_SECONDS/);
    expect(text).toMatch(/JOB_START_CUTOFF_MS/);
    expect(text).toContain('currentHash !== contentHash');
    // старого одиночного claim через select('*') больше нет
    expect(text).not.toMatch(/\.from\('enrichment_queue'\)\s*\.select\('\*'\)/);
  });

  it('light: task embedding и RAG-контекст выполняются только под guard mode === standard', () => {
    const rel = 'supabase/functions/enrich-task/index.ts';
    const source = parse(rel);
    const isModeStandardIf = (node: ts.Node): node is ts.IfStatement =>
      ts.isIfStatement(node) &&
      node.expression.getText(source).replace(/\s+/g, ' ').trim() === "mode === 'standard'";
    const insideStandardGuard = (node: ts.Node) => {
      let cur: ts.Node | undefined = node.parent;
      while (cur) {
        if (isModeStandardIf(cur)) return true;
        cur = cur.parent;
      }
      return false;
    };
    const passageCalls: ts.CallExpression[] = [];
    const applyCalls: ts.CallExpression[] = [];
    const loadCtxCalls: ts.CallExpression[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (ts.isIdentifier(callee) && callee.text === 'generateEmbedding') {
          const args = node.arguments;
          if (args.length === 3 && args[2].getText(source) === 'PASSAGE_PREFIX') {
            passageCalls.push(node);
          }
        }
        if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === 'rpc' &&
          node.arguments[0]?.getText(source)?.includes('apply_task_embedding')
        ) {
          applyCalls.push(node);
        }
        if (ts.isIdentifier(callee) && callee.text === 'loadHintContext') {
          loadCtxCalls.push(node);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(passageCalls).toHaveLength(1);
    expect(applyCalls).toHaveLength(1);
    expect(loadCtxCalls.length).toBeGreaterThanOrEqual(1);
    expect(insideStandardGuard(passageCalls[0])).toBe(true);
    expect(insideStandardGuard(applyCalls[0])).toBe(true);
    for (const call of loadCtxCalls) expect(insideStandardGuard(call)).toBe(true);
  });
});

describe('AST: доставка ai_hint v2 агентам, MCP и UI', () => {
  it('agent-runtime читает task_enrichments.ai_hint и передаёт task.ai_hint', () => {
    const rel = 'supabase/functions/agent-runtime/index.ts';
    const source = parse(rel);
    const text = readFileSync(resolve(ROOT, rel), 'utf8');
    expect(text).toContain(".from('task_enrichments')");
    expect(text).toMatch(/select\('ai_hint/);
    expect(text).toContain('ai_hint: taskAiHint');
    const calls = callNames(source);
    expect(calls.has('runAgentWithTools') || calls.has('runAgent')).toBe(true);
  });

  it('provider использует task.ai_hint ?? metadata.ai_hint в обоих сборщиках', () => {
    const text = readFileSync(resolve(ROOT, 'supabase/functions/agent-runtime/provider.ts'), 'utf8');
    const matches = text.match(/request\.task\.ai_hint \?\? request\.task\.metadata\?\.ai_hint/g) ?? [];
    expect(matches.length).toBe(2);
    const renders = text.match(/wrapUntrusted\('task_ai_hint', aiHint\)/g) ?? [];
    expect(renders.length).toBe(2);
  });

  it('get_task_context возвращает ai_hint/hint_sources/enriched_at', () => {
    const rel = 'lib/domain/agent/getTaskContext.ts';
    const source = parse(rel);
    const text = readFileSync(resolve(ROOT, rel), 'utf8');
    expect(text).toContain(".from('task_enrichments')");
    expect(text).toMatch(/select\('ai_hint, hint_sources, enriched_at'\)/);
    const returns = findObjects(source, ['ai_hint', 'hint_sources', 'enriched_at']);
    expect(returns.length).toBeGreaterThanOrEqual(1); // task-объект в ответе
  });

  it('UI TaskHintSource — union с related_task/comment/legacy doc, чипы ветвятся по kind', () => {
    const fb = readFileSync(resolve(ROOT, 'src/types/flowboard.ts'), 'utf8');
    expect(fb).toContain("kind: 'related_task'");
    expect(fb).toContain("kind: 'comment'");
    expect(fb).toMatch(/kind\?:\s*'doc_chunk'/);
    const tve = readFileSync(resolve(ROOT, 'src/components/flowboard/TaskViewEdit.tsx'), 'utf8');
    expect(tve).toContain("source.kind === 'related_task'");
    expect(tve).toContain("source.kind === 'comment'");
    expect(tve).toContain("'Комментарий'");
  });

  it('realtime не обнуляет ai_hint при UPDATE tasks', () => {
    const text = readFileSync(resolve(ROOT, 'src/lib/realtime/tasks.ts'), 'utf8');
    expect(text).not.toContain('ai_hint: null');
  });
});

describe('AST: lifecycle-фиксы API (ai_hint v2)', () => {
  it('create-task не вставляет enrichment_queue вручную и пишет hint_null_reason=skip', () => {
    const rel = 'src/app/api/ai/create-task/route.ts';
    const source = parse(rel);
    const text = readFileSync(resolve(ROOT, rel), 'utf8');
    expect(text).not.toContain("from('enrichment_queue')");
    const objects = findObjects(source, ['model_used']);
    expect(objects.some((o) => propertyValue(source, o, 'hint_null_reason')?.includes("'skip'"))).toBe(true);
  });

  it('PATCH /api/tasks/[id]: column→is_inbox=false и очистка hint при strategy→light/skip', () => {
    const rel = 'src/app/api/tasks/[id]/route.ts';
    const source = parse(rel);
    const text = readFileSync(resolve(ROOT, rel), 'utf8');
    expect(text).toMatch(/update\.is_inbox = false/);
    const objects = findObjects(source, ['ai_hint', 'hint_sources']);
    expect(objects.length).toBeGreaterThan(0);
    expect(objects.some((o) => {
      const names = objectPropNames(o);
      return names.includes('hint_null_reason') && names.includes('hint_evidence_card');
    })).toBe(true);
    expect(text).toMatch(/update\.enrichment_strategy === 'light'/);
  });

  it('import создаёт задачи с enrichment_strategy=skip', () => {
    const rel = 'src/app/api/tasks/import/route.ts';
    const source = parse(rel);
    const objects = findObjects(source, ['enrichment_strategy']);
    expect(objects.some((o) => propertyValue(source, o, 'enrichment_strategy')?.includes("'skip'"))).toBe(true);
  });
});
