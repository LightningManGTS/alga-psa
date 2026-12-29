import type { RmmAssetDeviceActions } from '@alga-psa/integrations/lib/rmm/assetDeviceActions';

// Placeholder until the MSP360 slice lands
export const msp360AssetDeviceActions: RmmAssetDeviceActions = {
  async refresh() {
    throw new Error('MSP360 device actions are not available yet');
  },
  async reboot() {
    throw new Error('MSP360 device actions are not available yet');
  },
};
