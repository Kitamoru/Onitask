import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

/**
 * AST-контракт сценария удаления доски (найдено по логам прода:
 * после успешного DELETE клиент просил my-data со старым workspace_id и
 * получал 404 workspace_not_found — список не обновлялся).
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

function findFunctionBody(source: ts.SourceFile, name: string): ts.Block | null {
  let body: ts.Block | null = null;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name && node.body) {
      body = node.body;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) &&
      ts.isBlock(node.initializer.body)
    ) {
      body = node.initializer.body;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return body;
}

function collectCalls(root: ts.Node, name: string, source: ts.SourceFile): ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === name) ||
        (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === name))
    ) {
      calls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return calls;
}

describe('AST: удаление доски обновляет состояние корректно', () => {
  it('BoardViewEdit после успешного DELETE убирает доску из стора и обновляет auth', () => {
    const source = parse('src/components/board/BoardViewEdit.tsx');
    const body = findFunctionBody(source, 'handleDeleteWorkspace');
    expect(body).not.toBeNull();
    const removeCall = collectCalls(body!, 'removeWorkspace', source);
    expect(removeCall.length).toBeGreaterThan(0);
    expect(removeCall.some((c) => c.arguments[0]?.getText(source) === 'workspaceId')).toBe(true);
    expect(collectCalls(body!, 'refreshAuth', source).length).toBeGreaterThan(0);
  });

  it('страница /boards после удаления делает полную загрузку без старого activeWorkspaceId', () => {
    const source = parse('src/app/boards/page.tsx');
    const calls = collectCalls(source, 'loadBoardsData', source);
    expect(calls.length).toBeGreaterThan(0);
    const fullReload = calls.find(
      (c) =>
        c.arguments[0]?.getText(source) === 'undefined' &&
        (c.arguments[1]?.getText(source) ?? '').includes('force: true'),
    );
    expect(fullReload).toBeTruthy();
    expect(calls.some((c) => c.arguments[0]?.getText(source).includes('activeWorkspaceId'))).toBe(
      false,
    );
  });
});
