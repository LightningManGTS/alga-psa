import { msp360PricingUpdateSchema, msp360PricingViewSchema } from '../../schemas/msp360Pricing';
import { type ApiOpenApiRegistry, zOpenApi } from '../registry';

export function registerMsp360PricingRoutes(registry: ApiOpenApiRegistry) {
  const common = {
    path: '/api/v1/integrations/msp360/pricing',
    edition: 'ee' as const,
    tags: ['MSP360 Marketplace'],
    security: [{ ApiKeyAuth: [] }],
    responses: {
      200: { description: 'Internal supplier quotes and monthly cost estimates.', schema: zOpenApi.object({ data: msp360PricingViewSchema }) },
      400: { description: 'Invalid price, currency, effective date or discount ranges.' },
      401: { description: 'API key required.' },
      403: { description: 'Internal Marketplace access with billing, service and system_settings permissions required.' },
      404: { description: 'Sync MSP360 first.' },
      409: { description: 'Connection, counts or pricing changed. Read again before retrying.' },
    },
  };
  registry.registerRoute({
    ...common, method: 'get', operationId: 'get_msp360_license_pricing',
    summary: 'Read MSP360 Marketplace supplier license costs and volume discount tiers',
    description: 'Read exact license names, scopes, per-license version, synced quantities, overrides, dated quotes and estimates. These are MSP costs, not customer rates.',
    extensions: {
      'x-rbac-resource': 'billing', 'x-chat-callable': true, 'x-chat-rbac-resource': 'billing',
      'x-rbac-additional-required': 'system_settings:read,service:read,service:update',
    },
  });
  registry.registerRoute({
    ...common, method: 'put', operationId: 'update_msp360_license_pricing',
    summary: 'Save an MSP360 supplier license quote and quantity discount thresholds',
    description: 'Read pricing first. Use the license version and exact name. Confirm currency, effective date, price and ranges. Supply ONE complete quote. Customer and organization types create or link a catalog license; new products require service:read, service:create and serviceTypeId. Administrator and tenant costs stay internal. No purchase or customer price. Omit override to restore sync.',
    request: { body: { required: true, schema: msp360PricingUpdateSchema } },
    extensions: {
      'x-rbac-resource': 'billing', 'x-chat-callable': true, 'x-chat-rbac-resource': 'billing', 'x-chat-approval-required': true,
      'x-rbac-additional-required': 'system_settings:read,service:read,billing:read,system_settings:update,service:update',
    },
  });
}
