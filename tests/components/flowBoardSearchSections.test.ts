import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

/**
 * Структурный сторож FlowBoard: на время поиска всё, что ниже поисковой
 * строки, должно скрываться — как на «Столе».
 *
 * DOM/RTL в проекте нет, поэтому проверяем AST: заголовки секций «Статусы
 * задач», «Участники» и «Агенты» должны находиться внутри JSX-выражения с
 * условием `!searchActive`. Комментарии и строки исходника не участвуют —
 * ищутся именно JSX-атрибуты `title`.
 */
const source = readFileSync(
  resolve(process.cwd(), 'src/components/flowboard/FlowBoard.tsx'),
  'utf8',
);
const file = ts.createSourceFile(
  'FlowBoard.tsx',
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);

const TARGETS = new Set(['Статусы задач', 'Участники', 'Агенты']);

function isNotSearchActive(expr: ts.Expression): boolean {
  return (
    ts.isPrefixUnaryExpression(expr) &&
    expr.operator === ts.SyntaxKind.ExclamationToken &&
    ts.isIdentifier(expr.operand) &&
    expr.operand.text === 'searchActive'
  );
}

function isSearchInactiveGuard(expr: ts.Expression): boolean {
  if (isNotSearchActive(expr)) return true;
  if (
    ts.isBinaryExpression(expr) &&
    expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  ) {
    return isNotSearchActive(expr.left);
  }
  return false;
}

const guardedTitles = new Set<string>();
const unguardedTitles = new Set<string>();

function visit(node: ts.Node, insideGuard: boolean): void {
  const guarded =
    insideGuard ||
    (ts.isJsxExpression(node) &&
      Boolean(node.expression) &&
      isSearchInactiveGuard(node.expression as ts.Expression));

  if (
    ts.isJsxAttribute(node) &&
    node.name.getText(file) === 'title' &&
    node.initializer &&
    ts.isStringLiteral(node.initializer) &&
    TARGETS.has(node.initializer.text)
  ) {
    (guarded ? guardedTitles : unguardedTitles).add(node.initializer.text);
  }

  ts.forEachChild(node, (child) => visit(child, guarded));
}

visit(file, false);

describe('FlowBoard: поиск скрывает секции ниже строки поиска', () => {
  it('«Статусы задач», «Участники» и «Агенты» находятся под условием !searchActive', () => {
    expect([...guardedTitles].sort()).toEqual([
      'Агенты',
      'Статусы задач',
      'Участники',
    ]);
    expect([...unguardedTitles]).toEqual([]);
  });
});
