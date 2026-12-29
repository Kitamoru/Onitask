// Промпт: манифест task_attachments и правила медиа-инструментов.
import { describe, it, expect } from 'vitest';
import {
  buildLegacyMessages,
  buildToolLoopMessages,
} from '../../supabase/functions/agent-runtime/provider';

const manifest = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    filename: 'otchet.pdf',
    mime_type: 'application/pdf',
    size_bytes: 1234,
    created_at: '2026-12-29T10:00:00Z',
    author_type: 'human',
    source: 'twa',
  },
];

const makeRequest = (over: Record<string, unknown> = {}) => ({
  baseUrl: 'https://example.test',
  apiKey: 'secret',
  model: null,
  skills: [],
  autonomy: 'tasks',
  workspaceName: 'Доска',
  task: {
    full_id: 'ONIT-200',
    title: 'Конвертируй PDF',
    description: 'Прикреплён PDF',
    column: 'in_progress',
    priority: 'medium',
    deadline: null,
    is_blocked: false,
    metadata: {},
  },
  comments: [],
  subgraph: [],
  attachments: manifest,
  ...over,
});

describe('agent-runtime prompt: вложения и медиа-правила', () => {
  it('legacy и tools-промпты содержат task_attachments без storage_path', () => {
    const legacy = buildLegacyMessages(makeRequest());
    const legacyUser = legacy[1].content;
    expect(legacyUser).toContain('=== ВЛОЖЕНИЯ ЗАДАЧИ ===');
    expect(legacyUser).toMatch(/<task_attachments id="[0-9a-f-]{36}">/);
    expect(legacyUser).toContain('id=11111111-1111-4111-8111-111111111111');
    expect(legacyUser).toContain('filename="otchet.pdf"');
    expect(legacyUser).toContain('mime_type=application/pdf');
    expect(legacyUser).toContain('size_bytes=1234');
    expect(legacyUser).not.toContain('storage_path');
    expect(legacyUser).not.toContain('signedUrl');

    const tools = buildToolLoopMessages(makeRequest(), [
      { name: 'submit_result', description: 'сдать результат' },
    ]);
    const toolsUser = tools[1].content;
    expect(toolsUser).toContain('=== ВЛОЖЕНИЯ ЗАДАЧИ ===');
    expect(toolsUser).toMatch(/<task_attachments id="[0-9a-f-]{36}">/);
    expect(toolsUser).toContain('filename="otchet.pdf"');
    expect(toolsUser).not.toContain('storage_path');
  });

  it('без вложений блок task_attachments не выводится', () => {
    const legacy = buildLegacyMessages(makeRequest({ attachments: [] }));
    expect(legacy[1].content).not.toContain('task_attachments');
    const tools = buildToolLoopMessages(makeRequest({ attachments: undefined }), []);
    expect(tools[1].content).not.toContain('task_attachments');
  });

  it('правила дизайнера, generate_image и convert_pdf_to_docx появляются только при наличии инструментов', () => {
    const withTools = buildToolLoopMessages(makeRequest(), [
      { name: 'create_pptx', description: 'pptx' },
      { name: 'generate_image', description: 'image' },
      { name: 'convert_pdf_to_docx', description: 'pdf' },
    ]);
    const systemWith = withTools[0].content;
    expect(systemWith).toContain('Дизайн create_pptx');
    expect(systemWith).toContain('title и subtitle автоматически создают титульный слайд');
    expect(systemWith).toContain('НЕ добавляй в slides ещё один титульный');
    expect(systemWith).toContain('1 + slides.length');
    expect(systemWith).toContain('generate_image используй экономно');
    expect(systemWith).toContain('convert_pdf_to_docx');
    expect(systemWith).toContain('mode="text"');
    expect(systemWith).toContain('task_attachments');

    const without = buildToolLoopMessages(makeRequest(), [
      { name: 'submit_result', description: 'сдать результат' },
    ]);
    const systemWithout = without[0].content;
    expect(systemWithout).not.toContain('Дизайн create_pptx');
    expect(systemWithout).not.toContain('generate_image используй экономно');
    expect(systemWithout).not.toContain('convert_pdf_to_docx');
  });

  it('legacy-контракт не обещает инструменты конвертации', () => {
    const legacy = buildLegacyMessages(makeRequest());
    expect(legacy[1].content).not.toContain('convert_pdf_to_docx');
    expect(legacy[1].content).not.toContain('generate_image используй экономно');
  });
});
