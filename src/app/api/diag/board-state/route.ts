import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const MAX_LEN = 4000;

/**
 * ВРЕМЕННЫЙ приёмник трассировки стора (удалить после починки).
 */
export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    const raw = (await req.text()).slice(0, MAX_LEN);
    body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    body = { parse: 'error' };
  }
  console.log('[board-state]', JSON.stringify(body));
  return new NextResponse(null, { status: 204 });
}
