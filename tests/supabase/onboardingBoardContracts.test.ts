import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as ts from 'typescript';

/**
 * AST-контракт онбординга доски: облегчённая страница /board/create,
 * голосовой ввод, вызовы AI-анализа/проверки префикса, ссылка на ручную
 * форму и одноразовая подсветка кнопки «Создать задачу».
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

function hasCall(source: ts.SourceFile, name: string, argLiteral?: string): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ((ts.isIdentifier(node.expression) && node.expression.text === name) ||
        (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === name))
    ) {
      if (!argLiteral) {
        found = true;
      } else if (
        node.arguments.length > 0 &&
        node.arguments[0].getText(source).includes(argLiteral)
      ) {
        found = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function hasJsxAttribute(source: ts.SourceFile, elementName: string, attrName: string): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (
      (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
      node.tagName.getText(source) === elementName
    ) {
      if (node.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText(source) === attrName)) {
        found = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function hasJsxText(source: ts.SourceFile, needle: string): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if ((ts.isJsxText(node) || ts.isStringLiteral(node)) && node.text.includes(needle)) {
      found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('AST: онбординг новой доски', () => {
  it('/board/create рендерит BoardOnboardingFlow', () => {
    const source = parse('src/app/board/create/page.tsx');
    let found = false;
    const visit = (node: ts.Node) => {
      if (
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        node.tagName.getText(source) === 'BoardOnboardingFlow'
      ) {
        found = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(found).toBe(true);
  });

  it('форма содержит голосовой ввод, AI-анализ, проверку префикса и ручную форму', () => {
    const source = parse('src/components/onboarding/BoardOnboardingFlow.tsx');
    expect(hasCall(source, 'useVoiceRecorder')).toBe(true);
    expect(hasCall(source, 'fetch', '/api/ai/board-setup')).toBe(true);
    expect(hasCall(source, 'fetch', '/api/workspaces/slug-availability')).toBe(true);
    expect(hasJsxText(source, 'Пропустить и создать по умолчанию')).toBe(true);
    expect(hasJsxText(source, 'Расскажите о проекте, задачах и правилах работы')).toBe(true);
    expect(hasJsxText(source, 'Текстом или голосом до 60 сек.')).toBe(true);
    expect(hasJsxText(source, 'Настроить вручную')).toBe(false);
    expect(hasJsxText(source, 'Записать голосом')).toBe(false);
    expect(hasJsxAttribute(source, 'Link', 'href')).toBe(false);
  });

  it('AiTaskCreator передаёт highlightCreate в BottomMenu и скрывает меню по общему правилу', () => {
    const source = parse('src/components/shared/AiTaskCreator.tsx');
    expect(hasJsxAttribute(source, 'BottomMenu', 'highlightCreate')).toBe(true);
    expect(hasCall(source, 'shouldShowBottomMenu')).toBe(true);
  });

  it('BottomMenu рисует пульс и подпись про первую задачу', () => {
    const source = parse('src/components/shared/BottomMenu.tsx');
    expect(hasJsxText(source, 'Создайте первую задачу — голосом или текстом')).toBe(true);
    expect(hasJsxText(source, 'onboarding-create-highlight')).toBe(true);
  });

  it('ручная полная форма осталась на /board/create/manual', () => {
    const source = parse('src/app/board/create/manual/page.tsx');
    let found = false;
    const visit = (node: ts.Node) => {
      if (
        (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
        node.tagName.getText(source) === 'CreateDeskForm'
      ) {
        found = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(found).toBe(true);
  });
});
