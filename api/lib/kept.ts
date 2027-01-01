// Something read from the database and used again for a while, because every
// message from a device would cost several queries otherwise.
//
// What was known last goes on being used while the database does not answer, be
// it that it refuses or that it hangs: whatever comes in must not wait for it.
const TRY_AGAIN_MS = 5_000;
/** How long somebody waits for news before going on with what is known. */
const PATIENCE_MS = 2_000;

export class Kept<T> {
  /** For the log: what it is that cannot be read. */
  private readonly what: string;
  private readonly forMs: number;
  private readonly read: () => Promise<T>;
  private value: { is: T } | null = null;
  private until = 0;
  private reading: Promise<T> | null = null;
  private failing = false;

  constructor(what: string, forMs: number, read: () => Promise<T>) {
    this.what = what;
    this.forMs = forMs;
    this.read = read;
  }

  /** What is known at this moment, without asking. */
  get last(): T | null {
    return this.value?.is ?? null;
  }

  /** As it was at most `forMs` ago. Throws only when it has never been read. */
  get(): Promise<T> | T {
    if (this.value && Date.now() < this.until) return this.value.is;
    this.reading ??= this.again();
    return this.value ? this.soon(this.reading, this.value.is) : this.reading;
  }

  /** It was changed here. Whoever asks from now on gets what is read from now
   *  on, and not what is being read already. */
  forget(): void {
    this.until = 0;
    this.reading = null;
  }

  private again(): Promise<T> {
    const reading: Promise<T> = this.read().then(
      (is) => {
        if (this.reading === reading) {
          if (this.failing) console.log(`[db] ${this.what} can be read again`);
          this.failing = false;
          this.reading = null;
          this.value = { is };
          this.until = Date.now() + this.forMs;
        }
        return is;
      },
      (err: unknown) => {
        if (this.reading === reading) this.reading = null;
        if (!this.value) throw err;
        this.goOn(err instanceof Error ? err.message : String(err));
        return this.value.is;
      },
    );
    return reading;
  }

  /** With what is known, for a moment. */
  private goOn(why: string): void {
    this.until = Date.now() + TRY_AGAIN_MS;
    if (this.failing) return;
    this.failing = true;
    console.warn(`[db] ${this.what} cannot be read, what is known goes on being used: ${why}`);
  }

  private soon(reading: Promise<T>, known: T): Promise<T> {
    let timer: NodeJS.Timeout;
    const late = new Promise<T>((resolve) => {
      timer = setTimeout(() => {
        this.goOn("no answer");
        resolve(known);
      }, PATIENCE_MS);
    });
    return Promise.race([reading, late]).finally(() => clearTimeout(timer));
  }
}
