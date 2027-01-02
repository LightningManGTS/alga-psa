import { afterEach, describe, expect, it, vi } from 'vitest';
import { Msp360BackupApiClient } from '../../../../lib/integrations/msp360/backupApiClient';
import { Msp360RmmApiClient } from '../../../../lib/integrations/msp360/rmmApiClient';
import { Msp360Throttle, Msp360Transport } from '../../../../lib/integrations/msp360/transport';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('MSP360 transport boundaries', () => {
  it('rejects a malformed deployment override rather than falling back to the vendor', () => {
    vi.stubEnv('MSP360_RMM_API_BASE_URL', 'https://fixture.invalid/api');
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    expect(() => new Msp360Transport('rmm', new Msp360Throttle())).toThrow('must be an HTTP(S) origin');
    expect(request).not.toHaveBeenCalled();
  });

  it('uses the fixed Backup origin, refuses redirects, and does not include vendor details in the error', async () => {
    vi.stubEnv('MSP360_BACKUP_API_BASE_URL', undefined);
    const secret = 'fixture-password';
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(secret, {
      status: 307, headers: { Location: 'https://redirect.invalid/' },
    }));
    vi.stubGlobal('fetch', request);
    const backup = new Msp360BackupApiClient({
      username: 'fixture-user', password: secret, authHeader: 'Token', throttle: new Msp360Throttle(),
    });
    await expect(backup.listCompanies()).rejects.toMatchObject({
      kind: 'request', status: 307, message: 'The MSP360 request did not succeed.',
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      new URL('https://api.mspbackups.com/api/Provider/Login'),
      expect.objectContaining({ method: 'POST', redirect: 'manual' }),
    );
  });

  it('requires a complete app list and a negative flag to confirm Backup removal', async () => {
    const rows = [
      { HasBackupApp: false },
      { HasBackupApp: false, Apps: null },
      { HasBackupApp: false, Apps: [{}] },
      { HasBackupApp: false, Apps: [{ ApplicationId: 'unknown' }] },
      { HasBackupApp: false, Apps: [{ ApplicationId: 'Backup' }] },
      { Apps: [] },
      { HasBackupApp: false, Apps: [] },
      { HasBackupApp: false, Apps: [{ ApplicationId: 'RMM' }] },
      { HasBackupApp: true, Apps: [{ ApplicationId: 'Backup', Online: false }] },
    ];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ access_token: 'fixture-token' }))
      .mockResolvedValueOnce(Response.json({
        Computers: rows.map((row, i) => ({ ComputerHID: `00000000-0000-4000-800a-00000000000${i}`, ...row })),
      })));
    const backup = new Msp360BackupApiClient({
      username: 'fixture-user', password: 'fixture-password', authHeader: 'Token', throttle: new Msp360Throttle(120),
    });
    expect((await backup.listComputers()).map(row => row.backupInstalled))
      .toEqual([null, null, null, null, null, null, false, false, true]);
  });

  it('rejects a different origin or API namespace before dispatching a request', async () => {
    vi.stubEnv('MSP360_RMM_API_BASE_URL', undefined);
    const request = vi.fn();
    vi.stubGlobal('fetch', request);
    const rmm = new Msp360Transport('rmm', new Msp360Throttle());
    await expect(rmm.request('//other.invalid/api/v1/computers')).rejects.toMatchObject({ kind: 'configuration' });
    await expect(rmm.request('/api/Companies')).rejects.toMatchObject({ kind: 'configuration' });
    expect(request).not.toHaveBeenCalled();
  });

  it('stops after the second RMM 401 and never exposes the response header or body', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    vi.stubEnv('MSP360_RMM_API_BASE_URL', undefined);
    const request = vi.fn(async () => new Response('private response', { status: 401 }));
    vi.stubGlobal('fetch', request);
    const loadRmmToken = vi.fn(async () => 'fixture-rmm-token');
    const rmm = new Msp360RmmApiClient({ loadRmmToken, throttle: new Msp360Throttle() });
    const checked = expect(rmm.probe()).rejects.toMatchObject({
      kind: 'authentication', status: 401,
      message: 'MSP360 rejected the RMM credential. Check the API token and its permissions.',
    });
    await vi.advanceTimersByTimeAsync(2000);
    await checked;
    expect(request).toHaveBeenCalledTimes(2);
    expect(loadRmmToken).toHaveBeenCalledTimes(2);
  });

  it('honors Retry-After on both APIs sharing the same throttle', async () => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    vi.stubEnv('MSP360_RMM_API_BASE_URL', undefined);
    vi.stubEnv('MSP360_BACKUP_API_BASE_URL', undefined);
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '4' } }))
      .mockImplementation(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', request);
    const throttle = new Msp360Throttle(120);
    const rmm = new Msp360Transport('rmm', throttle);
    const backup = new Msp360Transport('backup', throttle);

    const rmmResult = rmm.request('/api/v1/computers/stat/host/latest');
    await vi.advanceTimersByTimeAsync(0);
    const backupResult = backup.request('/api/Companies');
    await vi.advanceTimersByTimeAsync(3999);
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(request).toHaveBeenCalledTimes(3);
    await expect(Promise.all([rmmResult, backupResult])).resolves.toEqual([{ ok: true }, { ok: true }]);
  });

  it('rejects a streamed response exceeding the byte limit before parsing it', async () => {
    const request = vi.fn(async () => {
      let chunks = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (chunks++ === 21) controller.close();
          else controller.enqueue(new Uint8Array(1024 * 1024));
        },
      }));
    });
    vi.stubGlobal('fetch', request);
    vi.stubEnv('MSP360_BACKUP_API_BASE_URL', undefined);
    const transport = new Msp360Transport('backup', new Msp360Throttle());
    await expect(transport.request('/api/Companies')).rejects.toMatchObject({
      kind: 'invalid-response', message: 'MSP360 returned a response larger than the allowed limit.',
    });
  });
});

describe('MSP360 RMM stat reads', () => {
  const hid = (n: number) => `00000000-0000-4000-800a-00000000000${n}`;
  const row = (n: number) => ({ id: n, time: '2026-12-01T00:00:00.000Z', header: { hid: `{${hid(n).toUpperCase()}}` }, data: [{}] });

  function stubRmm(respond: (url: URL) => unknown) {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    vi.stubEnv('MSP360_RMM_API_BASE_URL', undefined);
    const request = vi.fn<typeof fetch>(async (input) => Response.json(respond(new URL(String(input)))));
    vi.stubGlobal('fetch', request);
    const rmm = new Msp360RmmApiClient({ loadRmmToken: async () => 'fixture-rmm-token', throttle: new Msp360Throttle(120) });
    const settle = async <T>(work: Promise<T>): Promise<{ value: T } | { error: unknown }> => {
      const settled = work.then((value) => ({ value }), (error: unknown) => ({ error }));
      await vi.advanceTimersByTimeAsync(10_000);
      return settled;
    };
    return { request, rmm, settle };
  }

  it('walks HID-ordered pages and re-reads the fleet when a computer moved between pages', async () => {
    let walk = 0;
    const { request, rmm, settle } = stubRmm((url) => {
      const pageNumber = Number(url.searchParams.get('pageNumber'));
      if (pageNumber === 1) walk += 1;
      const items = pageNumber === 1 ? [row(1), row(2)] : walk === 1 ? [row(2), row(3)] : [row(3), row(4)];
      return { items, pageNumber, pageSize: 2, total: 4 };
    });

    const { value } = await settle(rmm.listHostStats()) as { value: { hid: string }[] };
    expect(value.map(({ hid }) => hid)).toEqual([hid(1), hid(2), hid(3), hid(4)]);
    expect(request).toHaveBeenCalledTimes(4);
    const query = new URL(String(request.mock.calls[0][0])).searchParams;
    expect(Object.fromEntries(query)).toEqual({ pageNumber: '1', pageSize: '200', orderBy: 'hid' });
  });

  it('imports nothing when the fleet keeps moving across three walks', async () => {
    const { request, rmm, settle } = stubRmm((url) => {
      const pageNumber = Number(url.searchParams.get('pageNumber'));
      return { items: [row(pageNumber)], pageNumber, pageSize: 1, total: pageNumber === 1 ? 2 : 3 };
    });

    expect(await settle(rmm.listHostStats())).toMatchObject({
      error: { kind: 'invalid-response', message: expect.stringContaining('changed its fleet') },
    });
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('reads one computer by the HID exactly as MSP360 published it', async () => {
    const published = `{${hid(1).toUpperCase()}}`;
    const bodies = [
      { aggregations: [], data: [row(1)], total: 1 },
      { aggregations: [], data: [], total: 0 },
      { aggregations: [], data: [row(2)], total: 1 },
    ];
    const { request, rmm, settle } = stubRmm(() => bodies.shift());

    expect(await settle(rmm.getStatForHid('host', published))).toMatchObject({ value: { hid: hid(1), id: 1 } });
    expect(new URL(String(request.mock.calls[0][0])).pathname)
      .toBe(`/api/v1/computers/${encodeURIComponent(published)}/stat/host/latest`);
    expect(await settle(rmm.getStatForHid('software', published))).toEqual({ value: null });
    expect(await settle(rmm.getStatForHid('hdd', published))).toMatchObject({
      error: { kind: 'invalid-response', message: expect.stringContaining('different HID') },
    });
  });
});
