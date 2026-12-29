// @ts-nocheck — Supabase Edge Function uses Deno runtime, not Node.js
// supabase/functions/agent-runtime/imageGeneration.ts
//
// ONIT · платформенный адаптер генерации изображений для hosted-runtime.
// Ключ коннектора LLM здесь не используется: только секрет платформы
// IMAGE_GENERATION_API_KEY. По умолчанию — MiniMax image-01 (base64).

export const IMAGE_ASPECT_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16'] as const;
export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];

export const IMAGE_GENERATION_TIMEOUT_MS = 45_000;
export const MAX_GENERATED_IMAGE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_IMAGE_GENERATION_ENDPOINT = 'https://api.minimax.io/v1/image_generation';

export interface ImageGenerationRequest {
  prompt: string;
  aspectRatio: ImageAspectRatio;
  timeoutMs: number;
}

export interface GeneratedImage {
  bytes: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg';
  width?: number;
  height?: number;
  provider: string;
}

export type ImageGenerationResult =
  | { ok: true; image: GeneratedImage }
  | { ok: false; error: 'image_timeout' | 'image_generation_failed'; message: string; status?: number };

export interface ImageGenerationProvider {
  name: string;
  generate(request: ImageGenerationRequest): Promise<ImageGenerationResult>;
}

function isAbortError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function detectImageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | null {
  if (!bytes || bytes.length < 3) return null;
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return null;
}

export function decodeBase64ToBytes(value: string): Uint8Array {
  const clean = value.replace(/\s+/g, '');
  if (!clean || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new Error('invalid base64');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function readImageDimensions(
  mimeType: 'image/png' | 'image/jpeg',
  bytes: Uint8Array,
): { width?: number; height?: number } {
  try {
    if (mimeType === 'image/png') {
      if (bytes.length < 24) return {};
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { width: view.getUint32(16), height: view.getUint32(20) };
    }
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (length < 2) return {};
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
        const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
        return { width, height };
      }
      offset += 2 + length;
    }
  } catch {
    return {};
  }
  return {};
}

export function createMiniMaxImageProvider(options: {
  apiKey: string;
  fetchImpl?: typeof fetch;
  endpoint?: string;
  model?: string;
}): ImageGenerationProvider {
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = options.endpoint ?? DEFAULT_IMAGE_GENERATION_ENDPOINT;
  const model = options.model ?? 'image-01';
  const providerName = `minimax-${model}`;

  return {
    name: providerName,
    async generate(request: ImageGenerationRequest): Promise<ImageGenerationResult> {
      if (!(request.timeoutMs > 0)) {
        return {
          ok: false,
          error: 'image_timeout',
          message: 'Недостаточно времени прогона на генерацию изображения.',
        };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), request.timeoutMs);
      try {
        let response: Response;
        try {
          response = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${options.apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model,
              prompt: request.prompt,
              aspect_ratio: request.aspectRatio,
              response_format: 'base64',
              n: 1,
              prompt_optimizer: true,
            }),
            signal: controller.signal,
          });
        } catch (err) {
          if (isAbortError(err)) {
            return { ok: false, error: 'image_timeout', message: 'Генерация изображения не уложилась в отведённое время.' };
          }
          return {
            ok: false,
            error: 'image_generation_failed',
            message: `Ошибка сети при генерации изображения: ${errorMessage(err)}`,
          };
        }

        if (!response.ok) {
          try {
            await response.body?.cancel();
          } catch {}
          return {
            ok: false,
            error: 'image_generation_failed',
            message: `Провайдер изображений вернул HTTP ${response.status}.`,
            status: response.status,
          };
        }

        let payload: Record<string, unknown>;
        try {
          payload = (await response.json()) as Record<string, unknown>;
        } catch (err) {
          if (isAbortError(err)) {
            return { ok: false, error: 'image_timeout', message: 'Генерация изображения не уложилась в отведённое время.' };
          }
          return {
            ok: false,
            error: 'image_generation_failed',
            message: 'Провайдер изображений вернул некорректный JSON.',
          };
        }

        const baseResp = (payload?.base_resp ?? null) as Record<string, unknown> | null;
        if (baseResp && typeof baseResp.status_code === 'number' && baseResp.status_code !== 0) {
          const detail =
            typeof baseResp.status_msg === 'string' && baseResp.status_msg.trim()
              ? baseResp.status_msg.trim().slice(0, 200)
              : `код ${baseResp.status_code}`;
          return {
            ok: false,
            error: 'image_generation_failed',
            message: `Провайдер изображений отклонил запрос: ${detail}.`,
          };
        }

        const data = (payload?.data ?? null) as { image_base64?: unknown } | null;
        const rawBase64 = Array.isArray(data?.image_base64) ? data.image_base64[0] : null;
        if (typeof rawBase64 !== 'string' || !rawBase64.trim()) {
          return {
            ok: false,
            error: 'image_generation_failed',
            message: 'Ответ провайдера не содержит изображения.',
          };
        }

        let bytes: Uint8Array;
        try {
          bytes = decodeBase64ToBytes(rawBase64);
        } catch {
          return {
            ok: false,
            error: 'image_generation_failed',
            message: 'Провайдер вернул некорректные данные изображения.',
          };
        }
        if (bytes.length === 0) {
          return { ok: false, error: 'image_generation_failed', message: 'Провайдер вернул пустое изображение.' };
        }
        if (bytes.length > MAX_GENERATED_IMAGE_BYTES) {
          return {
            ok: false,
            error: 'image_generation_failed',
            message: `Изображение больше 2 МБ (${bytes.length} байт).`,
          };
        }
        const mimeType = detectImageMime(bytes);
        if (!mimeType) {
          return {
            ok: false,
            error: 'image_generation_failed',
            message: 'Провайдер вернул файл неизвестного формата (ожидается PNG или JPEG).',
          };
        }
        const dims = readImageDimensions(mimeType, bytes);
        return {
          ok: true,
          image: {
            bytes,
            mimeType,
            ...(typeof dims.width === 'number' ? { width: dims.width } : {}),
            ...(typeof dims.height === 'number' ? { height: dims.height } : {}),
            provider: providerName,
          },
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function resolveImageProviderFromEnv(
  env: Record<string, string | undefined> | null | undefined,
  fetchImpl?: typeof fetch,
): ImageGenerationProvider | null {
  const apiKey = env?.IMAGE_GENERATION_API_KEY?.trim();
  if (!apiKey) return null;
  const provider = (env?.IMAGE_PROVIDER?.trim() || 'minimax').toLowerCase();
  if (provider !== 'minimax' && provider !== 'minimax-image-01') return null;
  return createMiniMaxImageProvider({ apiKey, fetchImpl });
}
