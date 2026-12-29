import express from 'express';
import type { ErrorRequestHandler, RequestHandler, Router } from 'express';
import { route } from '@alga-psa/emulator-host';
import { z } from 'zod';
import { MSP360_FIXTURE_CREDENTIALS, type Msp360EmulatorCore } from './core';
import { companies, licenses, windowsComputers } from './fixtures';

const loginInput = z.object({ UserName: z.string().min(1), Password: z.string().min(1) });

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

export function wire(router: Router, core: Msp360EmulatorCore): void {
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

  router.get('/api/v1/computers/stat/host/latest', requireRmm, route((req, res) => {
    const { pageNumber = '1', pageSize = '100' } = req.query;
    if (!isInteger(pageNumber, 1) || !isInteger(pageSize, 1)) {
      res.status(400).json({ message: 'Expected positive pageNumber and pageSize integers.' });
      return;
    }
    res.json(core.pageHosts(Number(pageNumber), Number(pageSize)));
  }));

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
    const start = Number(offset);
    res.json({ Computers: windowsComputers.slice(start, start + Number(count)), Total: windowsComputers.length });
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
