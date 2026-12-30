import { describe, expect, it, vi } from 'vitest';
import type { Msp360BackupApiClient } from '../../../../lib/integrations/msp360/backupApiClient';
import {
  listLicenses, listMarketplaceUsers, listStorageAccounts, readBillingDetails,
} from '../../../../lib/integrations/msp360/marketplace/client';

function serving(body: unknown) {
  const read = vi.fn().mockResolvedValue(body);
  return { backup: { read } as unknown as Msp360BackupApiClient, read };
}

const drift = { name: 'Msp360Error', kind: 'invalid-response' };

describe('MSP360 Marketplace decoders', () => {
  it('treats a changed envelope or a missing join key as drift, not an empty list', async () => {
    await expect(listMarketplaceUsers(serving({ value: [] }).backup)).rejects.toMatchObject(drift);
    await expect(listMarketplaceUsers(serving([{ ID: 'u1', Company: 'A', DestinationList: null }]).backup))
      .rejects.toMatchObject(drift);
    await expect(listStorageAccounts(serving([{ AccountID: 'a1', StorageType: ' ' }]).backup))
      .rejects.toMatchObject(drift);
    await expect(listLicenses(serving([{ ID: 'L1' }, { ID: 'l1' }]).backup))
      .rejects.toMatchObject({ ...drift, message: expect.stringContaining('duplicate license') });
  });

  it('passes measured values through for row-level validation', async () => {
    const { backup } = serving([{ ID: 'U1', Company: null, DestinationList: [{ AccountID: '', CurrentVolume: '12' }] }]);
    expect(await listMarketplaceUsers(backup)).toEqual([
      { id: 'u1', companyName: '', destinations: [{ accountId: null, currentVolume: '12' }] },
    ]);
  });

  it('refuses a report for another user and a malformed month before calling MSP360', async () => {
    await expect(readBillingDetails(serving({ UserID: 'other', UserDetailList: [] }).backup, 'u1', '2026-12'))
      .rejects.toMatchObject({ ...drift, message: expect.stringContaining('different user') });
    const { backup, read } = serving({ UserID: 'u1', UserDetailList: [] });
    await expect(readBillingDetails(backup, 'u1', '2026-13')).rejects.toMatchObject({ kind: 'configuration' });
    expect(read).not.toHaveBeenCalled();
  });
});
