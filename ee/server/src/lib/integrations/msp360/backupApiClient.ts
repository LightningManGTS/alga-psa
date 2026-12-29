import {
  Msp360Error, backupComputerPageSchema, backupCredentialsSchema, backupLoginSchema, companyDirectorySchema,
  normalizeMsp360Hid, type Msp360BackupAuthHeader,
} from './contracts';
import { Msp360TokenCache } from './tokenCache';
import { Msp360Transport, type Msp360Throttle } from './transport';

const COMPUTER_PAGE_SIZE = 500;
const MAX_COMPUTER_PAGES = 200;

export type Msp360BackupComputer = { hid: string; companyName: string };

export class Msp360BackupApiClient {
  private readonly transport: Msp360Transport;
  private readonly tokens: Msp360TokenCache;
  private readonly authHeader: Msp360BackupAuthHeader;

  constructor(input: { username: string; password: string; authHeader: Msp360BackupAuthHeader; throttle: Msp360Throttle }) {
    this.transport = new Msp360Transport('backup', input.throttle);
    this.authHeader = input.authHeader;
    const credentials = backupCredentialsSchema.safeParse({ UserName: input.username, Password: input.password });
    if (!credentials.success) throw new Msp360Error('backup', 'configuration', 'Enter valid MSP360 Backup API credentials.');
    this.tokens = new Msp360TokenCache(async () => {
      const body = await this.transport.request('/api/Provider/Login', { json: credentials.data });
      const parsed = backupLoginSchema.safeParse(body);
      if (!parsed.success) throw new Msp360Error('backup', 'invalid-response', 'MSP360 returned an unreadable Backup login response.');
      return parsed.data.access_token;
    });
  }

  async listCompanies(): Promise<{ id: string; name: string }[]> {
    const body = await this.tokens.read((token) => this.transport.request('/api/Companies', {
      headers: this.authHeader === 'Token' ? { Token: token } : { Authorization: `Bearer ${token}` },
    }));
    const parsed = companyDirectorySchema.safeParse(body);
    if (!parsed.success) throw new Msp360Error('backup', 'invalid-response', 'MSP360 returned an unreadable company directory.');
    const companies = parsed.data.map(({ Id, Name }) => ({ id: Id.toLowerCase(), name: Name }));
    if (new Set(companies.map(({ id }) => id)).size !== companies.length) {
      throw new Msp360Error('backup', 'invalid-response', 'MSP360 returned duplicate company IDs.');
    }
    return companies;
  }

  async listComputers(): Promise<Msp360BackupComputer[]> {
    const collected: Msp360BackupComputer[] = [];
    const seen = new Set<string>();
    let expectedTotal: number | undefined;
    let offset = 0;

    for (let pageNumber = 0; pageNumber < MAX_COMPUTER_PAGES; pageNumber += 1) {
      const body = await this.readComputersPage(offset);
      const page = backupComputerPageSchema.safeParse(body);
      if (!page.success || page.data.Computers.length > COMPUTER_PAGE_SIZE) {
        throw new Msp360Error('backup', 'invalid-response', 'MSP360 returned an unreadable computer page. Nothing was imported.');
      }
      if (page.data.Total !== undefined) {
        if (expectedTotal !== undefined && expectedTotal !== page.data.Total) {
          throw new Msp360Error('backup', 'invalid-response', 'MSP360 changed its computer total while Alga was reading pages. Nothing was imported.');
        }
        expectedTotal = page.data.Total;
      }

      const rows = page.data.Computers.map(({ ComputerHID, CompanyName }) => {
        const hid = normalizeMsp360Hid(ComputerHID, 'backup');
        if (seen.has(hid)) {
          throw new Msp360Error('backup', 'invalid-response', 'MSP360 repeated a computer HID while paging. Nothing was imported.');
        }
        seen.add(hid);
        return { hid, companyName: CompanyName };
      });
      collected.push(...rows);
      offset += rows.length;

      const done = expectedTotal !== undefined
        ? collected.length >= expectedTotal
        : rows.length < COMPUTER_PAGE_SIZE;
      if (done) {
        if (expectedTotal !== undefined && collected.length !== expectedTotal) {
          throw new Msp360Error('backup', 'invalid-response', 'MSP360 returned an incomplete computer listing. Nothing was imported.');
        }
        return collected;
      }
      if (rows.length === 0) {
        throw new Msp360Error('backup', 'invalid-response', 'MSP360 returned an incomplete computer listing. Nothing was imported.');
      }
    }
    throw new Msp360Error('backup', 'invalid-response', 'MSP360 computer paging exceeded the supported limit. Nothing was imported.');
  }

  private async readComputersPage(offset: number): Promise<unknown> {
    return this.tokens.read((token) => this.transport.request(
      `/api/Computers/${offset}/${COMPUTER_PAGE_SIZE}`,
      { headers: this.authHeader === 'Token' ? { Token: token } : { Authorization: `Bearer ${token}` } },
    ));
  }
}
