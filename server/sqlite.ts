/** Incremental metadata storage. Never pass letter text, titles or stationery here. */
import type { DatabaseSync as SQLiteDatabase, StatementSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
// Vite 5's old builtin allowlist predates node:sqlite; resolve the native module at runtime.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

export const TABLES = ['bots', 'letters', 'replies', 'seedsUsed', 'notes', 'noteReceipts', 'metadata'] as const;
export type Table = typeof TABLES[number];
export type Changes = Map<Table, Map<string, unknown | undefined>>;
export interface StorageMetrics {
  /** bytesSerialized counts committed row JSON, excluding comparison snapshots and SQLite/WAL overhead. */
  commits: number; failures: number; rowsWritten: number; bytesSerialized: number;
  lastCommitMs: number; p50Ms: number; p95Ms: number; p99Ms: number; cleanupPending: boolean;
  lastFailure: string | null;
}
const APP_ID = 0x424f544c;
const VERSION = 5;

export class StorageError extends Error {
  constructor(message = '本机存储未完成；请稍后重试。', cause?:unknown) { super(message,{cause}); this.name = 'StorageError'; }
}

export function isSQLite(file: string): boolean {
  const fd = openSync(file, 'r');
  try { const header = Buffer.alloc(16); readSync(fd, header, 0, 16, 0); return header.toString() === 'SQLite format 3\0'; }
  finally { closeSync(fd); }
}

function patched(version: string): boolean {
  const [a, b, c] = version.split('.').map(Number);
  return a > 3 || a === 3 && (b > 51 || b === 51 && c >= 3 || b === 50 && c >= 7 || b === 44 && c >= 6);
}

/** A single writer also owns the volatile sea. A second writer must never start its own copy. */
function claim(file: string): () => void {
  const lock = file + '.writer.lock';
  const tryClaim = () => {
    const fd = openSync(lock, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify({ pid: process.pid }) + '\n'); } finally { closeSync(fd); }
    return () => { unlinkSync(lock); };
  };
  try { return tryClaim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let pid: number;
    try { pid = JSON.parse(readFileSync(lock, 'utf8')).pid; } catch { throw new StorageError('写入锁损坏，请人工检查；未启动第二个海边。'); }
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new StorageError('写入锁无效，请人工检查。');
    try { process.kill(pid, 0); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw new StorageError('无法核实已有写进程。');
      unlinkSync(lock);
      return tryClaim();
    }
    throw new StorageError('同一数据库已有海边写进程，请勿多开。');
  }
}

export class SQLiteStore {
  private sql!: SQLiteDatabase;
  private release?: () => void;
  private writes = new Map<Table, StatementSync>();
  private deletes = new Map<Table, StatementSync>();
  private samples: number[] = [];
  private metrics: StorageMetrics = { commits: 0, failures: 0, rowsWritten: 0, bytesSerialized: 0,
    lastCommitMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, cleanupPending: false, lastFailure:null };
  readonly file: string;
  constructor(file: string, readOnly = false) {
    this.file = file;
    const existed = existsSync(file);
    if (readOnly && !existed) throw new StorageError('数据文件不存在。');
    if (existed && (!statSync(file).size || !isSQLite(file))) throw new StorageError('不是有效的 SQLite 海边数据库，请先执行 migrate；源文件未更改。');
    if (!readOnly) { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); this.release = claim(file); }
    try {
      this.sql = new DatabaseSync(file, { readOnly });
      const version = String(this.sql.prepare('SELECT sqlite_version() AS v').all()[0]!.v);
      if (!patched(version)) throw new StorageError('SQLite 版本尚未包含 WAL-reset 修复，请升级 Node.js。');
      this.sql.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=100;');
      if (!existed) {
        this.sql.exec('BEGIN IMMEDIATE;');
        try {
          for (const table of TABLES) this.sql.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))) STRICT;`);
          this.sql.exec("CREATE UNIQUE INDEX bots_token ON bots(json_extract(data,'$.tokenHash')); CREATE UNIQUE INDEX replies_letter ON replies(json_extract(data,'$.letterId'));");
          this.sql.exec(`PRAGMA application_id=${APP_ID}; PRAGMA user_version=${VERSION}; COMMIT;`);
        } catch (e) { this.sql.exec('ROLLBACK'); throw e; }
        chmodSync(file, 0o600);
      }
      const schema=this.sql.prepare('PRAGMA user_version').all()[0]!.user_version;
      if (this.sql.prepare('PRAGMA application_id').all()[0]!.application_id !== APP_ID ||
          schema !== VERSION && schema !== 4)
        throw new StorageError('数据库来源或格式版本不支持，未按空库运行。');
      for (const table of TABLES) this.sql.prepare(`SELECT id,data FROM ${table} LIMIT 0`).all();
      if (!readOnly) {
        const mode = this.sql.prepare('PRAGMA journal_mode=WAL').all()[0]!.journal_mode;
        if (mode !== 'wal') throw new StorageError('此文件系统不支持 WAL。');
        this.sql.exec('PRAGMA synchronous=FULL; PRAGMA secure_delete=ON; PRAGMA wal_autocheckpoint=1000;');
        for (const table of TABLES) {
          this.writes.set(table, this.sql.prepare(`INSERT INTO ${table}(id,data) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`));
          this.deletes.set(table, this.sql.prepare(`DELETE FROM ${table} WHERE id=?`));
        }
        if (this.sql.prepare('PRAGMA quick_check').all()[0]!.quick_check !== 'ok') throw new StorageError('数据库完整性检查失败。');
        this.metrics.cleanupPending = true;
        this.cleanDeletedText();
      }
      if(readOnly && this.sql.prepare('PRAGMA quick_check').all()[0]!.quick_check!=='ok')throw new StorageError('数据库完整性检查失败。');
    } catch (e) { this.sql?.close(); this.release?.(); this.release = undefined; throw e; }
  }

  snapshot(includeNotes: boolean): Record<Table, unknown[]> {
    const result = Object.fromEntries(TABLES.map(t => [t, []])) as unknown as Record<Table, unknown[]>;
    this.sql.exec('BEGIN');
    try {
      for (const table of TABLES) {
        if (table === 'notes' && !includeNotes) continue;
        result[table] = this.sql.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all().map(row => JSON.parse(String(row.data)));
      }
      this.sql.exec('COMMIT');
      return result;
    } catch (e) { this.sql.exec('ROLLBACK'); throw e; }
  }

  commit(changes: Changes): void {
    const count = [...changes.values()].reduce((n, rows) => n + rows.size, 0);
    if (!count) return;
    const started = performance.now();
    let bytes = 0;
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      // Upgrade with a validated write, before any private relationship can be committed.
      if(this.sql.prepare('PRAGMA user_version').get()?.user_version===4)this.sql.exec(`PRAGMA user_version=${VERSION}`);
      for (const [table, rows] of changes) for (const [id, row] of rows) {
        if (row === undefined) this.deletes.get(table)!.run(id);
        else { const text = JSON.stringify(row); bytes += Buffer.byteLength(text); this.writes.get(table)!.run(id, text); }
      }
      this.sql.exec('COMMIT');
    } catch (e) { this.sql.exec('ROLLBACK'); throw e; }
    this.metrics.commits++;
    this.metrics.rowsWritten += count;
    this.metrics.bytesSerialized += bytes;
    this.metrics.lastCommitMs = performance.now() - started;
    this.samples.push(this.metrics.lastCommitMs);
    if (this.samples.length > 512) this.samples.shift();
    if ([...(changes.get('notes')?.values() ?? [])].some(row => row === undefined)) this.metrics.cleanupPending = true;
  }

  failure(error:unknown): void {
    this.metrics.failures++;
    const reason=error instanceof StorageError && error.cause?error.cause:error;
    const code=(reason as {errcode?:number})?.errcode;
    this.metrics.lastFailure=({5:'SQLITE_BUSY',6:'SQLITE_LOCKED',8:'SQLITE_READONLY',10:'SQLITE_IOERR',11:'SQLITE_CORRUPT',13:'SQLITE_FULL'} as Record<number,string>)[(code??0)&255] ?? (this.metrics.cleanupPending?'CLEANUP_PENDING':'OTHER');
  }
  cleanDeletedText(): void {
    if (!this.metrics.cleanupPending) return;
    const row = this.sql.prepare('PRAGMA wal_checkpoint(TRUNCATE)').all()[0]!;
    if (row.busy !== 0) throw new StorageError('纸条已移除，但存储清理尚未完成，请稍后确认。');
    this.metrics.cleanupPending = false;
  }
  stats(): StorageMetrics {
    const values = [...this.samples].sort((a, b) => a - b);
    const p = (n: number) => values.length ? values[Math.min(values.length - 1, Math.ceil(values.length * n) - 1)] : 0;
    return { ...this.metrics, p50Ms: p(.5), p95Ms: p(.95), p99Ms: p(.99) };
  }
  close(): void { try { this.sql.close(); } finally { this.release?.(); this.release = undefined; } }
}
