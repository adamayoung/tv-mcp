/**
 * Remembers ids of single-use authorization codes and TMDb sign-ins until they expire, so each
 * works once. (Refresh tokens aren't single-use: see `TvOAuthProvider`.)
 *
 * This holds random ids and expiry times only, never credentials. It's in memory, so a restart
 * forgets it: a code (60 s) or sign-in (15 min) used just before a restart could be used once more
 * after it.
 * That's the trade-off for keeping the server free of a database.
 */
export class UsedTokens {
  readonly #used = new Map<string, number>();
  readonly #maxEntries: number;
  readonly #now: () => number;

  constructor(options: { maxEntries?: number; now?: () => number } = {}) {
    this.#maxEntries = options.maxEntries ?? 50_000;
    this.#now = options.now ?? Date.now;
  }

  /** Mark `id` used until `expiresAtMs`. False if it was already used. */
  consume(id: string, expiresAtMs: number): boolean {
    const seen = this.#used.get(id);
    if (seen !== undefined && seen > this.#now()) return false;
    if (this.#used.size >= this.#maxEntries) this.#sweep();
    this.#used.set(id, expiresAtMs);
    return true;
  }

  #sweep(): void {
    const now = this.#now();
    for (const [id, expiresAt] of this.#used) {
      if (expiresAt <= now) this.#used.delete(id);
    }
    while (this.#used.size >= this.#maxEntries) {
      const oldest = this.#used.keys().next();
      if (oldest.done === true) break;
      this.#used.delete(oldest.value);
    }
  }
}
