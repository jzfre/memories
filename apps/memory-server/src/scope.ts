import type { Clearance } from './sensitivity.js';
import type { Note, SearchHit, VaultStore } from './vault.js';

/** A vault store bound to one connection clearance; every call is filtered by it. */
export class VaultScope {
  constructor(private readonly store: VaultStore, readonly clearance: Clearance) {}

  list(): Promise<Note[]> { return this.store.list(this.clearance); }
  read(path: string): Promise<Note> { return this.store.read(path, this.clearance); }
  search(query: string, limit?: number): Promise<SearchHit[]> { return this.store.search(query, limit, this.clearance); }
}
