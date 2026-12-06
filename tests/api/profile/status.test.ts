import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const mockAuthenticateRequest = vi.hoisted(() => vi.fn());
const mockExtractInitData = vi.hoisted(() => vi.fn());
const mockCreateServerClient = vi.hoisted(() => vi.fn());

vi.mock('@core/api-auth', () => ({
  authenticateRequest: mockAuthenticateRequest,
  extractInitData: mockExtractInitData,
}));
vi.mock('@core/supabase', () => ({ createServerClient: mockCreateServerClient }));

import { GET, POST } from '@/app/api/profile/status/route';

function request(body: Record<string, unknown>) {
  return {
    headers: { get: () => null },
    json: async () => body,
  } as unknown as NextRequest;
}

function supabaseMock(result: { data: unknown; error: unknown }) {
  const calls: { update?: Record<string, unknown>; eq: Array<[string, unknown]> } = { eq: [] };
  const chain: Record<string, unknown> = {
    update: vi.fn((payload: Record<string, unknown>) => {
      calls.update = payload;
      return chain;
    }),
    select: vi.fn(() => chain),
    eq: vi.fn((column: string, value: unknown) => {
      calls.eq.push([column, value]);
      return chain;
    }),
    maybeSingle: vi.fn(async () => result),
  };
  return { client: { from: vi.fn(() => chain) }, calls, chain };
}

describe('/api/profile/status', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExtractInitData.mockResolvedValue('init-data');
    mockAuthenticateRequest.mockResolvedValue({ authenticated: true, profileId: 'profile-1' });
  });

  it('GET returns the current status of the authenticated profile', async () => {
    const { client, calls } = supabaseMock({ data: { status: 'sick' }, error: null });
    mockCreateServerClient.mockReturnValue(client);

    const response = await GET(request({}));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, status: 'sick' });
    expect(calls.eq).toEqual([['id', 'profile-1']]);
  });

  it('POST returns 401 and never touches the database without authentication', async () => {
    mockAuthenticateRequest.mockResolvedValue({
      authenticated: false,
      error: 'invalid_init_data',
      status: 401,
    });
    const { client, chain } = supabaseMock({ data: { status: null }, error: null });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ status: 'work' }));

    expect(response.status).toBe(401);
    expect(chain.update).not.toHaveBeenCalled();
  });

  it('POST rejects a status outside the preset list without writing', async () => {
    const { client, chain } = supabaseMock({ data: { status: null }, error: null });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ status: 'remote' }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ success: false, error: 'invalid_status' });
    expect(chain.update).not.toHaveBeenCalled();
  });

  it('POST rejects a missing status field instead of silently clearing', async () => {
    const { client, chain } = supabaseMock({ data: { status: null }, error: null });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({}));

    expect(response.status).toBe(400);
    expect(chain.update).not.toHaveBeenCalled();
  });

  it('POST writes a valid status to the caller own profile only', async () => {
    const { client, calls } = supabaseMock({ data: { status: 'vacation' }, error: null });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ status: 'vacation', init_data: 'init-data' }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, status: 'vacation' });
    expect(calls.update).toMatchObject({ status: 'vacation' });
    expect(calls.update?.status_updated_at).toEqual(expect.any(String));
    // profileId берётся из authenticateRequest, а не из тела запроса.
    expect(calls.eq).toEqual([['id', 'profile-1']]);
  });

  it('POST clears the status with an explicit null', async () => {
    const { client, calls } = supabaseMock({ data: { status: null }, error: null });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ status: null }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true, status: null });
    expect(calls.update).toMatchObject({ status: null });
  });

  it('POST reports a failed write instead of pretending success', async () => {
    const { client } = supabaseMock({ data: null, error: { message: 'boom' } });
    mockCreateServerClient.mockReturnValue(client);

    const response = await POST(request({ status: 'work' }));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ success: false, error: 'update_failed' });
  });
});
