/** Which of a script's chains of calls runs: one at a time, until it waits for the host, awaits or ends. */
export class Turns {
  private taken = true;
  private readonly starting: Array<() => void> = [];
  private readonly ready: Array<() => void> = [];

  /** Start a chain, and come back once it waits or has ended. */
  async start<T>(chain: () => Promise<T>): Promise<{ result: Promise<T> }> {
    const back = new Promise<void>((resume) => this.starting.push(resume));
    const result = chain();
    const end = (): void => this.pass();
    result.then(end, end);
    await back;
    return { result };
  }

  /** Wait for something outside the script, while other chains run. */
  async waitFor<T>(pending: Promise<T>): Promise<T> {
    this.pass();
    try {
      return await pending;
    } finally {
      await this.take();
    }
  }

  /** Let the other chains that can run go first. */
  async yield(): Promise<void> {
    if (this.starting.length === 0 && this.ready.length === 0) return;
    this.pass();
    await this.take();
  }

  private pass(): void {
    const next = this.starting.pop() ?? this.ready.shift();
    if (next) next();
    else this.taken = false;
  }

  private async take(): Promise<void> {
    if (!this.taken) {
      this.taken = true;
      return;
    }
    await new Promise<void>((resume) => this.ready.push(resume));
  }
}
