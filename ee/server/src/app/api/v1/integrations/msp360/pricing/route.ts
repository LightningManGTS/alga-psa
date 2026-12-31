import { NextResponse, type NextRequest } from 'next/server';
import { withApiKeyAuth } from 'server/src/lib/api/middleware/apiAuthMiddleware';
import { hasApiContextPermission } from 'server/src/lib/api/middleware/apiContextPermission';
import { createSuccessResponse, UnauthorizedError, type ApiRequest } from 'server/src/lib/api/middleware/apiMiddleware';
import { accessMsp360Pricing } from '../../../../../../lib/integrations/msp360/marketplace/pricingAccess';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function respond({ context }: ApiRequest, change?: { input: unknown }) {
  if (!context?.user) throw new UnauthorizedError('API user required');
  const result = await accessMsp360Pricing(context.tenant, context.userId, context.user.user_type,
    (resource, action, knex) => hasApiContextPermission(context, resource, action, knex, { enforceScope: true }), change);
  if (result.success === false) {
    return NextResponse.json({ error: { message: result.error } }, { status: result.status });
  }
  return createSuccessResponse(result.data, 200, undefined, undefined, { 'Cache-Control': 'private, no-store' });
}

export async function GET(request: NextRequest) {
  const handler = await withApiKeyAuth(req => respond(req));
  return handler(request);
}

export async function PUT(request: NextRequest) {
  const handler = await withApiKeyAuth(async req => {
    let input: unknown;
    try {
      input = await req.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return NextResponse.json({ error: { message: 'Expected a JSON request body.' } }, { status: 400 });
    }
    return respond(req, { input });
  });
  return handler(request);
}
