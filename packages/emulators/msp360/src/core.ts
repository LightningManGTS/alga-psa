import type { EmulatorCore, HostEnv } from '@alga-psa/emulator-host';
import { flatFleetReports, fleetReports } from './fixtures';

export const MSP360_FIXTURE_CREDENTIALS = {
  rmmToken: 'algasim-msp360-rmm-token',
  backupUsername: 'algasim-msp360-backup',
  backupPassword: 'algasim-msp360-backup-password',
} as const;

const BACKUP_TOKEN_LIFETIME_MS = 60 * 60 * 1000;

export type BackupAuthHeader = 'Token' | 'Bearer';

export class Msp360EmulatorCore implements EmulatorCore {
  backupAuthHeader: BackupAuthHeader = 'Token';
  flatHostShape = false;
  private readonly backupSessions = new Map<string, number>();
  private nextTokenId = 0;

  constructor(private readonly env: HostEnv) {}

  reset(): void {
    this.backupAuthHeader = 'Token';
    this.flatHostShape = false;
    this.revokeTokens();
  }

  revokeTokens(): number {
    const revoked = this.backupSessions.size;
    this.backupSessions.clear();
    return revoked;
  }

  login(user: string, password: string): string | null {
    if (user !== MSP360_FIXTURE_CREDENTIALS.backupUsername || password !== MSP360_FIXTURE_CREDENTIALS.backupPassword) {
      return null;
    }
    const now = this.env.clock.now().getTime();
    for (const [token, expires] of this.backupSessions) {
      if (expires <= now) this.backupSessions.delete(token);
    }
    const nonce = Math.floor(this.env.rng() * 2 ** 32).toString(16);
    const token = `algasim-msp360-backup-${this.nextTokenId++}-${nonce}`;
    this.backupSessions.set(token, now + BACKUP_TOKEN_LIFETIME_MS);
    return token;
  }

  acceptsBackupToken(token: string | undefined): boolean {
    const expires = token === undefined ? undefined : this.backupSessions.get(token);
    return expires !== undefined && expires > this.env.clock.now().getTime();
  }

  pageHosts(pageNumber: number, pageSize: number) {
    const rows = this.flatHostShape ? flatFleetReports : fleetReports;
    const start = (pageNumber - 1) * pageSize;
    return { items: rows.slice(start, start + pageSize), total: rows.length, pageNumber, pageSize };
  }
}
