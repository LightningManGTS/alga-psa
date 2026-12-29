import type { ControlRegistry } from '@alga-psa/emulator-host';
import { z } from 'zod';
import type { Msp360EmulatorCore } from './core';

export function register(reg: ControlRegistry, core: Msp360EmulatorCore): void {
  reg.action({
    name: 'configure',
    description: 'Select which authorization header the Backup API accepts (Token or Bearer).',
    params: z.object({ backupAuthHeader: z.enum(['Token', 'Bearer']) }),
    run: ({ backupAuthHeader }) => {
      core.backupAuthHeader = backupAuthHeader;
      return { backupAuthHeader };
    },
  });

  reg.action({
    name: 'revoke-tokens',
    description: 'Revoke exchanged Backup tokens without changing the configured RMM bearer.',
    params: z.object({}),
    run: () => ({ revoked: core.revokeTokens() }),
  });

  reg.fault({
    name: 'hid-shape-mismatch',
    description: 'Return documented flat RMM host rows without the assumed HID envelope.',
    params: z.object({}),
    arm: () => { core.flatHostShape = true; },
    disarm: () => { core.flatHostShape = false; },
  });
}
