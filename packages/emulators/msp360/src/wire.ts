import { STATUS_CODES } from 'node:http';
import express from 'express';
import type { ErrorRequestHandler, Request, RequestHandler, Response, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import { z } from 'zod';
import { MSP360_DEFAULT_PAGE_SIZE, Msp360WireError, STAT_KINDS, type Msp360EmulatorCore } from './core';

const loginInput = z.object({ UserName: z.string().min(1), Password: z.string().min(1) });

function isInteger(value: unknown, min: number): value is string {
  return typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= min;
}

function bearerToken(authorization: string | undefined): string | undefined {
  return /^Bearer ([^\s,]+)$/i.exec(authorization ?? '')?.[1];
}

const delay = (ms: number) => (ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * The Agent API documents ProblemDetails for its per-HID 404, so every Agent
 * error uses that body. The Backup API publishes no error body.
 */
function sendError(req: Request, res: Response, status: number, message: string): void {
  if (req.originalUrl.startsWith('/api/v1/')) {
    res.status(status).json({ type: 'about:blank', title: STATUS_CODES[status] ?? 'Error', status, detail: message });
    return;
  }
  res.status(status).json({ message });
}

const handleBodyError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (error instanceof Error && 'type' in error) {
    if (error.type === 'entity.parse.failed') {
      res.status(400).json({ message: 'Invalid JSON body.' });
      return;
    }
    if (error.type === 'entity.too.large') {
      res.status(413).json({ message: 'Request body is too large.' });
      return;
    }
  }
  next(error);
};

const handleWireError: ErrorRequestHandler = (error: unknown, req, res, next) => {
  if (error instanceof Msp360WireError) {
    sendError(req, res, error.status, error.message);
    return;
  }
  next(error);
};

export function wire(router: Router, core: Msp360EmulatorCore): void {
  // One deployment-level front door rate-limits both API surfaces.
  router.use('/api', (req, res, next) => {
    const retryAfter = core.takeRateLimit();
    if (retryAfter === null) {
      next();
      return;
    }
    res.set('Retry-After', String(retryAfter));
    sendError(req, res, 429, 'Too many requests.');
  });

  const operation = (name: string): RequestHandler => (req, res, next) => {
    const fault = core.consumeOperationFault(name);
    if (!fault) {
      next();
      return;
    }
    if (fault.retryAfterSeconds !== null) res.set('Retry-After', String(fault.retryAfterSeconds));
    sendError(req, res, fault.status, fault.message);
  };

  const requireRmm: RequestHandler = (req, res, next) => {
    if (req.get('Token') !== undefined || !core.acceptsRmmToken(bearerToken(req.get('Authorization')))) {
      sendError(req, res, 401, 'Invalid or expired RMM bearer.');
      return;
    }
    next();
  };

  const requireBackup: RequestHandler = (req, res, next) => {
    const token = req.get('Token');
    const authorization = req.get('Authorization');
    const candidate = core.config.backupAuthHeader === 'Token'
      ? (authorization === undefined ? token : undefined)
      : (token === undefined ? bearerToken(authorization) : undefined);
    if (!core.acceptsBackupToken(candidate)) {
      sendError(req, res, 401, 'Invalid Backup token.');
      return;
    }
    next();
  };

  for (const kind of STAT_KINDS) {
    const fleetPath = `/api/v1/computers/stat/${kind}/latest`;
    router.get(fleetPath, operation(`GET ${fleetPath}`), requireRmm, route(async (req, res) => {
      const { pageNumber = '1', pageSize = String(MSP360_DEFAULT_PAGE_SIZE), orderBy } = req.query;
      if (!isInteger(pageNumber, 1) || !isInteger(pageSize, 1)) {
        throw new Msp360WireError(400, 'Expected positive pageNumber and pageSize integers.');
      }
      await delay(core.slowStatMs(kind));
      res.json(core.pageStat(kind, Number(pageNumber), Number(pageSize), orderBy === undefined ? undefined : String(orderBy)));
    }));

    const computerPath = `/api/v1/computers/:hid/stat/${kind}/latest`;
    router.get(computerPath, operation(`GET ${computerPath}`), requireRmm, route(async (req, res) => {
      await delay(core.slowStatMs(kind));
      res.json(core.deviceStat(kind, String(req.params.hid)));
    }));
  }

  router.post('/api/Provider/Login', operation('POST /api/Provider/Login'), express.json({ limit: '2kb' }), route((req, res) => {
    const input = loginInput.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ message: 'Expected UserName and Password.' });
      return;
    }
    const token = core.login(input.data.UserName, input.data.Password);
    if (token === null) {
      res.status(401).json({ message: 'Invalid Backup credentials.' });
      return;
    }
    res.json({ access_token: token });
  }), handleBodyError);

  router.get('/api/Companies', operation('GET /api/Companies'), requireBackup, (_req, res) => {
    res.json(core.companies);
  });

  router.get('/api/Computers/:offset/:count', operation('GET /api/Computers/:offset/:count'), requireBackup, route((req, res) => {
    const { offset, count } = req.params;
    if (!isInteger(offset, 0) || !isInteger(count, 1)) {
      throw new Msp360WireError(400, 'Expected a non-negative offset and a positive count.');
    }
    res.json(core.backupComputers(Number(offset), Number(count)));
  }));

  router.get('/api/Licenses', operation('GET /api/Licenses'), requireBackup, route((req, res) => {
    const { isAvailable } = req.query;
    if (isAvailable !== undefined && isAvailable !== 'true' && isAvailable !== 'false') {
      throw new Msp360WireError(400, 'Expected a boolean isAvailable query parameter.');
    }
    res.json(core.listLicenses(isAvailable === 'true'));
  }));

  router.get('/api/Users', operation('GET /api/Users'), requireBackup, (_req, res) => {
    res.json(core.listUsers());
  });

  router.get('/api/Accounts', operation('GET /api/Accounts'), requireBackup, (_req, res) => {
    res.json(core.accounts);
  });

  router.get('/api/Packages', operation('GET /api/Packages'), requireBackup, (_req, res) => {
    res.json(core.packages);
  });

  // Both reports are filtered reads sent as PUT; neither changes state.
  router.put('/api/Billing', operation('PUT /api/Billing'), requireBackup, express.json({ limit: '2kb' }), route((req, res) => {
    const body = (req.body ?? {}) as { CompanyName?: unknown; Date?: unknown };
    res.json(core.billingReport(body.CompanyName, body.Date));
  }), handleBodyError);

  router.put('/api/Billing/Details', operation('PUT /api/Billing/Details'), requireBackup, express.json({ limit: '2kb' }), route((req, res) => {
    const body = (req.body ?? {}) as { UserID?: unknown; Date?: unknown };
    res.json(core.billingDetailsFor(body.UserID, body.Date));
  }), handleBodyError);

  router.use(handleWireError);
}
