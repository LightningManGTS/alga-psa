export const msp360DeviceSyncStrategy = {
  // Placeholder until the MSP360 slice lands
  async syncDevicesIncremental(_input: { tenantId: string; integrationId: string; since: Date }) {
    return { devicesProcessed: 0 };
  },
};
