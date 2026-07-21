export class CircuitBreaker {
  private failures = 0;
  private openedAt?: number;

  constructor(
    private readonly maxFailures = 3,
    private readonly resetAfterMs = 30_000
  ) {}

  async execute<T>(operation: () => Promise<T>): Promise<T> {
    if (this.openedAt && Date.now() - this.openedAt < this.resetAfterMs) {
      throw new Error("Circuit breaker is open");
    }
    if (this.openedAt && Date.now() - this.openedAt >= this.resetAfterMs) {
      this.failures = 0;
      this.openedAt = undefined;
    }

    try {
      const result = await operation();
      this.failures = 0;
      return result;
    } catch (error) {
      this.failures += 1;
      if (this.failures >= this.maxFailures) this.openedAt = Date.now();
      throw error;
    }
  }
}
