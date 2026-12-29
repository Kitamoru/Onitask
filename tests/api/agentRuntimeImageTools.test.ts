// generate_image: адаптер MiniMax, валидация, загрузка артефакта, таймауты и регистрация.
import { describe, it, expect, vi } from 'vitest';
import {
  createMiniMaxImageProvider,
  resolveImageProviderFromEnv,
} from '../../supabase/functions/agent-runtime/imageGeneration';
import {
  createGenerateImageTool,
  validateGenerateImageArgs,
} from '../../supabase/functions/agent-runtime/imageTools';
import { buildRuntimeToolSet } from '../../supabase/functions/agent-runtime/runtimeToolSet';

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_BYTES = new Uint8Array(Buffer.from(PNG_BASE64, 'base64'));

function makeCtx(extra: Record<string, unknown> = {}) {
  const uploads: string[] = [];
  const inserts: Record<string, unknown>[] = [];
  const client = {
    storage: {
      from: () => ({
        upload: async (path: string) => {
          uploads.push(path);
          return { error: null };
        },
        remove: async () => ({ error: null }),
      }),
    },
    from: () => ({
      select: () => {
        const chain: Record<string, unknown> = {};
        chain.eq = () => chain;
        chain.maybeSingle = async () => ({ data: null, error: null });
        return chain;
      },
      insert: (row: Record<string, unknown>) => {
        inserts.push(row);
        return {
          select: () => ({
            single: async () => ({ data: { id: 'att-img-1' }, error: null }),
          }),
        };
      },
    }),
  };
  return {
    ctx: {
      supabase: client,
      workspaceId: 'ws-1',
      taskId: 'task-1',
      executionId: 'exec-1',
      runId: 'run-1',
      agentName: 'agent-1',
      baseUrl: 'https://example.test',
      apiKey: 'connector-key-must-not-be-used',
      uploadedBy: 'worker-1',
      ...extra,
    },
    uploads,
    inserts,
  };
}

describe('generate_image: валидация', () => {
  it('принимает prompt, aspect_ratio и filename; отклоняет лишнее и превышения', () => {
    const ok = validateGenerateImageArgs({ prompt: '  Кот в космосе  ', aspect_ratio: '4:3', filename: 'cat.png' });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value).toEqual({ prompt: 'Кот в космосе', aspectRatio: '4:3', filename: 'cat.png' });
    }
    expect(validateGenerateImageArgs({ prompt: 'x' }).ok).toBe(true);
    if (validateGenerateImageArgs({ prompt: 'x' }).ok) {
      const value = validateGenerateImageArgs({ prompt: 'x' });
      expect(value.ok && value.value.aspectRatio).toBe('16:9');
    }
    expect(validateGenerateImageArgs({}).ok).toBe(false);
    expect(validateGenerateImageArgs({ prompt: '' }).ok).toBe(false);
    expect(validateGenerateImageArgs({ prompt: 'x'.repeat(1501) }).ok).toBe(false);
    expect(validateGenerateImageArgs({ prompt: 'x', aspect_ratio: '21:9' }).ok).toBe(false);
    expect(validateGenerateImageArgs({ prompt: 'x', filename: '../a.png' }).ok).toBe(false);
    expect(validateGenerateImageArgs({ prompt: 'x', filename: 'a.webp' }).ok).toBe(false);
    expect(validateGenerateImageArgs({ prompt: 'x', extra: true }).ok).toBe(false);
  });
});

describe('generate_image: провайдер MiniMax', () => {
  it('отправляет платформенный запрос и декодирует base64 PNG', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      return new Response(
        JSON.stringify({
          data: { image_base64: [PNG_BASE64] },
          base_resp: { status_code: 0, status_msg: 'success' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const provider = createMiniMaxImageProvider({
      apiKey: 'platform-key',
      fetchImpl: fetchImpl as never,
    });
    const res = await provider.generate({ prompt: 'Мандарин', aspectRatio: '4:3', timeoutMs: 5000 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.image.mimeType).toBe('image/png');
    expect(res.image.width).toBe(1);
    expect(res.image.height).toBe(1);
    expect(res.image.provider).toBe('minimax-image-01');
    expect(Buffer.compare(Buffer.from(res.image.bytes), Buffer.from(PNG_BYTES))).toBe(0);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchImpl.mock.calls[0] as unknown) as [string, RequestInit];
    expect(url).toBe('https://api.minimax.io/v1/image_generation');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer platform-key');
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({
      model: 'image-01',
      prompt: 'Мандарин',
      aspect_ratio: '4:3',
      response_format: 'base64',
      n: 1,
      prompt_optimizer: true,
    });
  });

  it('превращает 401/429, ошибку base_resp, битые данные и сеть в image_generation_failed', async () => {
    for (const status of [401, 429]) {
      const provider = createMiniMaxImageProvider({
        apiKey: 'k',
        fetchImpl: (async () => new Response('nope', { status })) as never,
      });
      const res = await provider.generate({ prompt: 'p', aspectRatio: '16:9', timeoutMs: 1000 });
      expect(res).toMatchObject({ ok: false, error: 'image_generation_failed', status });
      expect(String(res.ok === false ? res.message : '')).toContain('HTTP ' + status);
    }

    const baseResp = createMiniMaxImageProvider({
      apiKey: 'k',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ base_resp: { status_code: 1001, status_msg: 'bad prompt' } }), {
          status: 200,
        })) as never,
    });
    const baseRes = await baseResp.generate({ prompt: 'p', aspectRatio: '16:9', timeoutMs: 1000 });
    expect(baseRes).toMatchObject({ ok: false, error: 'image_generation_failed' });
    expect(String(baseRes.ok === false ? baseRes.message : '')).toContain('bad prompt');

    const invalidB64 = createMiniMaxImageProvider({
      apiKey: 'k',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: { image_base64: ['@@@not-base64@@@'] } }), {
          status: 200,
        })) as never,
    });
    expect(
      await invalidB64.generate({ prompt: 'p', aspectRatio: '16:9', timeoutMs: 1000 }),
    ).toMatchObject({ ok: false, error: 'image_generation_failed' });

    const notImage = createMiniMaxImageProvider({
      apiKey: 'k',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: { image_base64: [Buffer.from('hello').toString('base64')] } }), {
          status: 200,
        })) as never,
    });
    expect(
      await notImage.generate({ prompt: 'p', aspectRatio: '16:9', timeoutMs: 1000 }),
    ).toMatchObject({ ok: false, error: 'image_generation_failed' });

    const network = createMiniMaxImageProvider({
      apiKey: 'k',
      fetchImpl: (async () => {
        throw new TypeError('network down');
      }) as never,
    });
    expect(
      await network.generate({ prompt: 'p', aspectRatio: '16:9', timeoutMs: 1000 }),
    ).toMatchObject({ ok: false, error: 'image_generation_failed' });
  });

  it('возвращает image_timeout при abort по таймауту', async () => {
    const fetchImpl = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const provider = createMiniMaxImageProvider({ apiKey: 'k', fetchImpl: fetchImpl as never });
    const started = Date.now();
    const res = await provider.generate({ prompt: 'p', aspectRatio: '16:9', timeoutMs: 20 });
    expect(res).toMatchObject({ ok: false, error: 'image_timeout' });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('generate_image: инструмент', () => {
  it('сохраняет изображение через uploadGeneratedArtifact и возвращает attachment_id', async () => {
    const { ctx, uploads, inserts } = makeCtx();
    const generate = vi.fn(async () => ({
      ok: true as const,
      image: {
        bytes: PNG_BYTES,
        mimeType: 'image/png' as const,
        width: 1,
        height: 1,
        provider: 'test-provider',
      },
    }));
    const tool = createGenerateImageTool({ provider: { name: 'test-provider', generate } });
    const res = await tool.execute!(ctx as never, {
      prompt: 'Мандарин на столе',
      aspect_ratio: '1:1',
      filename: 'cover.jpg',
    });
    expect(res).toMatchObject({
      ok: true,
      attachment_id: 'att-img-1',
      filename: 'cover.png',
      mime_type: 'image/png',
      width: 1,
      height: 1,
      provider: 'test-provider',
    });
    expect(generate).toHaveBeenCalledWith({ prompt: 'Мандарин на столе', aspectRatio: '1:1', timeoutMs: 45000 });
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatch(/^ws-1\/task-1\/[0-9a-f]+\.png$/);
    expect(inserts[0]).toMatchObject({
      filename: 'cover.png',
      mime_type: 'image/png',
      source: 'hosted_runtime',
      author_type: 'agent',
    });
    expect(JSON.stringify(res)).not.toContain('storage_path');
  });

  it('не стартует при остатке <2 с и ограничивает timeoutMs дедлайном', async () => {
    const generate = vi.fn(async () => ({
      ok: true as const,
      image: { bytes: PNG_BYTES, mimeType: 'image/png' as const, provider: 'p' },
    }));
    const tool = createGenerateImageTool({ provider: { name: 'p', generate }, now: () => 1000 });

    const tooLate = makeCtx({ deadlineAt: 2500 });
    const blocked = await tool.execute!(tooLate.ctx as never, { prompt: 'p' });
    expect(blocked).toMatchObject({ ok: false, error: 'image_timeout' });
    expect(generate).not.toHaveBeenCalled();

    const enough = makeCtx({ deadlineAt: 7000 });
    const okRes = await tool.execute!(enough.ctx as never, { prompt: 'p', aspect_ratio: '16:9' });
    expect(okRes.ok).toBe(true);
    expect(generate).toHaveBeenCalledWith({ prompt: 'p', aspectRatio: '16:9', timeoutMs: 4000 });
  });

  it('пробрасывает ошибку провайдера и не загружает файл', async () => {
    const { ctx, uploads } = makeCtx();
    const failedTool = createGenerateImageTool({
      provider: {
        name: 'p',
        generate: async () => ({
          ok: false as const,
          error: 'image_generation_failed' as const,
          message: 'Провайдер изображений вернул HTTP 429.',
          status: 429,
        }),
      },
    });
    const res = await failedTool.execute!(ctx as never, { prompt: 'p' });
    expect(res).toMatchObject({
      ok: false,
      error: 'image_generation_failed',
      status: 429,
    });
    expect(uploads).toHaveLength(0);

    const throwingTool = createGenerateImageTool({
      provider: {
        name: 'p',
        generate: async () => {
          throw new Error('boom');
        },
      },
    });
    expect(await throwingTool.execute!(ctx as never, { prompt: 'p' })).toMatchObject({
      ok: false,
      error: 'image_generation_failed',
    });
  });
});

describe('generate_image: окружение и регистрация', () => {
  it('без IMAGE_GENERATION_API_KEY инструмент не добавляется в набор', () => {
    const renderer = async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const without = buildRuntimeToolSet({
      env: {},
      renderDocx: renderer,
      renderXlsx: renderer,
      renderPdf: renderer,
      renderPptx: renderer,
    });
    const namesWithout = without.map((tool) => tool.name);
    expect(namesWithout).toContain('create_pptx');
    expect(namesWithout).toContain('convert_pdf_to_docx');
    expect(namesWithout).not.toContain('generate_image');

    const withKey = buildRuntimeToolSet({
      env: { IMAGE_GENERATION_API_KEY: 'platform-key' },
      renderDocx: renderer,
      renderXlsx: renderer,
      renderPdf: renderer,
      renderPptx: renderer,
    });
    const namesWith = withKey.map((tool) => tool.name);
    expect(namesWith).toContain('generate_image');
    expect(namesWith).toContain('convert_pdf_to_docx');

    expect(resolveImageProviderFromEnv({})).toBeNull();
    expect(resolveImageProviderFromEnv({ IMAGE_GENERATION_API_KEY: 'k', IMAGE_PROVIDER: 'unknown' })).toBeNull();
    const provider = resolveImageProviderFromEnv({ IMAGE_GENERATION_API_KEY: 'k' });
    expect(provider?.name).toBe('minimax-image-01');
  });
});
