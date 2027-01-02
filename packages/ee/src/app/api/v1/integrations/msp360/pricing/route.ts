import type { NextRequest } from 'next/server';

export async function GET(_request: NextRequest): Promise<Response> {
  return Response.json({ error: 'Marketplace requires Enterprise Edition.' }, { status: 403 });
}

export const PUT = GET;
