// 188: контракт миграции комментариев/уведомлений.
// ВНИМАНИЕ: это текстовые проверки-детекторы (миграции в unit-тестах не
// исполняются). Поведение роута/карточки проверяется в commentMentions.test.ts
// и botNotifyComment.test.ts; здесь — защита от случайного удаления SQL-частей.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (rel: string) =>
  readFileSync(resolve(process.cwd(), rel), 'utf8').replace(/\r\n/g, '\n');

describe('188_task_comment_notifications.sql', () => {
  const sql = read('supabase/migrations/188_task_comment_notifications.sql');

  it('добавляет mentions с лимитом и кладёт их в payload get_task_feed', () => {
    expect(sql).toMatch(/ALTER TABLE public\.task_comments\s+ADD COLUMN IF NOT EXISTS mentions uuid\[\]/);
    expect(sql).toContain('task_comments_mentions_limit');
    expect(sql).toContain("'mentions', COALESCE(to_jsonb(c.mentions), '[]'::jsonb)");
  });

  it('триггер ставит task_comment-джобы только для human-комментариев', () => {
    expect(sql).toMatch(/WHEN \(NEW\.author_type = 'human' AND NEW\.deleted_at IS NULL\)/);
    expect(sql).toMatch(/AFTER INSERT ON public\.task_comments/);
    expect(sql).toContain("'alert_type', 'task_comment'");
    expect(sql).toContain('trg_task_comment_notify');
  });

  it('агрегация: один pending на task+worker, упоминание — сразу, обычный — +3 минуты', () => {
    expect(sql).toContain('uq_enrichment_queue_task_comment_pending');
    expect(sql).toContain("interval '3 minutes'");
    expect(sql).toContain('LEAST(scheduled_at, p_scheduled_at)');
    expect(sql).toContain('comment_count');
    expect(sql).toContain("w.type = 'human'");
    expect(sql).toContain('w.id IS DISTINCT FROM NEW.author_id');
  });
});

describe('bot-notify: ветка task_comment и учёт scheduled_at', () => {
  const index = read('supabase/functions/bot-notify/index.ts');

  it('реальный вызов обработчика и выборка только созревших job-ов', () => {
    expect(index).toMatch(/alertType === 'task_comment'\s*\)\s*\{\s*await processTaskCommentNotification\(job\);/);
    expect(index).toMatch(/async function processTaskCommentNotification\(/);
    expect(index).toContain(".lte('scheduled_at', new Date().toISOString())");
    expect(index).toMatch(/buildCommentNotifyCard\(\{/);
  });
});
