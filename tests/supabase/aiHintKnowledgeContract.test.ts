import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

/**
 * AST-контракт улучшения AI hint и базы знаний.
 *
 * Проверяем реальные узлы кода (вызовы/свойства), а не подстроки в тексте:
 * закомментированный вызов или упоминание в комментарии тест не пройдут.
 * DOM/RTL в проекте нет, поэтому UI-узел проверяется по AST JSX.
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

function hasRpcCall(source: ts.SourceFile, rpcName: string): ts.ObjectLiteralExpression | null {
  let found: ts.ObjectLiteralExpression | null = null;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'rpc' &&
      node.arguments.length >= 2 &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text === rpcName &&
      ts.isObjectLiteralExpression(node.arguments[1])
    ) {
      found = node.arguments[1];
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function objectHasProperty(obj: ts.ObjectLiteralExpression, name: string): boolean {
  return obj.properties.some(
    (prop) =>
      (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) &&
      prop.name.getText() === name,
  );
}

describe('AST: enrich-task использует гибридный поиск и hint_sources', () => {
  const source = parse('supabase/functions/enrich-task/index.ts');

  it('вызывает search_doc_chunks с p_query_embedding', () => {
    const args = hasRpcCall(source, 'search_doc_chunks');
    expect(args, 'вызов supabase.rpc("search_doc_chunks", {...})').not.toBeNull();
    expect(objectHasProperty(args!, 'p_query_embedding')).toBe(true);
    expect(objectHasProperty(args!, 'p_query')).toBe(true);
    expect(objectHasProperty(args!, 'p_workspace_id')).toBe(true);
    // match_doc_chunks больше не вызывается из enrich-task (заменён гибридом)
    expect(hasRpcCall(source, 'match_doc_chunks')).toBeNull();
  });

  it('generateEmbedding обёрнут в try/catch (лексический fallback)', () => {
    let wrapped = false;
    const visit = (node: ts.Node) => {
      if (ts.isTryStatement(node)) {
        const text = node.tryBlock.getText(source);
        if (text.includes('generateEmbedding(queryText, apiKey, QUERY_PREFIX)')) {
          wrapped = true;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(wrapped).toBe(true);
  });

  it('upsert task_enrichments сохраняет hint_sources', () => {
    let found = false;
    const visit = (node: ts.Node) => {
      if (
        ts.isObjectLiteralExpression(node) &&
        objectHasProperty(node, 'ai_hint') &&
        objectHasProperty(node, 'hint_sources')
      ) {
        found = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(found).toBe(true);
  });
});

describe('AST: доставка AI hint в UI', () => {
  it('my-data выбирает ai_hint и hint_sources из task_enrichments', () => {
    const source = parse('src/app/api/workspaces/my-data/route.ts');
    let found = false;
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'select' &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[0].text.includes('ai_hint') &&
        node.arguments[0].text.includes('hint_sources')
      ) {
        found = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(found).toBe(true);
  });

  it('TaskViewEdit рендерит секцию AiHintSection', () => {
    const source = parse('src/components/flowboard/TaskViewEdit.tsx');
    let found = false;
    const visit = (node: ts.Node) => {
      if (
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        node.tagName.getText(source) === 'AiHintSection'
      ) {
        found = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(found).toBe(true);
  });

  it('doc-process вызывает lintDocument и сохраняет находки', () => {
    const source = parse('supabase/functions/doc-process/index.ts');
    let callsLint = false;
    let callsPersist = false;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === 'lintDocument') callsLint = true;
        if (node.expression.text === 'persistDocumentKnowledge') callsPersist = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(callsLint).toBe(true);
    expect(callsPersist).toBe(true);
  });
});
