import type { NextRequest } from 'next/server';
import { isEnterpriseMarketplaceEdition, marketplaceEeUnavailable } from '../../../../integrations/marketplace/_ceStub';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  if (!isEnterpriseMarketplaceEdition()) return marketplaceEeUnavailable();
  return (await import('@enterprise/app/api/v1/integrations/msp360/pricing/route')).GET(request);
}

export async function PUT(request: NextRequest) {
  if (!isEnterpriseMarketplaceEdition()) return marketplaceEeUnavailable();
  return (await import('@enterprise/app/api/v1/integrations/msp360/pricing/route')).PUT(request);
}
