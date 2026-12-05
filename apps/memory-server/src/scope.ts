import type { Clearance } from './sensitivity.js';
import type { HistoryEntry, Note, SearchHit, VaultStore } from './vault.js';

/** A vault store bound to one connection clearance; every call is filtered by it. */
export class VaultScope {
  constructor(private readonly store: VaultStore, readonly clearance: Clearance) {}

  list(): Promise<Note[]> { return this.store.list(this.clearance); }
  read(path: string): Promise<Note> { return this.store.read(path, this.clearance); }
  write(path: string, content: string, expectedHash?: string): Promise<Note> { return this.store.write(path, content, expectedHash, this.clearance); }
  remove(path: string, expectedHash?: string): Promise<void> { return this.store.remove(path, expectedHash, this.clearance); }
  history(path: string): Promise<HistoryEntry[]> { return this.store.history(path, this.clearance); }
  restore(path: string, version: string, expectedHash?: string): Promise<Note> { return this.store.restore(path, version, expectedHash, this.clearance); }
  search(query: string, limit?: number): Promise<SearchHit[]> { return this.store.search(query, limit, this.clearance); }
}
