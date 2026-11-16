import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { Db, parseSnapshot } from '../server/db.ts';
import { sha256 } from '../server/app.ts';
import { migrateDatabase, snapshotForBackup } from '../server/storage-cli.ts';
import { NOTE_TTL_MS } from '../shared/contract.ts';

const directories: string[] = [];
const at = Date.now();
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    expect(resolve(directory).startsWith(resolve(tmpdir()) + sep + 'bottle-migration-audit-')).toBe(true);
    rmSync(directory, { recursive: true, force: true });
  }
});
function location() {
  const directory = mkdtempSync(join(tmpdir(), 'bottle-migration-audit-'));
  directories.push(directory);
  return { directory, source: join(directory, 'bottle.json'), target: join(directory, 'bottle.sqlite') };
}
function bot(i: number) {
  return { clientHash: sha256('migration-user-' + i), tokenHash: sha256('migration-token-' + i), pseudonym: 'synthetic ' + i,
    createdAt: at - 86_400_000, lastResetDate: '2026-11-14', bottlesUsed: i % 5, catchesUsed: i % 7, repliesMade: i % 3,
    mailTaken: i % 2, lastSeenAt: at, dismissedToday: ['l_' + (i % 100)] };
}

describe('legacy migration acceptance', () => {
  it.each([1, 2, 3])('accepts legacy version %i without changing its source or credentials', version => {
    const { source, target } = location();
    const oldBot: any = bot(version);
    delete oldBot.repliesMade; delete oldBot.dismissedToday;
    const bytes = JSON.stringify({ version, bots: [oldBot], letters: [], replies: [] });
    writeFileSync(source, bytes);
    expect(migrateDatabase(source, target)).toMatchObject({ bots: 1, letters: 0, replies: 0, notes: 0 });
    const restored = Db.readRaw(target, true).bots[0];
    expect(restored).toMatchObject({ clientHash: oldBot.clientHash, tokenHash: oldBot.tokenHash, bottlesUsed: oldBot.bottlesUsed,
      catchesUsed: oldBot.catchesUsed, repliesMade: 0, dismissedToday: [] });
    expect(readFileSync(source, 'utf8')).toBe(bytes);
  });

  it('round-trips every metadata table at the observed production scale using synthetic records', () => {
    const { source, target } = location();
    const bots = Array.from({ length: 878 }, (_, i) => bot(i));
    const letters = Array.from({ length: 3227 }, (_, i) => ({ id: 'l_' + i, authorHash: bots[i % bots.length].clientHash,
      body: '', createdAt: at, state: i < 2915 ? 'replied' : i % 2 ? 'caught' : 'floating',
      catcherHash: i < 2915 || i % 2 ? bots[(i + 1) % bots.length].clientHash : null,
      caughtAt: i < 2915 || i % 2 ? at : null, replyWindowUntil: i >= 2915 && i % 2 ? at + 86_400_000 : null,
      deliveredCount: 1, throws: i % 3,
      ...(i === 3001 ? { replyDraftKey: 'pending-draft', replyDraftDueAt: at + 12 * 3_600_000 } : {}) }));
    const replies = Array.from({ length: 2915 }, (_, i) => ({ id: 'r_' + i, letterId: 'l_' + i, body: '', createdAt: at }));
    const seedsUsed = Array.from({ length: 17765 }, (_, i) => ({ seedId: 'seed_' + i, tokenHash: bots[i % bots.length].clientHash, usedAt: at }));
    const noteReceipts = Array.from({ length: 272 }, (_, i) => ({ id: 'n_' + i, letterId: 'l_' + i,
      fromHash: bots[i % bots.length].clientHash, expiresAt: at + NOTE_TTL_MS }));
    const notes = noteReceipts.slice(0, 45).map((receipt, i) => ({ ...receipt, toHash: bots[(i + 1) % bots.length].clientHash,
      body: 'Synthetic paper.', createdAt: at, deliverAt: i % 2 ? at : null }));
    const original = JSON.stringify({ version: 3, bots, letters, replies, seedsUsed, notes, noteReceipts,
      tsunami: { count: 2, lastAt: at, totalLost: 3, log: [{ at, reason: 'synthetic', lost: 3 }] } }, null, 2);
    writeFileSync(source, original);
    const expected = parseSnapshot(JSON.parse(original));
    expect(Buffer.byteLength(original)).toBeGreaterThan(4_000_000);
    expect(migrateDatabase(source, target)).toEqual({ bots: 878, letters: 3227, replies: 2915, notes: 45 });
    const restored = Db.readRaw(target, true);
    expect(snapshotForBackup(restored)).toEqual(snapshotForBackup(expected));
    expect(restored.notes).toEqual(expected.notes);
    expect(restored.seedUses).toHaveLength(17765);
    expect(restored.noteReceipts).toHaveLength(272);
    expect(restored.letters.find(letter => letter.id === 'l_3001')).toMatchObject({ replyDraftKey: 'pending-draft' });
    expect(readFileSync(source, 'utf8')).toBe(original);
    expect(() => migrateDatabase(source, target)).toThrow();
    expect(snapshotForBackup(Db.readRaw(target, true))).toEqual(snapshotForBackup(expected));
  });

  it('cleans an unpublished database after a failure following import, retaining the source for retry', () => {
    const { directory, source, target } = location();
    const original = JSON.stringify({ version: 3, bots: [bot(0)], letters: [], replies: [] });
    writeFileSync(source, original);
    const importSnapshot = Db.prototype.importSnapshot;
    const fault = vi.spyOn(Db.prototype, 'importSnapshot').mockImplementation(function (this: Db, snapshot) {
      importSnapshot.call(this, snapshot);
      throw new Error('Synthetic failure after import, before publication');
    });
    expect(() => migrateDatabase(source, target)).toThrow('Synthetic failure');
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(directory)).toEqual(['bottle.json']);
    expect(readFileSync(source, 'utf8')).toBe(original);
    fault.mockRestore();
    expect(migrateDatabase(source, target).bots).toBe(1);
  });
});
