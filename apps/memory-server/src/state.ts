import { open, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { checkedPath, readBounded, VaultError, VaultStore, type Note } from './vault.js';
import { analyzeNotes, renderOverview, type MaintenanceReport } from './maintenance.js';
import { allows, classify, CLEARANCES, LEVELS, type Clearance, type Level } from './sensitivity.js';

const reportSchema = z.object({
  hashes: z.record(z.string(), z.string()),
  changed: z.array(z.string()),
  deleted: z.array(z.string()),
  duplicates: z.array(z.array(z.string())),
  brokenLinks: z.array(z.object({ source: z.string(), target: z.string() })),
  ambiguousLinks: z.array(z.object({ source: z.string(), target: z.string(), candidates: z.array(z.string()) })),
  orphans: z.array(z.string()),
  clearance: z.enum(CLEARANCES).optional(),
  checkedAt: z.string(),
  noteCount: z.number().int().nonnegative(),
}).passthrough();
export type Report = MaintenanceReport & { clearance: Clearance; checkedAt: string; noteCount: number };
export type LevelReport = { levels: Record<Level, number>; unreadableLabels: string[]; unreadableFiles: string[] };
export interface MaintenanceView { refresh(): Promise<Report>; status(visible: Note[]): Promise<Report>; overview(): Promise<string> }
const reportName = (clearance: Clearance) => clearance === 'internal' ? 'maintenance.json' : `maintenance.${clearance}.json`;
/** The saved report as if only these notes existed; the saved snapshot may predate a label change. */
function restrict(report: Report, visible: Note[]): Report {
  const paths = new Set(visible.map(note => note.path));
  const keep = (list: string[]) => list.filter(path => paths.has(path));
  const hashes = Object.fromEntries(Object.entries(report.hashes).filter(([path]) => paths.has(path)));
  return {
    ...report,
    hashes,
    changed: keep(report.changed),
    orphans: keep(report.orphans),
    duplicates: report.duplicates.map(keep).filter(group => group.length >= 2),
    brokenLinks: report.brokenLinks.filter(link => paths.has(link.source)),
    ambiguousLinks: report.ambiguousLinks.filter(link => paths.has(link.source))
      .map(link => ({ ...link, candidates: keep(link.candidates) })).filter(link => link.candidates.length >= 2),
    noteCount: Object.keys(hashes).length,
  };
}
// Runtime reports contain metadata for the whole vault, rather than a single note.
const MAX_STATE_BYTES = 64 * 1024 * 1024;

export class Maintenance {
  /** The refresh under way, whether it has begun to read the vault, and the refresh that later calls share. */
  private running?: Promise<Record<Clearance, Report>>;
  private reading = false;
  private queued?: Promise<Record<Clearance, Report>>;
  /** Files the latest scan left out because they could not be read. For the operator's log only; no report carries it. */
  skipped = 0;
  constructor(readonly store: VaultStore, readonly stateDir: string) {
    if (resolve(stateDir) !== store.stateDir) {
      throw new VaultError('INVALID_STATE_DIR', 'Maintenance and history must use the same private state directory.');
    }
  }

  /** One scan computes and saves the report of every clearance; returns the requested one. */
  async refresh(clearance: Clearance = 'internal'): Promise<Report> {
    return (await this.fresh())[clearance];
  }

  // A call is never answered from a scan that began to read the vault before the call: a note raised above a
  // clearance before the call must not be in its report. Such calls wait for that scan and share the next one.
  private fresh(): Promise<Record<Clearance, Report>> {
    if (!this.running) return this.running = this.run().finally(() => { this.running = undefined; this.reading = false; });
    if (!this.reading) return this.running;
    return this.queued ??= this.running.catch(() => undefined).then(() => {
      this.queued = undefined;
      return this.fresh();
    });
  }

  view(clearance: Clearance): MaintenanceView {
    return {
      refresh: () => this.refresh(clearance),
      status: visible => this.status(clearance, visible),
      overview: () => this.overview(clearance),
    };
  }

  // A saved report that does not name its own clearance (an older version) counts as absent.
  private async readReport(clearance: Clearance): Promise<Report | undefined> {
    const state = await this.store.runtimeDirectory();
    const target = await checkedPath(state, reportName(clearance));
    let content: string;
    try { content = (await readBounded(target, MAX_STATE_BYTES)).content; }
    catch (error) {
      if (error instanceof VaultError && error.code === 'NOT_FOUND') return undefined;
      throw error;
    }
    let report;
    try { report = reportSchema.parse(JSON.parse(content.replace(/^\uFEFF/, ''))); }
    catch { throw new Error('Cannot read maintenance state'); }
    return report.clearance === clearance ? report as Report : undefined;
  }

  private async save(name: string, content: string) {
    const state = await this.store.runtimeDirectory();
    const target = await checkedPath(state, name);
    const temporary = join(state, `.${name}.${randomUUID()}.tmp`);
    const handle = await open(temporary, 'wx', 0o600);
    let renamed = false;
    try {
      try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
      finally { await handle.close(); }
      await checkedPath(state, name);
      await rename(temporary, target);
      renamed = true;
    } finally {
      // A report that is in place is saved, and has no temporary file left to remove.
      if (!renamed) await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }

  private async run() {
    const previous = {} as Record<Clearance, Report | undefined>;
    for (const clearance of CLEARANCES) previous[clearance] = await this.readReport(clearance);
    this.reading = true;
    const { notes, unreadable } = await this.store.scan();
    const checkedAt = new Date().toISOString();
    const reports = {} as Record<Clearance, Report>;
    const files: [string, string][] = [];
    for (const clearance of CLEARANCES) {
      const visible = notes.filter(note => allows(clearance, note.sensitivity));
      reports[clearance] = { ...analyzeNotes(visible, previous[clearance]?.hashes ?? {}), clearance, checkedAt, noteCount: visible.length };
      files.push([reportName(clearance), JSON.stringify(reports[clearance], null, 2)]);
    }
    // Validate every report before replacing any last-good snapshot.
    if (files.some(([, json]) => Buffer.byteLength(json, 'utf8') > MAX_STATE_BYTES)) {
      throw new VaultError('STATE_TOO_LARGE', 'The maintenance report exceeds 64 MiB.');
    }
    for (const [name, json] of files) await this.save(name, json);
    this.skipped = unreadable.length;
    return reports;
  }

  /** With `visible`, the snapshot is restricted in memory to those notes; nothing is saved. */
  async status(clearance: Clearance = 'internal', visible?: Note[]): Promise<Report> {
    const report = (await this.readReport(clearance)) ?? await this.refresh(clearance);
    return visible ? restrict(report, visible) : report;
  }

  // Rendered on demand, so a note raised above a clearance leaves its overview at once.
  async overview(clearance: Clearance = 'internal') {
    const notes = await this.store.list(clearance);
    return renderOverview(notes, await this.status(clearance, notes));
  }

  /** Operator only: never handed to MCP code. */
  async levels(): Promise<LevelReport> {
    const { notes, unreadable } = await this.store.scan();
    const levels = Object.fromEntries(LEVELS.map(level => [level, 0])) as Record<Level, number>;
    for (const note of notes) levels[note.sensitivity]++;
    const unreadableLabels = notes.filter(note => !classify(note.content).readable).map(note => note.path).sort();
    return { levels, unreadableLabels, unreadableFiles: unreadable.sort() };
  }
}
