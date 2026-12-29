import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';
import { resolveDocKbEnabled } from '@/lib/docKb';

describe('resolveDocKbEnabled', () => {
  it('возвращает false при enabled=false, даже если есть history_doc_id и лимиты', () => {
    expect(
      resolveDocKbEnabled({
        enabled: false,
        history_doc_id: '56773bdc-9dd3-4231-b25e-c579331cd3c6',
        max_files: 20,
        max_total_bytes: 5242880,
      })
    ).toBe(false);
  });

  it('возвращает true только при строгом enabled === true', () => {
    expect(resolveDocKbEnabled({ enabled: true })).toBe(true);
    expect(resolveDocKbEnabled({ enabled: 'true' })).toBe(false);
    expect(resolveDocKbEnabled({ enabled: 1 })).toBe(false);
    expect(resolveDocKbEnabled({ history_doc_id: 'x' })).toBe(false);
  });

  it('устойчив к null, undefined и не-объектам', () => {
    expect(resolveDocKbEnabled(null)).toBe(false);
    expect(resolveDocKbEnabled(undefined)).toBe(false);
    expect(resolveDocKbEnabled('enabled')).toBe(false);
    expect(resolveDocKbEnabled([true])).toBe(false);
  });
});

describe('AST: настройки доски берут documentsEnabled строго из резолвера', () => {
  it('page.tsx инициализирует documentsEnabled вызовом resolveDocKbEnabled, без OR по serverDocuments', () => {
    const file = resolve(process.cwd(), 'src/app/board/[slug]/page.tsx');
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

    let initializer: ts.Expression | null = null;
    const visit = (node: ts.Node) => {
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(source) === 'documentsEnabled' &&
        ts.isObjectLiteralExpression(node.parent)
      ) {
        initializer = node.initializer;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    expect(initializer, 'свойство documentsEnabled в page.tsx').not.toBeNull();
    expect(ts.isCallExpression(initializer!)).toBe(true);
    const call = initializer! as ts.CallExpression;
    expect(ts.isIdentifier(call.expression) && call.expression.text).toBe('resolveDocKbEnabled');
    expect(call.getText(source)).not.toContain('serverDocuments');
    expect(call.getText(source)).not.toContain('||');
  });
});
