import {
  Msp360Error, accessTokenSchema, hostProbeSchema, normalizeMsp360Hid, statKindSchema, statPageSchema,
  statReportSchema,
} from './contracts';
import type { Msp360StatKind } from './contracts';
import { Msp360TokenCache } from './tokenCache';
import { Msp360Transport, type Msp360Throttle } from './transport';

const FLEET_PAGE_SIZE = 100;
const MAX_FLEET_PAGES = 200;

export type Msp360StatReport = {
  id?: number;
  time?: string;
  hid: string;
  data: Record<string, unknown>[];
};

export class Msp360RmmApiClient {
  private readonly transport: Msp360Transport;
  private readonly tokens: Msp360TokenCache;

  constructor(input: { loadRmmToken: () => Promise<string | null>; throttle: Msp360Throttle }) {
    this.transport = new Msp360Transport('rmm', input.throttle);
    this.tokens = new Msp360TokenCache(async () => {
      let raw: string | null;
      try {
        raw = await input.loadRmmToken();
      } catch {
        throw new Msp360Error('rmm', 'configuration', 'Unable to load the MSP360 RMM API token.');
      }
      const token = accessTokenSchema.safeParse(raw);
      if (!token.success) throw new Msp360Error('rmm', 'configuration', 'Enter a valid MSP360 RMM API token.');
      return token.data;
    });
  }

  async probe(): Promise<void> {
    const body = await this.tokens.read((token) =>
      this.transport.request('/api/v1/computers/stat/host/latest?pageSize=1', {
        headers: { Authorization: `Bearer ${token}` },
      }));
    if (!hostProbeSchema.safeParse(body).success) {
      throw new Msp360Error('rmm', 'invalid-response', 'MSP360 returned an unreadable host page.');
    }
  }

  listHostStats(): Promise<Msp360StatReport[]> {
    return this.listStats('host');
  }

  listDiskStats(): Promise<Msp360StatReport[]> {
    return this.listStats('hdd');
  }

  listSoftwareStats(): Promise<Msp360StatReport[]> {
    return this.listStats('software');
  }

  listSummaryStats(): Promise<Msp360StatReport[]> {
    return this.listStats('summary');
  }

  async listStats(kind: Msp360StatKind): Promise<Msp360StatReport[]> {
    const parsedKind = statKindSchema.safeParse(kind);
    if (!parsedKind.success) throw new Msp360Error('rmm', 'configuration', 'Invalid MSP360 stat kind.');

    const collected: Msp360StatReport[] = [];
    const seen = new Set<string>();
    let expectedTotal: number | undefined;

    for (let pageNumber = 1; pageNumber <= MAX_FLEET_PAGES; pageNumber += 1) {
      const body = await this.read(
        `/api/v1/computers/stat/${parsedKind.data}/latest?pageNumber=${pageNumber}&pageSize=${FLEET_PAGE_SIZE}`,
      );
      const page = statPageSchema.safeParse(body);
      if (!page.success || page.data.pageNumber !== pageNumber ||
        page.data.pageSize > FLEET_PAGE_SIZE || page.data.items.length > page.data.pageSize) {
        throw new Msp360Error('rmm', 'invalid-response', 'MSP360 returned an unreadable fleet page. Nothing was imported.');
      }
      if (page.data.total !== undefined) {
        if (expectedTotal !== undefined && expectedTotal !== page.data.total) {
          throw new Msp360Error('rmm', 'invalid-response', 'MSP360 changed its fleet total while Alga was reading pages. Nothing was imported.');
        }
        expectedTotal = page.data.total;
      }

      const rows = page.data.items.map((item) => {
        const report = statReportSchema.safeParse(item);
        if (!report.success) {
          throw new Msp360Error('rmm', 'invalid-response', 'MSP360 returned a fleet row without a usable HID envelope. Nothing was imported.');
        }
        const hid = normalizeMsp360Hid(report.data.header.hid);
        if (seen.has(hid)) {
          throw new Msp360Error('rmm', 'invalid-response', 'MSP360 repeated a computer HID while paging. Nothing was imported.');
        }
        seen.add(hid);
        return { id: report.data.id, time: report.data.time, hid, data: report.data.data };
      });
      collected.push(...rows);

      const done = expectedTotal !== undefined
        ? collected.length >= expectedTotal
        : rows.length < page.data.pageSize;
      if (done) {
        if (expectedTotal !== undefined && collected.length !== expectedTotal) {
          throw new Msp360Error('rmm', 'invalid-response', 'MSP360 returned an incomplete fleet listing. Nothing was imported.');
        }
        return collected;
      }
      if (rows.length === 0) {
        throw new Msp360Error('rmm', 'invalid-response', 'MSP360 returned an incomplete fleet listing. Nothing was imported.');
      }
    }
    throw new Msp360Error('rmm', 'invalid-response', 'MSP360 fleet paging exceeded the supported limit. Nothing was imported.');
  }

  async getStatForHid(kind: Msp360StatKind, rawHid: string): Promise<Msp360StatReport | null> {
    const parsedKind = statKindSchema.safeParse(kind);
    if (!parsedKind.success) throw new Msp360Error('rmm', 'configuration', 'Invalid MSP360 stat kind.');
    const hid = normalizeMsp360Hid(rawHid);
    const body = await this.read(
      `/api/v1/computers/${encodeURIComponent(hid)}/stat/${parsedKind.data}/latest`,
    );
    const page = statPageSchema.safeParse(body);
    if (!page.success || page.data.pageNumber !== 1 || page.data.items.length > page.data.pageSize ||
      page.data.items.length > 1 || (page.data.total !== undefined && page.data.total !== page.data.items.length)) {
      throw new Msp360Error('rmm', 'invalid-response', 'MSP360 returned an unreadable per-computer stat page.');
    }
    if (page.data.items.length === 0) {
      if (parsedKind.data === 'software' && (page.data.total === undefined || page.data.total === 0)) return null;
      throw new Msp360Error('rmm', 'invalid-response', 'MSP360 returned an empty per-computer stat page.');
    }
    const report = statReportSchema.safeParse(page.data.items[0]);
    if (!report.success || normalizeMsp360Hid(report.data.header.hid) !== hid) {
      throw new Msp360Error('rmm', 'invalid-response', 'MSP360 returned a per-computer stat row for a different HID.');
    }
    return { id: report.data.id, time: report.data.time, hid, data: report.data.data };
  }

  private async read(path: string): Promise<unknown> {
    return this.tokens.read((token) =>
      this.transport.request(path, { headers: { Authorization: `Bearer ${token}` } }));
  }
}
