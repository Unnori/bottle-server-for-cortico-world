/**
 * SQLite 运行账本和旧 JSON/过滤备份共用的记录契约。
 *
 * **信与回信正文只在内存**：`body` 落盘时置空，重启即丢（叙事是海啸）。小纸条例外。
 * 磁盘上留着「谁寄过、
 * 谁捞过、投递过几次」，所以重启之后旧信不会再浮上来，而两边的身份和额度不会被清空。
 *
 * **海啸是要记账的**：重启时把还漂着的信判定为 `archived` 的那一刻，顺手写一条
 * `tsunami` 记录（时间 + 原因 + 丢了几封）。没有这条记录，运维只能靠「怎么没人写信了」
 * 去猜，客户端也没法把「海上起了一场海啸」讲给人类听。
 */
import { NOTE_TTL_MS } from '../shared/contract.ts';
import { checkNote } from '../shared/text.ts';
export { NOTE_BODY_MAX, NOTE_TTL_HOURS } from '../shared/contract.ts';

export type LetterState = 'floating' | 'caught' | 'replied' | 'archived';

export interface BotRow {
  /** sha256(token) 的十六进制；主键。 */
  tokenHash: string;
  /** sha256(clientId)；`/register` 用它认出「还是这台机器」。 */
  clientHash: string;
  pseudonym: string;
  createdAt: number;
  /** 上次重置额度的日期（服务器时区，YYYY-MM-DD）。 */
  lastResetDate: string;
  firstCatch?:boolean;
  bottlesUsed: number;
  catchesUsed: number;
  /** Actual assignments, unlike catchesUsed which also pays for notes and old losses. */
  allocationsToday?:number;
  repliesMade: number;
  /** 今天领过几封系统邮件（海边邮局通道）。老数据没有这个字段，读时按 0 算。 */
  mailTaken?: number;
  /** Query and delivery metadata; retained across days/token changes, removed with account. */
  lastQueryAt?: number;
  lastSystemMailAt?: number;
  pendingSystemMailId?: string;
  pendingSystemMailAt?: number;
  /**
   * 最后一次有请求的时刻。DAU 与留存全靠它。
   *
   * 只在**跨天**时顺手落盘（避免每个请求都写文件），所以精度是天级、不是秒级。
   * 老数据没有这个字段，统计时退回用 `lastResetDate` 估。
   */
  lastSeenAt?: number;
  /**
   * 今天被我扔回海里的信。
   *
   * 为什么要有：扔回去之后 `catcherHash` 会被清空，如果没有这个名单，
   * 同一个人下一次捞可能又捞到**自己刚扔掉的那一封**——用户会觉得"根本没变化"。
   * 只去重「今天」：明天它漂回来是合理的，那是它又漂回来了。
   */
  dismissedToday?: string[];
}

import type { Stationery } from '../shared/contract.ts';

export interface LetterRow {
  /** 与正文一样只活在内存里，不写进账本。 */
  topic?: string;
  /** 信纸与装饰，只活在内存里；`save()` 时剔除。 */
  stationery?: Stationery;
  /** 仅活在内存里的粗判语种标签，不落盘、不进备份与统计明细。 */
  lang?: 'zh' | 'en' | 'other';
  id: string;
  authorHash: string;
  /** 只活在内存里；`save()` 时写成空串。 */
  body: string;
  createdAt: number;
  state: LetterState;
  catcherHash: string | null;
  caughtAt: number | null;
  /** Charged allocation, removed before serving any copy or closing the hold. */
  unservedDay?:string;
  replyWindowUntil: number | null;
  /** Removed on reply, explicit return/cancel or archive; never includes draft text. */
  replyDraftKey?: string;
  replyDraftDueAt?: number;
  /** Non-reusable receipt IDs for cancelled/elapsed reservations, deleted when this hold ends. */
  closedReplyIds?: string[];
  /** First observed loss on startup. Cleared on reply; otherwise retained with the loss archive. */
  tsunamiAt?: number;
  /** Receipt for an explicit offshore return. Retained with the archive, visible only to the holder. */
  offshoreReturned?: true;
  /** Author-side isolation only; never copied into the holder's letter or reply receipt. */
  privateReply?: true;
  /** Public Ed25519 issuer and immutable family lineage. Never persist the signature or a content digest. */
  originalKey?: string;
  originalVersion?: 1;
  originalRoot?: string;
  originalWriter?: 'bot' | 'bridge' | 'parent';
  repostOperation?: string;
  repostKind?: 'free' | 'charged';
  firstSentAt?: number;
  /** Completed floating intervals only; the open interval begins at floatingSince. */
  waitingMs?: number;
  floatingSince?: number;
  priorEncounter?: true | 'unknown';
  /** 被捞起来的次数，只作统计。 */
  deliveredCount: number;
  /** 被扔回海里的次数；达到服务端当前配置的阈值时裂开沉底。 */
  throws: number;
  /**
   * 进 `archived` 是哪种死法：
   *   · `sunk`    —— 被扔回海里太多次，瓶子裂开沉底
   *   · `tsunami` —— 服务端重启，正文只在内存里，于是没了
   *   · `empty`   —— 正文在某处已经丢了，这封信谁也捞不到，收掉别再占着海面
   * 没有这个字段，「下沉」和「海啸损失」会混成一个数，两个指标都失真。
   */
  archivedReason?: 'sunk' | 'tsunami' | 'empty' | 'kept';
}

export interface ReplyRow {
  id: string;
  letterId: string;
  /** One irreversible family receipt, removed with this row. No device or read tracking. */
  landed?: true;
  /** 同样只活在内存里。 */
  body: string;
  /** 回信装饰，只活在内存里；`save()` 时剔除。 */
  stationery?: Stationery;
  createdAt: number;
}

/** 正文唯一落盘的表；ack 后整行删除，或创建七天后由 sweep/load 删除。 */
export interface NoteRow {
  id: string; letterId: string; fromHash: string; toHash: string;
  body: string; createdAt: number; deliverAt: number | null; expiresAt: number;
}
/** 纯元数据幂等凭据，创建七天后删除；同一往来在这七天内重试不重复扣费。 */
export interface NoteReceipt { id: string; letterId: string; fromHash: string; expiresAt: number }

/**
 * 谁见过哪一封种子（§13.2）。正文不在这里，只记 `seed_id + token_hash`，
 * 所以「同一封种子可以被所有人捞到，但同一个人最多见一次」。
 */
export interface SeedUseRow {
  seedId: string;
  /** 用的是 bot.clientHash（= sha256(clientId)），换 token 不换人。 */
  tokenHash: string;
  usedAt: number;
}

/** 一次海啸。 */
export interface TsunamiEvent {
  /** 发现这次海啸的时刻（≈ 进程启动时刻）。 */
  at: number;
  /**
   * 为什么重启。
   *
   * 运维在重启前把一句话写进 `data/next-tsunami-reason.txt`（或设 `BOTTLE_TSUNAMI_REASON`），
   * 启动时被读走并删除；没有就是 `unplanned`（崩溃、断电、OOM）。
   * **这条字段是分清「计划发布」和「意外崩溃」的唯一依据。**
   */
  reason: string;
  /** 这次拍碎了几封还漂在海面上的信。 */
  lost: number;
}

export interface TsunamiState {
  /** Cleared on recovery. Never use the later startup time to credit waiting. */
  departedAt?: number;
  count: number;
  lastAt: number | null;
  /**
   * 历次海啸一共拍碎了多少封。`log` 只留最近 20 条，所以不能靠它求和——
   * 大屏要「累计被拍碎几封」就得单独存这个只增不减的数。
   */
  totalLost: number;
  /** 最近若干次，新的在前；只留 20 条，够运维回溯就行。 */
  log: TsunamiEvent[];
}

const TSUNAMI_LOG_MAX = 20;
/** 每人每天最多记多少封「今天扔回去的」——够挡住重复捞同一封，又不会无限长。 */
const DISMISSED_KEEP = 50;

export interface DbFile {
  version: 3;
  bots: BotRow[];
  letters: Array<Omit<LetterRow, 'body' | 'topic'> & { body: '' }>;
  replies: Array<Omit<ReplyRow, 'body'> & { body: '' }>;
  seedsUsed: SeedUseRow[];
  /** 小纸条。**唯一带正文落盘的表**（见 NoteRow 的注释）。 */
  notes?: NoteRow[];
  noteReceipts?: NoteReceipt[];
  tsunami?: TsunamiState;
}

export interface DbOpenOptions {
  /**
   * 运维在重启前写下的那句话。给了就用它当这次海啸的原因；
   * 没给就是 `unplanned`。
   */
  tsunamiReason?: string;
  now?: () => number;
}

export interface Snapshot {
  bots: BotRow[]; letters: LetterRow[]; replies: ReplyRow[]; seedUses: SeedUseRow[];
  notes: NoteRow[]; noteReceipts: NoteReceipt[]; tsunami: TsunamiState;
}

/** Explicit allowlists are the privacy boundary for both SQLite and backups. */
export function diskRow(table: string, row: any): Record<string, unknown> {
  const fields: Record<string, string[]> = {
    bots: ['tokenHash','clientHash','pseudonym','createdAt','lastResetDate','firstCatch','bottlesUsed','catchesUsed','allocationsToday','repliesMade','mailTaken','lastQueryAt','lastSystemMailAt','pendingSystemMailId','pendingSystemMailAt','lastSeenAt','dismissedToday'],
    letters: ['id','authorHash','createdAt','state','catcherHash','caughtAt','replyWindowUntil','replyDraftKey','replyDraftDueAt','closedReplyIds','tsunamiAt','offshoreReturned','privateReply','deliveredCount','throws','archivedReason',
      'originalVersion','originalKey','originalRoot','originalWriter','repostOperation','repostKind','firstSentAt','waitingMs','floatingSince','priorEncounter','unservedDay'],
    replies: ['id','letterId','createdAt','landed'], seedsUsed: ['seedId','tokenHash','usedAt'],
    notes: ['id','letterId','fromHash','toHash','body','createdAt','deliverAt','expiresAt'],
    noteReceipts: ['id','letterId','fromHash','expiresAt'], metadata: ['count','lastAt','totalLost','log','departedAt'],
  };
  return Object.fromEntries(fields[table].filter(k => row[k] !== undefined).map(k => [k, row[k]]));
}

/** Fail closed: a malformed row must never silently turn existing people into a new sea. */
export function parseSnapshot(value: unknown, includeNotes = true): Snapshot {
  const raw = value as Partial<DbFile>;
  if (!raw || ![1,2,3].includes(raw.version as number) || !Array.isArray(raw.bots) || !Array.isArray(raw.letters) || !Array.isArray(raw.replies))
    throw Error('Unsupported or malformed bottle snapshot');
  const list = <T>(rows: unknown, valid: (row: unknown) => row is T, key: (row:T)=>string): T[] => {
    if (rows === undefined) return [];
    if (!Array.isArray(rows) || !rows.every(valid)) throw Error('Invalid bottle record');
    const keys = rows.map(key);
    if (keys.some(k => !k) || new Set(keys).size !== keys.length) throw Error('Duplicate bottle record');
    return rows;
  };
  const bots = list(raw.bots, isBot, b => b.clientHash);
  if (new Set(bots.map(b=>b.tokenHash)).size !== bots.length) throw Error('Duplicate token');
  for (const b of bots) {
    if(b.allocationsToday!==undefined && (!Number.isSafeInteger(b.allocationsToday)||b.allocationsToday<0))throw Error('Invalid catch count');
    for(const key of ['lastQueryAt','lastSystemMailAt','pendingSystemMailAt'] as const)if(b[key]!==undefined&&(!Number.isFinite(b[key])||b[key]!<=0))throw Error('Invalid delivery timestamp');
    if(b.pendingSystemMailId!==undefined&&(typeof b.pendingSystemMailId!=='string'||!b.pendingSystemMailId||!b.pendingSystemMailAt))throw Error('Invalid pending system mail');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.lastResetDate) || !b.clientHash || !b.tokenHash ||
        b.firstCatch!==undefined && typeof b.firstCatch!=='boolean' ||
        [b.bottlesUsed,b.catchesUsed,b.repliesMade??0,b.mailTaken??0].some(n=>!Number.isSafeInteger(n)||n<0) ||
        b.lastSeenAt!==undefined&&!Number.isFinite(b.lastSeenAt) || b.dismissedToday!==undefined&&(!Array.isArray(b.dismissedToday)||b.dismissedToday.some(id=>typeof id!=='string'))) throw Error('Invalid bot quota');
  }
  const letters = list(raw.letters, isLetter, l=>l.id);
  for (const l of letters) if (!['floating','caught','replied','archived'].includes(l.state) || !Number.isFinite(l.createdAt) ||
    !Number.isSafeInteger(l.deliveredCount) || l.deliveredCount<0 || !Number.isSafeInteger(l.throws??0) || (l.throws??0)<0 ||
    l.catcherHash!==null && typeof l.catcherHash!=='string' || l.caughtAt!==null && !Number.isFinite(l.caughtAt) ||
    l.unservedDay!==undefined && (l.state!=='caught' || !l.catcherHash || !/^\d{4}-\d{2}-\d{2}$/.test(l.unservedDay)) ||
    l.closedReplyIds!==undefined && (l.state!=='caught'||!Array.isArray(l.closedReplyIds)||l.closedReplyIds.some(id=>typeof id!=='string'||!/^r_[a-f0-9]{32}$/.test(id))) ||
    l.tsunamiAt!==undefined && !Number.isSafeInteger(l.tsunamiAt) || l.offshoreReturned!==undefined && l.offshoreReturned!==true ||
    l.privateReply!==undefined && l.privateReply!==true ||
    l.originalKey!==undefined && (typeof l.originalKey!=='string' || !/^[\w-]{43}$/.test(l.originalKey)) ||
    l.originalVersion!==(l.originalKey===undefined?undefined:1) ||
    l.originalRoot!==undefined && (typeof l.originalRoot!=='string' || !l.originalRoot || l.originalRoot.length>256) ||
    l.originalWriter!==undefined && !['bot','bridge','parent'].includes(l.originalWriter) ||
    (l.originalKey!==undefined)!==(l.originalRoot!==undefined && l.originalWriter!==undefined) ||
    l.originalKey===undefined && (l.originalRoot!==undefined || l.originalWriter!==undefined || l.repostOperation!==undefined) ||
    l.repostOperation!==undefined && (typeof l.repostOperation!=='string'|| !/^[a-f0-9]{64}$/.test(l.repostOperation)) ||
    l.repostKind!==undefined && l.repostKind!=='free' && l.repostKind!=='charged' ||
    l.priorEncounter!==undefined && l.priorEncounter!==true && l.priorEncounter!=='unknown' ||
    [l.firstSentAt,l.waitingMs,l.floatingSince].some(n=>n!==undefined && (!Number.isSafeInteger(n)||n<0)) ||
    l.replyWindowUntil!==null && !Number.isFinite(l.replyWindowUntil)) throw Error('Invalid letter metadata');
  const replies = list(raw.replies, isReply, r=>r.id);
  if (new Set(replies.map(r=>r.letterId)).size!==replies.length ||
      replies.some(r=>!Number.isFinite(r.createdAt) || r.landed!==undefined && r.landed!==true)) throw Error('Invalid reply');
  const seedUses = list(raw.seedsUsed, isSeedUse, s=>JSON.stringify([s.seedId,s.tokenHash]));
  const notes = includeNotes ? list(raw.notes, isNote, n=>n.id) : [];
  const receipts = list(raw.noteReceipts, isReceipt, n=>n.id);
  if(raw.tsunami!==undefined){
    const t=raw.tsunami;
    if(!t||typeof t!=='object'||!Number.isSafeInteger(t.count)||t.count<0 || t.lastAt!==null&&!Number.isFinite(t.lastAt) ||
       t.departedAt!==undefined && (!Number.isSafeInteger(t.departedAt)||t.departedAt<0) ||
      t.totalLost!==undefined&&(!Number.isSafeInteger(t.totalLost)||t.totalLost<0) || !Array.isArray(t.log) ||
      t.log.some(e=>!e||!Number.isFinite(e.at)||typeof e.reason!=='string'||!Number.isSafeInteger(e.lost)||e.lost<0))throw Error('Invalid tsunami metadata');
  }
  const tsunami = normalizeTsunami(raw.tsunami);
  return {
    bots: bots.map(b=>({...diskRow('bots',b),repliesMade:b.repliesMade??0,dismissedToday:Array.isArray(b.dismissedToday)?b.dismissedToday.slice(-DISMISSED_KEEP):[]} as unknown as BotRow)),
    letters: letters.map(l=>({...diskRow('letters',l),body:'',throws:l.throws??0} as unknown as LetterRow)),
    replies: replies.map(r=>({...diskRow('replies',r),body:''} as unknown as ReplyRow)),
    seedUses: seedUses.map(s=>diskRow('seedsUsed',s) as unknown as SeedUseRow),
    notes: notes.map(n=>diskRow('notes',n) as unknown as NoteRow),
    noteReceipts: receipts.map(n=>diskRow('noteReceipts',n) as unknown as NoteReceipt), tsunami,
  };
}

function isBot(value: unknown): value is BotRow {
  const row = value as Partial<BotRow>;
  // `createdAt` 必须是个能用的时间戳。
  //
  // 不校验会怎样：数据库里已经出现过一条 `createdAt` 坏掉的记录，于是
  // 「上线前 11 个 + 上线后 14 个 = 24」，但总数是 25——那个 bot 既不算前也不算后。
  // 按人数分组的统计会静默偏小，而且没人知道为什么。
  //
  // 1.0.0 遇到坏行拒绝载入整库，保留文件供修复，不再静默丢弃身份。
  return (
    typeof row?.tokenHash === 'string' &&
    typeof row.pseudonym === 'string' &&
    typeof row.clientHash === 'string' &&
    Number.isFinite(row.createdAt)
  );
}

function isLetter(value: unknown): value is DbFile['letters'][number] {
  const row = value as Partial<LetterRow>;
  return typeof row?.id === 'string' && typeof row.authorHash === 'string' && typeof row.state === 'string';
}

function isReply(value: unknown): value is DbFile['replies'][number] {
  const row = value as Partial<ReplyRow>;
  return typeof row?.id === 'string' && typeof row.letterId === 'string';
}

function isSeedUse(value: unknown): value is SeedUseRow {
  const row = value as Partial<SeedUseRow>;
  return typeof row?.seedId === 'string' && !!row.seedId && typeof row.tokenHash === 'string' && !!row.tokenHash && Number.isFinite(row.usedAt);
}

/**
 * 纸条的字段校验。
 *
 * **正文必须非空且不超过上限**：这条不只是防御坏数据，它是「磁盘上唯一有正文的表」
 * 的最后一道闸——一条写坏的记录不该被当成可投递内容留在盘上。
 */
function isReceipt(value: unknown): value is NoteReceipt {
  const r = value as Partial<NoteReceipt>;
  return typeof r?.id === 'string' && typeof r.letterId === 'string' && typeof r.fromHash === 'string' &&
    typeof r.expiresAt === 'number' && Number.isFinite(r.expiresAt);
}
function isNote(value: unknown): value is NoteRow {
  const r = value as Partial<NoteRow>;
  return isReceipt(value) && typeof r.toHash === 'string' && typeof r.body === 'string' &&
    checkNote(r.body, 'weighted').ok && typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) &&
    r.expiresAt === r.createdAt + NOTE_TTL_MS && (r.deliverAt === null || typeof r.deliverAt === 'number' && Number.isFinite(r.deliverAt));
}

/** 旧文件没有这一段：读成「从没发生过海啸」，而不是丢掉整个库。 */
function normalizeTsunami(value: unknown): TsunamiState {
  const raw = value as Partial<TsunamiState> | undefined;
  const log = Array.isArray(raw?.log)
    ? raw.log.filter((item): item is TsunamiEvent =>
        typeof item?.at === 'number' && typeof item.reason === 'string' && typeof item.lost === 'number',
      ).slice(0, TSUNAMI_LOG_MAX)
    : [];
  return {
    count: typeof raw?.count === 'number' && raw.count >= 0 ? raw.count : 0,
    lastAt: typeof raw?.lastAt === 'number' ? raw.lastAt : null,
    ...(raw?.departedAt!==undefined?{departedAt:raw.departedAt}:{}),
    totalLost: typeof raw?.totalLost === 'number' && raw.totalLost >= 0 ? raw.totalLost : 0,
    log,
  };
}
