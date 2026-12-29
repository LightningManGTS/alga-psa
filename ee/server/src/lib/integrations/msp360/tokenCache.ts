import { Msp360Error } from './contracts';

/** Cache in memory and share an in-flight credential read or Backup login. */
export class Msp360TokenCache {
  private pending: Promise<string> | undefined;

  constructor(private readonly load: () => Promise<string>) {}

  async read<T>(request: (token: string) => Promise<T>): Promise<T> {
    for (let retried = false; ; retried = true) {
      const pending = this.pending ??= this.load();
      const token = await pending.catch((error: unknown) => {
        this.invalidate(pending);
        throw error;
      });
      try {
        return await request(token);
      } catch (error) {
        if (!(error instanceof Msp360Error) || error.status !== 401) throw error;
        this.invalidate(pending);
        if (retried) throw error;
      }
    }
  }

  private invalidate(pending: Promise<string>): void {
    if (this.pending === pending) this.pending = undefined;
  }
}
