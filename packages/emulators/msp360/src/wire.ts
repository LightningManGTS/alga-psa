import express from 'express';
import type { ErrorRequestHandler, RequestHandler, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import { z } from 'zod';
import { MSP360_FIXTURE_CREDENTIALS, type Msp360EmulatorCore, type StatKind } from './core';
import { companies, licenses } from './seed';

const loginInput = z.object({ UserName: z.string().min(1), Password: z.string().min(1) });
const STAT_KINDS: readonly StatKind[] = ['host', 'hdd', 'software', 'summary'];

function isInteger(value: unknown, min: number): value is string {
  return typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= min;
}

function bearerToken(authorization: string | undefined): string | undefined {
  return /^Bearer ([^\s,]+)$/i.exec(authorization ?? '')?.[1];
}

const handleBodyError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (error instanceof Error && 'type' in error) {
    if (error.type === 'entity.parse.failed') {
      res.status(400).json({ message: 'Invalid login JSON.' });
      return;
    }
    if (error.type === 'entity.too.large') {
      res.status(413).json({ message: 'Login body is too large.' });
      return;
    }
  }
  next(error);
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function wire(router: Router, core: Msp360EmulatorCore): void {
  // Faults apply to both API surfaces, as one deployment-level front door would.
  router.use('/api', async (_req, res, next) => {
    const retryAfter = core.takeRateLimit();
    if (retryAfter !== null) {
      res.set('Retry-After', String(retryAfter)).status(429).json({ message: 'Too many requests.' });
      return;
    }
    if (core.faults.slowMs > 0) await sleep(core.faults.slowMs);
    next();
  });

  const requireRmm: RequestHandler = (req, res, next) => {
    if (req.get('Token') !== undefined || bearerToken(req.get('Authorization')) !== MSP360_FIXTURE_CREDENTIALS.rmmToken) {
      res.status(401).json({ message: 'Invalid RMM bearer.' });
      return;
    }
    next();
  };

  const requireBackup: RequestHandler = (req, res, next) => {
    const token = req.get('Token');
    const authorization = req.get('Authorization');
    const candidate = core.backupAuthHeader === 'Token'
      ? (authorization === undefined ? token : undefined)
      : (token === undefined ? bearerToken(authorization) : undefined);
    if (!core.acceptsBackupToken(candidate)) {
      res.status(401).json({ message: 'Invalid Backup token.' });
      return;
    }
    next();
  };

  for (const kind of STAT_KINDS) {
    router.get(`/api/v1/computers/stat/${kind}/latest`, requireRmm, route((req, res) => {
      const { pageNumber = '1', pageSize = '100' } = req.query;
      if (!isInteger(pageNumber, 1) || !isInteger(pageSize, 1)) {
        res.status(400).json({ message: 'Expected positive pageNumber and pageSize integers.' });
        return;
      }
      res.json(core.pageStat(kind, Number(pageNumber), Number(pageSize)));
    }));

    router.get(`/api/v1/computers/:hid/stat/${kind}/latest`, requireRmm, route((req, res) => {
      const page = core.deviceStat(kind, String(req.params.hid));
      if (page === null) {
        res.status(404).json({ message: 'Unknown computer.' });
        return;
      }
      res.json(page);
    }));
  }

  router.post('/api/Provider/Login', express.json({ limit: '2kb' }), route((req, res) => {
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

  router.get('/api/Companies', requireBackup, (_req, res) => {
    res.json(companies);
  });

  router.get('/api/Computers/:offset/:count', requireBackup, route((req, res) => {
    const { offset, count } = req.params;
    if (!isInteger(offset, 0) || !isInteger(count, 1)) {
      res.status(400).json({ message: 'Expected a non-negative offset and a positive count.' });
      return;
    }
    res.json(core.backupComputers(Number(offset), Number(count)));
  }));

  router.get('/api/Licenses', requireBackup, (req, res) => {
    const { isAvailable } = req.query;
    if (isAvailable !== undefined && isAvailable !== 'true' && isAvailable !== 'false') {
      res.status(400).json({ message: 'Expected a boolean isAvailable query parameter.' });
      return;
    }
    res.json(isAvailable === 'true' ? licenses.filter(({ IsTaken }) => !IsTaken) : licenses);
  });
}
