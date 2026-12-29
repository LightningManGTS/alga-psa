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
