import { Msp360Error, msp360Origin, type Msp360Api } from './contracts';

const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRY_WAIT_MS = 60_000;
const RATE_LIMIT_RETRIES = 2;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Share one instance across both clients for the same tenant. */
export class Msp360Throttle {
  private nextSlot = 0;
  private cooldownUntil = 0;
  private readonly interval: number;
  private tail = Promise.resolve();

  constructor(requestsPerMinute = 30) {
    const rpm = Number.isFinite(requestsPerMinute) ? Math.round(requestsPerMinute) : 30;
    this.interval = Math.ceil(60_000 / Math.min(120, Math.max(5, rpm)));
  }

  async acquire(api: Msp360Api): Promise<void> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      for (;;) {
        const now = performance.now();
        const remaining = Math.max(this.nextSlot, this.cooldownUntil) - now;
        if (remaining > MAX_RETRY_WAIT_MS) throw rateLimitError(api);
        if (remaining <= 0) {
          this.nextSlot = now + this.interval;
          return;
        }
        await delay(Math.ceil(remaining));
      }
    } finally {
      release();
    }
  }

  cooldown(waitMs: number): void {
    this.cooldownUntil = Math.max(this.cooldownUntil, performance.now() + waitMs);
  }
}

function rateLimitError(api: Msp360Api): Msp360Error {
  return new Msp360Error(api, 'rate-limited', 'MSP360 rate limited the request. Try again later.', 429);
}

function retryDelayMs(header: string | null, attempt: number): number {
  if (header !== null && /^\d+$/.test(header)) {
    return Math.min(Number.MAX_SAFE_INTEGER, Number(header) * 1000);
  }
  if (header) {
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(date - Date.now(), 0);
  }
  return 1000 * 2 ** attempt;
}

async function readJson(response: Response, api: Msp360Api): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Msp360Error(api, 'invalid-response', 'MSP360 returned an empty response.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) {
        throw new Msp360Error(api, 'invalid-response', 'MSP360 returned a response larger than the allowed limit.');
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) {
      throw new Msp360Error(api, 'invalid-response', 'MSP360 returned an unreadable JSON response.');
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

type Request = { headers?: HeadersInit; json?: object; method?: 'GET' | 'POST' | 'PUT' };

export class Msp360Transport {
  private readonly origin: string;

  constructor(private readonly api: Msp360Api, private readonly throttle: Msp360Throttle) {
    this.origin = msp360Origin(api);
  }

  async request(path: string, request: Request = {}): Promise<unknown> {
    const url = new URL(path, this.origin);
    const agent = url.pathname.toLowerCase().startsWith('/api/v1/');
    if (!path.startsWith('/') || url.origin !== this.origin || !url.pathname.startsWith('/api/') ||
      agent !== (this.api === 'rmm')) {
      throw new Msp360Error(this.api, 'configuration', 'Invalid MSP360 API route.');
    }

    for (let attempt = 0; ; attempt += 1) {
      await this.throttle.acquire(this.api);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        const headers = new Headers(request.headers);
        headers.set('Accept', 'application/json');
        if (request.json) headers.set('Content-Type', 'application/json');
        const response = await fetch(url, {
          method: request.method ?? (request.json ? 'POST' : 'GET'),
          body: request.json ? JSON.stringify(request.json) : undefined,
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
        if (response.status === 429) {
          const wait = retryDelayMs(response.headers.get('retry-after'), attempt);
          this.throttle.cooldown(wait);
          if (attempt === RATE_LIMIT_RETRIES || wait > MAX_RETRY_WAIT_MS) throw rateLimitError(this.api);
          continue;
        }
        if (response.status === 401 || response.status === 403) {
          throw new Msp360Error(
            this.api, 'authentication',
            this.api === 'rmm'
              ? 'MSP360 rejected the RMM credential. Check the API token and its permissions.'
              : 'MSP360 rejected the Backup credentials. Check the API credentials and their permissions.',
            response.status,
          );
        }
        if (!response.ok) {
          throw new Msp360Error(this.api, 'request', 'The MSP360 request did not succeed.', response.status);
        }
        return await readJson(response, this.api);
      } catch (error) {
        if (error instanceof Msp360Error) throw error;
        throw new Msp360Error(this.api, 'request', 'Unable to complete the MSP360 request.');
      } finally {
        clearTimeout(timeout);
        controller.abort();
      }
    }
  }
}
