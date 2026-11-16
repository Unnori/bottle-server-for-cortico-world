/**
 * 服务端的路由。全部是纯函数式的请求/响应，HTTP 适配在 `main.ts` 里，
 * 所以测试不用起 socket。
 *
 * 一条贯穿全文件的规矩：**请求体里的 time / count 一律不看**，所有判定都读服务端的时钟与计数。
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  MAX_THROWS,
  NOTE_BODY_MAX,
  NOTE_TTL_MS,
  REPLY_AUTO_SEND_MS,
  type CatchRes,
  type DeadLetter,
  type DismissRes,
  type ErrorCode,
  type MailboxItem,
  type NoteRes,
  type Quota,
  type ReceivedNote,
  type TideOutRes,
} from '../shared/contract.ts';
import { checkBody, checkNote, checkTitle } from '../shared/text.ts';
import { checkStationery } from '../shared/stationery.ts';
import { seaStateAt } from '../shared/tide.ts';
import { dayStartMs, seedDayPlan, slotsArrived } from '../shared/seedSlots.ts';
import { StorageError, type Db, type BotRow, type LetterRow } from './db.ts';
import { replyProtectionUntil } from './deadlines.ts';
import { computeQuota, resetDaily, rulesFromEnv, DEFAULT_RULES, type QuotaRules } from './quota.ts';
import { SEED_FROM, type SeedLetter, type SeedStore } from './seeds.ts';
import { makeTuningReader, type Tuning, type TuningReader } from './tuning.ts';

const HOUR = 3_600_000;

export interface ApiRequest {
  method: string;
  /** 只有路径，不含查询串。 */
  path: string;
  token?: string;
  ip: string;
  body?: unknown;
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

export interface ApiOptions {
  rules?: QuotaRules;
  /** 服务器时区；`lastResetDate` 按它算。 */
  timeZone?: string;
  now?: () => number;
  random?: () => number;
  newToken?: () => string;
  newId?: (prefix: string) => string;
  newPseudonym?: () => string;
  /** 同一个 IP 每小时最多新建几个号（§2 的替代闸门）。 */
  ipLimit?: number;
  ipWindowMs?: number;
  /** 海边邮局的种子库；不传就是完全没有种子，行为与旧版一致。 */
  seeds?: SeedStore;
  /** 每人一辈子最多捞到几封种子（§13.4，默认 2）。只在 `seedChannel: 'catch'` 时生效。 */
  seedsPerUserMax?: number;
  /**
   * 种子走哪条通道：
   *   · `mail`（现行）：独立系统邮件，**不占捞取额度**，每天限几封
   *   · `catch`（旧）：捞瓶子时兜底补位，占额度
   */
  seedChannel?: 'mail' | 'catch';
  /** 可热载的运行参数（每天几封、全服去重开不开）；不传就读环境变量/内置默认值。 */
  tuning?: TuningReader;
  /** `/health` 要报 uptime；缺省取创建这一刻。 */
  startedAt?: number;
}

export interface Api {
  handle(req: ApiRequest): ApiResponse;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** 服务器时区里的 YYYY-MM-DD。`en-CA` 正好是这个形状。 */
const dayFormatters=new Map<string,Intl.DateTimeFormat|null>();
export function dayIn(timeZone: string, at: number): string {
  try {
    if(!dayFormatters.has(timeZone)){
      if(dayFormatters.size>=32)dayFormatters.delete(dayFormatters.keys().next().value!);
      try{dayFormatters.set(timeZone,new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}));}
      catch{dayFormatters.set(timeZone,null);}
    }
    return dayFormatters.get(timeZone)?.format(new Date(at))??new Date(at).toISOString().slice(0,10);
  } catch {
    return new Date(at).toISOString().slice(0, 10);
  }
}

/**
 * 化名词库（栖潮海世界观）。
 *
 * 命名格式：`形容词 + 名词 + #四位数字`，例如 `漏雨试航员#4857`、`千灯旅人#7218`。
 *
 * 四条约定：
 *   1. **词性要对**：前面是修饰（地名 / 天气 / 材质 / 状态），后面是身份或物件。
 *      任意两两组合都要能读通——这是随机组合的硬约束，不能只挑好看的搭配。
 *   2. **只加不改**：已有玩家已经顶着某个化名了，删词不会改他们的名字，
 *      但会让「新玩家」的词感漂移。所以扩充时只往后加，不动前面的。
 *   3. **不碰身份**：AI 不冒充真人，所以这里只取地名、天气、物件、职业，
 *      **不取角色名**（简伯、阿衡、小满…）——那是具体的居民，不能被随机分配。
 *   4. **两库不重词**：同一个词同时出现在两边会拼出「潮签潮签」这种。
 *      `tests/pseudonym.test.ts` 会守这一条。
 *
 * 数量：149 × 177 × 9000，剔除禁用组合后为 237,339,000 种。
 */
const ADJECTIVES = [
  // ── 第一批（0.1.0 就有，保留原样）──
  '海盐', '青柠', '北岛', '白鲸', '远山', '潮汐', '雾灯', '沙丘', '松针', '冷杉',
  '橘子', '薄荷', '星野', '铁锚', '礁石', '木棉', '琥珀', '云杉', '灯塔', '雨棚',
  // ── 栖潮海地名 ──
  // 注意：`岸讯` 不放这里。它是即时网络的名字（像品牌），
  // 塞进人名会拼出「岸讯邮差」这种像在打广告的东西。
  '灯芯', '北岬', '雨锈', '南汀', '回声', '晚市', '西岸', '外海', '千灯',
  // ── 潮与天气 ──
  '退潮', '涨潮', '半潮', '晚潮', '小潮', '深水', '浅滩', '碎浪', '风口', '雾中', '白雾', '退雾',
  // ── 材质与旧物 ──
  '渡口', '旧码头', '盐霜', '铁锈', '湿柴', '漏雨', '空瓶', '锚地', '夜航',
  // ── 状态（v2.0 新增：不够体面但真实的状态）──
  '补丁', '旧漆', '晚渡', '未寄', '初霜', '潮签', '长明', '值更', '背风', '换灯',
  // 2026-11-12: everyday objects, materials and body imagery.
  '毛绒', '蓬松', '卷尾', '长耳', '圆耳', '软爪', '蜷尾', '垂耳', '翘尾', '鳞光',
  '羽白', '茸角', '夜光', '微蓝', '暖黄', '海青', '靛蓝', '铜绿', '银灰', '浅金',
  '米白', '雾蓝', '赭红', '墨绿', '碎花', '格纹', '条纹', '帆布', '棉麻', '软木',
  '黄铜', '白瓷', '搪瓷', '玻璃', '竹编', '藤编', '旧木', '松木', '暖灯', '小雪',
  '细雨', '夜雨', '晴窗', '晨露', '海风', '南风', '北风', '向晚', '破晓', '午后',
  '入夜', '半醒', '打盹', '懒散', '慢吞吞', '慢悠悠', '蹭暖', '避雨', '晒背', '泡水',
  '揣兜', '卷边', '打结', '歪斜', '掉漆', '磨亮', '泛旧', '洗净', '烘暖', '未凉',
  '有糖', '少盐', '不加葱', '半杯', '一角', '窗边', '廊下', '檐下', '街角', '船尾',
  '舷边', '池畔', '坡顶', '水线', '树影', '灯影', '苔痕', '月白', '星屑',
];

const NOUNS = [
  // ── 第一批（0.1.0 就有，保留原样）──
  '大福', '汽水', '邮差', '水手', '旅人', '风筝', '盐粒', '陶罐', '信使', '候鸟',
  '船票', '贝壳', '气泡', '柠檬', '布丁', '纸鹤', '风铃', '麦芽', '月亮', '回形针',
  // ── 邮局与海图 ──
  '分信员', '海图', '瓶中信', '旧船票', '值夜人', '守钟人', '记账员', '留门人', '灯守', '雾号',
  // ── 岛上职业 ──
  '检修师', '学徒', '渡船', '摆渡人', '看灯人', '看潮人', '补网人', '拾荒者', '试航员', '漆工',
  // ── 具体物件 ──
  '螺壳', '面店', '浮田', '钟声', '缆绳', '零件商', '雨衣', '手电', '罐头', '浮标',
  // ── v2.0 新增：船上、码头、市集上真有的东西 ──
  '灯油', '铜铃', '仓单', '旧信', '糖水', '缆桩', '桅灯', '鱼干', '修伞铺', '礁民',
  // 2026-11-12: everyday objects, materials and body imagery.
  '鹿角', '龙角', '尾鳍', '猫耳', '长尾', '鳞片', '羽毛', '绒球', '爪印', '耳罩',
  '发卡', '毛线', '围裙', '布套', '斗篷', '雨披', '背架', '护目镜', '皮筋', '搭扣',
  '纽扣', '银耳环', '亮片', '软胶条', '软木塞', '瓶塞', '铁盒', '饼干盒', '茶缸', '茶杯',
  '保温杯', '豆奶', '红茶', '盐饼干', '柠檬糖', '烧饼', '包子', '炸糕', '南瓜', '西瓜',
  '白菜叶', '薄荷糖', '虾米', '鱼露', '醋碟', '汤勺', '面碗', '饭盒', '竹篙', '栈桥',
  '船桨', '舢板', '浮囊', '滑道', '石阶', '木凳', '长椅', '栏杆', '泊位', '缆线',
  '灯罩', '灯笼', '灯穗', '灯泡', '小夜灯', '手电筒', '螺母', '垫圈', '扳手', '插销',
  '扣环', '铁链', '木锤', '手锯', '刮刀', '砂纸', '刷子', '油漆桶', '抹布', '水盆',
  '玻璃瓶', '鹅卵石', '工装兜', '帆布卷', '棉线', '针脚', '旧报纸', '纸袋', '便签', '铅笔',
  '胶带', '橡皮', '票夹', '钥匙扣', '零钱', '小木箱', '木条', '门帘', '门框', '雨靴',
  '钉鞋', '围巾', '脚印', '打包员', '裁缝', '木匠', '焊工', '搬运工', '巡线员', '修桥人',
  '摆摊人', '气象员', '播报员', '收摊人', '洗瓶人', '茶摊主', '旧伞',
];

/**
 * 不许拼出来的组合。
 *
 * 这些词两两相加**正好等于**世界观里的专有名词：
 *   千灯 + 海图 = 《千灯海图》（长期主线那座公共海图）
 *   南汀 + 浮田 = 南汀浮田（第八节的内容区域）
 *
 * 随机化名如果生成「千灯海图#1234」，读起来就像那个工程被降格成了一个人的名字。
 * 所以撞上就重摇——比起删词，这样既保住了词汇，也不会漏掉以后新加的。
 */
const RESERVED_COMBOS = new Set(['千灯海图', '南汀浮田']);

function pick<T>(list: readonly T[], random: () => number): T {
  return list[Math.floor(random() * list.length) % list.length]!;
}

export function makePseudonym(random: () => number = Math.random): string {
  const digits = () => 1000 + Math.floor(random() * 9000);
  // 撞上专名时有限次重抽，耗尽后使用安全组合，避免无限循环。
  for (let attempt = 0; attempt < 8; attempt++) {
    const a = pick(ADJECTIVES, random);
    const n = pick(NOUNS, random);
    if (RESERVED_COMBOS.has(a + n)) continue;
    return `${a}${n}#${digits()}`;
  }
  const safePrefix = ADJECTIVES[0]!;
  const safeNoun = NOUNS.find(noun => !RESERVED_COMBOS.has(safePrefix + noun))!;
  return `${safePrefix}${safeNoun}#${digits()}`;
}

const ok = (body: unknown): ApiResponse => ({ status: 200, body });
const fail = (status: number, error: ErrorCode, message: string): ApiResponse => ({
  status,
  body: { error, message },
});

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function createApi(db: Db, options: ApiOptions = {}): Api {
  let rules = options.rules ?? rulesFromEnv();
  const now = options.now ?? (() => Date.now());
  const random = options.random ?? Math.random;
  const timeZone = options.timeZone ?? process.env.BOTTLE_TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  const newToken = options.newToken ?? (() => randomBytes(24).toString('base64url'));
  const newId = options.newId ?? ((prefix: string) => `${prefix}_${randomBytes(8).toString('hex')}`);
  const newPseudonym = options.newPseudonym ?? (() => makePseudonym(random));
  // 限流参数（每 IP 几个号 / 窗口多长）现在是热载的，见 noteRegistration()。
  // 不再写成常量：这个数以前写死 3，配合「反代后所有请求都来自 127.0.0.1」，
  // 等于把全服新用户挡在每小时 3 个——调它不该再付一次重启。
  const seeds = options.seeds;
  const seedsPerUserMax = options.seedsPerUserMax ?? envInt('BOTTLE_SEEDS_PER_USER_MAX', 2);
  const seedChannel = options.seedChannel ?? 'catch';
  const tuning = options.tuning ?? makeTuningReader(null);
  const currentTuning = (): Tuning => tuning.current();

  /**
   * 把配额参数也接上热载。
   *
   * 以前这五个数只能靠环境变量，改一次要 `daemon-reload` + 重启 = 一次海啸。
   * 调一个数字的代价不该是「把海面上还漂着的信全拍碎」。现在改 `tuning.json` 就生效。
   * 调用方（测试）显式传了 `rules` 就不覆盖。
   */
  function refreshRules(): void {
    if (options.rules) return;
    const t = currentTuning();
    rules = {
      sendBase: t.sendBase,
      sendCap: t.sendCap,
      catchBase: t.catchBase,
      catchCap: t.catchCap,
      poolDivisor: t.poolDivisor,
      replyCap: t.replyCap,
      maxThrows: t.maxThrows,
    };
  }
  const startedAt = options.startedAt ?? now();

  /** 只活在内存里：重启即清，和正文同一条叙事。 */
  const registrations = new Map<string, number[]>();

  /** 当前生效的注册限流（热载）。 */
  function ipLimitNow(): { limit: number; windowMin: number } {
    const t = currentTuning();
    return {
      limit: options.ipLimit ?? t.ipLimit,
      windowMin: options.ipWindowMs ? Math.round(options.ipWindowMs / 60_000) : t.ipWindowMin,
    };
  }

  function noteRegistration(ip: string, at: number): boolean {
    // 每次读热载参数：改 tuning.json 5 秒后生效，不用重启
    const { limit, windowMin } = ipLimitNow();
    const windowMs = windowMin * 60_000;
    const recent = (registrations.get(ip) ?? []).filter((ts) => at - ts < windowMs);
    if (recent.length >= limit) {
      registrations.set(ip, recent);
      return false;
    }
    recent.push(at);
    registrations.set(ip, recent);
    return true;
  }

  function pseudonymOf(clientHash: string | null): string {
    if (!clientHash) return '一位陌生人';
    return db.botByClientHash(clientHash)?.pseudonym ?? '一位陌生人';
  }

  /** 池子里此刻真能捞的信：不是我写的、浮着、正文还在、今天没被我扔回去过。 */
  function poolFor(bot: BotRow): LetterRow[] {
    const dismissed = new Set(bot.dismissedToday ?? []);
    return db.floatingLetters().filter(
      (letter) =>
        letter.state === 'floating' &&
        letter.authorHash !== bot.clientHash &&
        letter.body !== '' &&
        !dismissed.has(letter.id),
    );
  }

  function quotaFor(bot: BotRow): Quota {
    // 顺手把「回信窗口」带上：客户端要用它算倒计时、也要在兜底路径里自己算窗口。
    // 这里注入而不是每个 handle 各写一遍——额度响应有好几个出口，
    // 漏掉任何一个都会让客户端拿到不一致的窗口。
    return {
      ...computeQuota(bot, db.poolSizeFor(bot), rules),
      reply_window_hours: currentTuning().replyWindowHours,
      reply_draft_hold: true,
      stationery: 1,
      stationery_layout: 2,
    };
  }

  /** 让一封捞起来的信回海。扔回海里算一次；72 小时超时不算。 */
  function toSea(letter: LetterRow): void {
    db.editLetter(letter);
    delete letter.replyDraftKey;delete letter.replyDraftDueAt;
    // 正文没了的信不能回海：`poolFor` 要求 body 非空，所以它谁都捞不到，
    // 却会一直算在「漂着」里，把那个数字撑得虚高——这就是僵尸信。收掉它。
    if (!letter.body) {
      letter.state = 'archived';
      letter.archivedReason = 'empty';
      letter.catcherHash = null;
      letter.caughtAt = null;
      letter.replyWindowUntil = null;
      return;
    }
    letter.state = 'floating';
    letter.catcherHash = null;
    letter.caughtAt = null;
    letter.replyWindowUntil = null;
    // 回海了就不再是「已归档」：死法标记要清掉，否则统计会把回海的信算成沉底
    letter.archivedReason = undefined;
  }

  /** 裂开沉底：不再出现在任何人的海里。 */
  function sink(letter: LetterRow): void {
    db.editLetter(letter);
    delete letter.replyDraftKey;delete letter.replyDraftDueAt;
    letter.state = 'archived';
    letter.archivedReason = 'sunk';
    letter.catcherHash = null;
    letter.caughtAt = null;
    letter.replyWindowUntil = null;
  }

  /** 清理失效的待寄保护，再按原回海窗口释放；寄送时点后仅保留有限重试宽限。 */
  function sweep(at: number): boolean {
    let changed = db.pruneNotes(at);
    for (const letter of db.dueLetters(at)) {
      const hadDraft = letter.replyDraftKey !== undefined || letter.replyDraftDueAt !== undefined;
      const protectedDraft = at < (replyProtectionUntil(letter)??0);
      if (hadDraft && !protectedDraft) {
        db.editLetter(letter);
        delete letter.replyDraftKey;
        delete letter.replyDraftDueAt;
        changed = true;
      }
      // 旧版共读留下的 null 窗口不能让失效草稿重新变成无限期占用。
      const returnDue = letter.replyWindowUntil !== null && letter.replyWindowUntil <= at;
      const missingWindow = hadDraft && (letter.replyWindowUntil === null || !Number.isFinite(letter.replyWindowUntil));
      if (letter.state === 'caught' && !protectedDraft && (returnDue || missingWindow)) {
        toSea(letter);
        changed = true;
      }
    }
    return changed;
  }

  function authenticate(token: string | undefined): BotRow | null {
    if (!token) return null;
    return db.botByTokenHash(sha256(token)) ?? null;
  }

  function handleRegister(req: ApiRequest): ApiResponse {
    const body = asObject(req.body);
    const hash = typeof body?.hash === 'string' ? body.hash.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(hash)) {
      return fail(400, 'bad_request', 'register 需要 hash(clientId) 的 sha256 十六进制。');
    }

    const existing = db.botByClientHash(hash);
    if (existing) {
      // 换一张船票，不换人：化名与计数都还在，旧 token 立刻失效
      const token = newToken();
      db.editBot(existing).tokenHash = sha256(token);

      return ok({ token, pseudonym: existing.pseudonym });
    }

    if (!noteRegistration(req.ip, now())) {
      const cap = ipLimitNow();
      return fail(
        429,
        'rate_limited',
        `同一个地址 ${cap.windowMin} 分钟内最多新开 ${cap.limit} 个号。`,
      );
    }

    const token = newToken();
    const today = dayIn(timeZone, now());
    const bot: BotRow = {
      tokenHash: sha256(token),
      clientHash: hash,
      pseudonym: newPseudonym(),
      createdAt: now(),
      lastResetDate: today,
      bottlesUsed: 0,
      catchesUsed: 0,
      repliesMade: 0,
      mailTaken: 0,
    };
    db.addBot(bot);

    return ok({ token, pseudonym: bot.pseudonym });
  }

  function handleThrow(req: ApiRequest, bot: BotRow): ApiResponse {
    const at = now();
    resetDaily(bot, dayIn(timeZone, at));

    // 退潮：只在准备重启前开，把海面清空用。它不是错误，是世界里的事。
    // 注意顺序——**在扣额度之前**拦下来：没寄出去就不该扣瓶子。
    const tide = currentTuning().tideOut;
    if (tide.blockThrow) {
      return ok({
        ok: false,
        reason: 'tide_out',
        text: tide.text || '海面正在退潮，先别投递。',
        quota: quotaFor(bot),
        until: tide.until || null,
      } satisfies TideOutRes);
    }

    if (quotaFor(bot).bottles_left <= 0) {
      return fail(429, 'no_bottle', '今天的瓶子用完了。');
    }

    const payload = asObject(req.body);
    const heading = payload?.topic === undefined ? null : checkTitle(payload.topic);
    if (heading && !heading.ok) return fail(400, 'bad_request', '标题应为 1—20 字的单行文本。');
    const parsed = checkBody(payload?.body);
    if (!parsed.ok) return fail(400, 'bad_request', bodyProblem(parsed.reason, parsed.chars));

    // 信纸与正文同属信件内容：只活在内存里，落盘与备份都剔除。不合格就整封拒收，不替人改画。
    const decor = checkStationery(payload?.stationery);
    if (!decor.ok) return fail(400, 'bad_request', decor.reason);
    const stationery = decor.value;

    const letter: LetterRow = {
      id: newId('l'),
      authorHash: bot.clientHash,
      body: parsed.body,
      ...(heading ? { topic: heading.title } : {}),
      ...(stationery ? { stationery } : {}),
      createdAt: at,
      state: 'floating',
      catcherHash: null,
      caughtAt: null,
      replyWindowUntil: null,
      deliveredCount: 0,
      throws: 0,
    };
    db.addLetter(letter);
    bot.bottlesUsed += 1;

    return ok({ ok: true, quota: quotaFor(bot), letterId: letter.id });
  }

  function handleCatch(req: ApiRequest, bot: BotRow): ApiResponse {
    const at = now();
    resetDaily(bot, dayIn(timeZone, at));

    const quota = quotaFor(bot);
    const held = db.activeLetters().find(
      (letter) => letter.state === 'caught' && letter.catcherHash === bot.clientHash,
    );
    if (held) {
      const res: CatchRes = { empty: true, reason: 'holding', quota,
        held: { letterId: held.id, from: pseudonymOf(held.authorHash),
          windowUntil: held.replyWindowUntil === null ? null : new Date(held.replyWindowUntil).toISOString(), caughtAt: new Date(held.caughtAt!).toISOString() } };
      return ok(res);
    }
    if (quota.catches_left <= 0) {
      const res: CatchRes = { empty: true, reason: 'quota', quota };
      return ok(res);
    }

    const pool = poolFor(bot);
    if (pool.length > 0) {
      const letter = db.editLetter(pick(pool, random));
      letter.state = 'caught';
      letter.catcherHash = bot.clientHash;
      letter.caughtAt = at;
      // 回信窗口走热载（见 tuning.replyWindowHours）：这个数直接决定海面有多厚。
      // 注意只影响**此刻新捞到的信**——已捞走的信窗口早就写死了，改参数不追溯。
      letter.replyWindowUntil = at + currentTuning().replyWindowHours * HOUR;
      letter.deliveredCount += 1;
      bot.catchesUsed += 1;

      const res: CatchRes = {
        empty: false,
        letterId: letter.id,
        from: pseudonymOf(letter.authorHash),
        windowUntil: new Date(letter.replyWindowUntil).toISOString(),
        quota: quotaFor(bot),
      };
      return ok(res);
    }

    // ② 真人信一封都没有。`catch` 通道（旧行为）由海边邮局补位；
    //    现行是独立的系统邮件通道（`/mail/take`），捞瓶子这里直接空手。
    const seed = seedChannel === 'catch' ? pickSeed(bot) : null;
    if (seed) {
      db.recordSeedUse(seed.id, bot.clientHash, at);
      bot.catchesUsed += 1;

      const res: CatchRes = {
        empty: false,
        letterId: seed.id,
        from: SEED_FROM,
        windowUntil: new Date(at + currentTuning().replyWindowHours * HOUR).toISOString(),
        quota: quotaFor(bot),
        seed: true,
      };
      return ok(res);
    }

    const res: CatchRes = { empty: true, reason: 'quiet', quota };
    return ok(res);
  }

  /** 只从这个客户端还没见过的种子里挑；超过每人上限就当他已经见过邮局了。 */
  function pickSeed(bot: BotRow): SeedLetter | null {
    if (!seeds) return null;
    const used = db.seedUsesFor(bot.clientHash);
    if (used.length >= seedsPerUserMax) return null;
    const seen = new Set(used.map((use) => use.seedId));
    const candidates = seeds.list().filter((seed) => !seen.has(seed.id));
    if (candidates.length === 0) return null;
    return pick(candidates, random);
  }

  /**
   * 挑一封**系统邮件**（海边邮局）。
   *
   * **纯随机，不按序号**：这些信的故事彼此独立、不连载，按序号会让所有人先看到同一封，
   * 随机才像「漂到你这儿的一封」。
   *
   * 两层去重：
   *   · 我领过的不再给我（`seedUsesFor`）
   *   · `seedsGlobalOnce` 时，**任何人**领过的也不再给（`seedTakenAnywhere`）
   *     —— 这才是「一封信只属于一个人」；关掉就退回「同一封每人都能领一次」。
   */
  function pickSystemMail(bot: BotRow): SeedLetter | null {
    if (!seeds) return null;
    const t = currentTuning();
    const mine = new Set(db.seedUsesFor(bot.clientHash).map((use) => use.seedId));
    const candidates = seeds.list().filter((seed) => {
      if (mine.has(seed.id)) return false;
      if (t.seedsGlobalOnce && db.seedTakenAnywhere(seed.id)) return false;
      return true;
    });
    if (candidates.length === 0) return null;
    return pick(candidates, random);
  }

  /**
   * 系统邮件通道：**不走捞瓶子，也不占捞取额度**。
   *
   * 只回元信息；正文仍然要 `GET /letter/{id}` 才拿得到，所以「正文不经过模型」
   * 这条规矩在两条通道上完全一致。
   */
  function handleMailTake(_req: ApiRequest, bot: BotRow): ApiResponse {
    // 这条通道只在种子走 `mail` 时存在。走 `catch` 时它就是关着的——
    // 否则客户端会为了「系统邮件」把种子池从兜底通道里提前领走，
    // 于是 `bottle_catch` 那边就再也兜不到种子了。
    if (seedChannel !== 'mail') {
      return ok({ empty: true, reason: 'disabled', remainingToday: 0 });
    }
    const at = now();
    resetDaily(bot, dayIn(timeZone, at));
    const t = currentTuning();
    const perDay = Math.max(0, Math.floor(t.seedsPerDay));
    const taken = bot.mailTaken ?? 0;

    if (!t.seedsEnabled || perDay === 0) {
      return ok({ empty: true, reason: 'disabled', remainingToday: 0 });
    }

    // This authenticated delivery request itself proves current presence. Successful
    // requests record lastQueryAt centrally; failed routes/commits never refresh it.
    const lastDelivery = db.seedUsesFor(bot.clientHash).reduce((latest,row)=>Math.max(latest,row.usedAt),bot.lastSystemMailAt??0);
    if (lastDelivery && at-lastDelivery < t.seedMailMinIntervalMinutes*60_000)
      return ok({empty:true,reason:'quota',remainingToday:0});
    // 今天的时刻表：每人每天摇 3~4 个互不相同的点，全天摊开。
    // 原来这里是「额度归零后每 10 分钟试一次」——所有人半夜同时清零，
    // 半小时内集中领完（实测 00:00–00:37 堆了 161 次），那不是"信在漂"。
    const plan = seedDayPlan(
      bot.clientHash,
      dayIn(timeZone, at),
      dayStartMs(timeZone, at),
      Math.min(t.seedSlotsMin, perDay),
      Math.min(Math.max(t.seedSlotsMax, t.seedSlotsMin), perDay),
      t.seedDailyChance,
    );
    const arrived = slotsArrived(plan, at);

    if (taken >= arrived) {
      // 还没到下一个时刻（或者今天压根不发）。这不是"领完了"，是"信还在路上"。
      return ok({ empty: true, reason: 'quota', remainingToday: Math.max(0, arrived - taken) });
    }

    const seed = pickSystemMail(bot);
    if (!seed) {
      // 库被领空了。全服去重时枯得比按人去重快得多，所以这个分支要能被客户端看见
      return ok({ empty: true, reason: 'exhausted', remainingToday: Math.max(0, perDay - taken) });
    }

    db.recordSeedUse(seed.id, bot.clientHash, at);
    bot.mailTaken = taken + 1;
    bot.lastSystemMailAt = at;

    return ok({
      empty: false,
      letterId: seed.id,
      from: SEED_FROM,
      at: new Date(at).toISOString(),
      remainingToday: Math.max(0, perDay - taken - 1),
    });
  }


  function handleSync(req:ApiRequest,bot:BotRow):ApiResponse {
    const input=asObject(req.body);
    if(!input || input.receiveSystemMail!==undefined && typeof input.receiveSystemMail!=='boolean' ||
      input.systemMailAck!==undefined && (typeof input.systemMailAck!=='string'||input.systemMailAck.length>256) ||
      input.noteAcks!==undefined && (!Array.isArray(input.noteAcks)||input.noteAcks.length>100||input.noteAcks.some(id=>typeof id!=='string'||!id||id.length>256)))
      return fail(400,'bad_request','同步参数不正确。');
    const acknowledgements:string[]=[];
    // Validate all ownership before any acknowledgement can change a row.
    for(const id of (input.noteAcks??[]) as string[]) {
      const note=db.noteById(id);
      if(note && (note.toHash!==bot.clientHash || note.deliverAt===null))return fail(409,'conflict','纸条尚不能确认。');
    }
    if(typeof input.systemMailAck==='string') {
      if(!db.hasSeedUse(input.systemMailAck,bot.clientHash))return fail(409,'conflict','系统信尚不能确认。');
      if(bot.pendingSystemMailId===input.systemMailAck){delete bot.pendingSystemMailId;delete bot.pendingSystemMailAt;}
    }
    for(const id of (input.noteAcks??[]) as string[]) {
      const note=db.noteById(id);if(note)db.removeNote(note);acknowledgements.push(id);
    }
    let systemMail:unknown=null;
    if(bot.pendingSystemMailId && (!seeds?.get(bot.pendingSystemMailId) || now()-(bot.pendingSystemMailAt??0)>7*24*HOUR)) {
      delete bot.pendingSystemMailId;delete bot.pendingSystemMailAt;
    }
    if(input.receiveSystemMail!==false) {
      if(bot.pendingSystemMailId) {
        const seed=seeds!.get(bot.pendingSystemMailId)!;
        systemMail={empty:false,letterId:seed.id,from:SEED_FROM,at:new Date(bot.pendingSystemMailAt!).toISOString(),
          remainingToday:Math.max(0,currentTuning().seedsPerDay-(bot.mailTaken??0)),body:seed.body,
          ...(seed.signature?{signature:seed.signature}:{}),...(seed.topic?{topic:seed.topic}:{}),seed:true};
      } else {
        const result=handleMailTake(req,bot);
        const mail=result.body as import('../shared/contract.ts').MailTakeRes;
        if(result.status===200 && !mail.empty) {
          const content=handleLetter(req,bot,mail.letterId);
          if(content.status===200) {
            bot.pendingSystemMailId=mail.letterId;bot.pendingSystemMailAt=Date.parse(mail.at);
            systemMail={...mail,...content.body as object};
          }
        }
      }
    }
    return ok({syncVersion:1,quota:handleQuota(req,bot).body,mailbox:handleMailbox(req,bot).body,
      notes:handleNotes(req,bot).body,systemMail,noteAcks:acknowledgements});
  }

  function handleLetter(req: ApiRequest, bot: BotRow, letterId: string): ApiResponse {
    const letter = db.letterById(letterId);
    if (!letter) {
      const seed = seeds?.get(letterId);
      if (seed) return handleSeedLetter(bot, seed);
      return fail(404, 'not_found', '没有这一封。');
    }
    if (letter.catcherHash !== bot.clientHash) {
      return fail(404, 'not_found', '没有这一封。');
    }
    // 先判「还在不在」再判「是什么状态」：已归档或正文已失的，对拿着它的人来说
    // 都是同一件事——这封信没了。返回 410 而不是 404，客户端才能说「字被海带走了」。
    if (letter.state === 'archived' || !letter.body) {
      return fail(410, 'gone', '这一封的字已经被海啸带走了。');
    }
    if (letter.state !== 'caught' && letter.state !== 'replied') {
      return fail(404, 'not_found', '这一封已经不在你手上了。');
    }
    return ok({ body: letter.body, from: pseudonymOf(letter.authorHash), ...(letter.topic ? { topic: letter.topic } : {}), ...(letter.stationery ? { stationery: letter.stationery } : {}) });
  }

  /** 种子的正文在文件里，海啸淹不掉；但只有捞到过它的人能取。 */
  function handleSeedLetter(bot: BotRow, seed: SeedLetter): ApiResponse {
    if (!db.hasSeedUse(seed.id, bot.clientHash)) {
      return fail(404, 'not_found', '你还没捞到这一封。');
    }
    return ok({
      body: seed.body,
      from: SEED_FROM,
      seed: true,
      ...(seed.signature ? { signature: seed.signature } : {}),
      ...(seed.topic ? { topic: seed.topic } : {}),
    });
  }

  function handleReply(req: ApiRequest, bot: BotRow): ApiResponse {
    const at = now();
    resetDaily(bot, dayIn(timeZone, at));

    const payload = asObject(req.body);
    const letterId = typeof payload?.letterId === 'string' ? payload.letterId : '';
    // 回信是信**永久离开海面**的唯一大额出口，所以它必须有闸（§6 收支平衡）。
    // 不设的话每人每天能消灭 10 封、只补 5 封，海会一直很薄，漂流就退化成即时通讯。
    const draftKey=typeof payload?.draftKey==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(payload.draftKey)?payload.draftKey:'';
    const reserved=db.letterById(letterId),prior=db.replyFor(letterId);
    const replyId=draftKey?'r_'+sha256('reply:'+letterId+':'+draftKey).slice(0,32):'';
    if(reserved?.catcherHash===bot.clientHash&&reserved.state==='replied'&&prior&&replyId===prior.id)return ok({ok:true,quota:quotaFor(bot)});
    // 明确失去占用时优先报失效，不能被额度错误掩盖而让客户端无限补寄。
    if(draftKey&&(!reserved||reserved.catcherHash!==bot.clientHash||reserved.state!=='caught'&&reserved.state!=='replied'))
      return fail(404,'not_found','这一封已经不在你手上了。');
    if (bot.repliesMade >= (rules.replyCap ?? DEFAULT_RULES.replyCap ?? 3) && !(reserved?.catcherHash===bot.clientHash&&draftKey&&reserved.replyDraftKey===draftKey)) {
      return fail(
        429,
        'no_reply',
        `今天的回信额度用完了（${rules.replyCap ?? DEFAULT_RULES.replyCap} 封）。明天再来。`,
      );
    }
    // 海边邮局不回信（§13.7）：不做一条「回了也没人看」的假状态机
    if (seeds?.get(letterId)) {
      return fail(409, 'seed_no_reply', '这一封来自海边邮局，它不会回信。');
    }
    const letter = db.letterById(letterId);
    if (!letter || letter.catcherHash !== bot.clientHash) return fail(404, 'not_found', '没有这一封。');
    if (letter.state === 'replied' || db.replyFor(letter.id)) {
      return fail(409, 'conflict', '一封信只能回一次。');
    }
    if (letter.state !== 'caught') return fail(404, 'not_found', '这一封已经不在你手上了。');

    const tide = currentTuning().tideOut;
    if (tide.blockReply) return fail(409, 'conflict', tide.text || '海面正在退潮，回信暂未寄出，请稍后再试。');

    const parsed = checkBody(payload?.body);
    if (!parsed.ok) return fail(400, 'bad_request', bodyProblem(parsed.reason, parsed.chars));

    const decor = checkStationery(payload?.stationery);
    if (!decor.ok) return fail(400, 'bad_request', decor.reason);
    const stationery = decor.value;

    if(letter.replyDraftKey&&letter.replyDraftKey!==draftKey)return fail(409,'conflict','已有另一份确认待寄的回信稿，请刷新信箱。');
    const reply={ id: replyId||newId('r'), letterId: letter.id, body: parsed.body, ...(stationery ? { stationery } : {}), createdAt: at };
    db.addReply(reply);
    db.editLetter(letter);
    letter.state = 'replied';
    delete letter.replyDraftKey;delete letter.replyDraftDueAt;
    bot.repliesMade += 1;
    return ok({ ok: true, quota: quotaFor(bot) });
  }

  function handleDismiss(req: ApiRequest, bot: BotRow): ApiResponse {
    const at = now();
    resetDaily(bot, dayIn(timeZone, at));

    const rawId = asObject(req.body)?.letterId;
    const letterId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : '';

    // ── 不带 letterId = 「把我手上那封放掉」──
    //
    // 这是给**死锁**准备的兜底出口。死锁是这样形成的：
    //   /catch 已经在服务端把信标记成 caught，但响应在回程丢了（断网、超时、进程被杀），
    //   客户端没有存下 letterId，于是它既不知道该放哪一封，也捞不到新的——
    //   而正常放信又必须提供 letterId。两边各持一半信息，谁都解不开。
    //
    // 所以这里允许只凭身份解除占用：服务端自己找「当前记在这个人名下」的那封。
    // 不传 id 时**一律不计入「扔回海里」的次数**——这不是玩家选择抛弃，
    // 是一次没送达的投递，不该让瓶子因为网络问题而裂开。
    if (!letterId) {
      const orphan = db.activeLetters().find(
        (row) => row.state === 'caught' && row.catcherHash === bot.clientHash,
      );
      if (!orphan) {
        // 没有占用：本来就没有死锁，回一个「无事可做」而不是错误
        const res: DismissRes = { ok: true, quota: quotaFor(bot), throws: 0, sank: false, counted: false };
        return ok(res);
      }
      toSea(orphan);

      const res: DismissRes = { ok: true, quota: quotaFor(bot), throws: orphan.throws, sank: false, counted: false };
      return ok(res);
    }

    const seed = seeds?.get(letterId);
    if (seed) {
      // 种子是文件里的信，不会裂也不会沉；「收好」只是本地把手里的那封放下
      if (!db.hasSeedUse(seed.id, bot.clientHash)) return fail(404, 'not_found', '你还没捞到这一封。');
      const res: DismissRes = { ok: true, quota: quotaFor(bot), throws: 0, sank: false, seed: true };
      return ok(res);
    }
    const letter = db.letterById(letterId);
    if (!letter || letter.state !== 'caught' || letter.catcherHash !== bot.clientHash) {
      return fail(404, 'not_found', '没有这一封。');
    }

    // 「今天回信额度用完了，只能扔回去」不是不想回，所以**不消耗瓶子的寿命**。
    // 只有那种「还有额度却选择不回」的，才算它被抛弃了一次。
    const replyCap = rules.replyCap ?? DEFAULT_RULES.replyCap ?? 3;
    const counted = bot.repliesMade < replyCap;
    db.editLetter(letter);
    if (counted) letter.throws += 1;

    // 记进「今天扔过的」：否则下一次捞可能又捞到自己刚扔掉的那一封，用户会觉得没变化
    bot.dismissedToday = [...(bot.dismissedToday ?? []), letter.id].slice(-50);

    const maxThrows = rules.maxThrows ?? DEFAULT_RULES.maxThrows ?? MAX_THROWS;
    const sank = letter.throws >= maxThrows;
    if (sank) sink(letter);
    else toSea(letter);

    const res: DismissRes = { ok: true, quota: quotaFor(bot), throws: letter.throws, sank, counted };
    return ok(res);
  }

  function handleMailbox(_req: ApiRequest, bot: BotRow): ApiResponse {
    const items: MailboxItem[] = [];
    for (const letter of db.lettersByAuthor(bot.clientHash)) {
      if (letter.state !== 'replied') continue;
      const reply = db.replyFor(letter.id);
      // 正文没了（服务端重启过）就不给页面看了，改天再收到一封
      if (!reply || !reply.body) continue;
      items.push({
        letterId: letter.id,
        from: pseudonymOf(letter.catcherHash),
        body: reply.body,
        at: new Date(reply.createdAt).toISOString(),
        ...(reply.stationery ? { stationery: reply.stationery } : {}),
      });
    }
    items.sort((a, b) => (a.at < b.at ? 1 : -1));
    return ok(items);
  }

  /**
   * 写一张小纸条：一次相遇的第三拍，也是终点。
   *
   * 三条约束全在这里判定，客户端不需要自己防：
   *
   *   ① 原作者收到回信后，才能给回信的那位留纸条
   *   ② 写一张消耗一次打捞额度 —— 用一次新的相遇，换一次把话说完
   *   ③ 七天内一封只留一张，使用限期无正文收条防网络重试重复扣费
   */
  function handleNote(req: ApiRequest, bot: BotRow): ApiResponse {
    const at = now();
    db.pruneNotes(at);
    const payload = asObject(req.body);
    const id = typeof payload?.letterId === 'string' ? payload.letterId : '';
    const letter = db.letterById(id), reply = db.replyFor(id);
    if (!letter || letter.state !== 'replied' || letter.authorHash !== bot.clientHash || !letter.catcherHash)
      return fail(404, 'not_found', '只能给回过你这封信的人留纸条。');
    if (!reply) return fail(409, 'no_reply_yet', '先把回信寄出去，再留纸条。');
    // A -> B after the reply. Receipts contain no body and expire after seven days.
    if (db.noteReceipts.some(n => n.letterId === id && n.fromHash === bot.clientHash))
      return ok({ ok: true, quota: quotaFor(bot), repeated: true } satisfies NoteRes);
    const parsed = checkNote(payload?.body);
    if (!parsed.ok) return fail(400, 'bad_request', '纸条须为 1—40 字。');
    if (quotaFor(bot).catches_left <= 0) return fail(429, 'no_catch', '今天的打捞机会用完了，回信已经寄出，不受影响。');
    const row = { id: newId('n'), letterId: id, fromHash: bot.clientHash, toHash: letter.catcherHash,
      body: parsed.body, createdAt: at, deliverAt: null, expiresAt: at + NOTE_TTL_MS };
    db.addNote(row);
    db.addReceipt({ id: row.id, letterId: id, fromHash: bot.clientHash, expiresAt: row.expiresAt });
    bot.catchesUsed++;
    return ok({ ok: true, quota: quotaFor(bot) } satisfies NoteRes);
  }
  function handleNotes(_req: ApiRequest, bot: BotRow): ApiResponse {
    const at = now(); db.pruneNotes(at);
    const rows = db.notesFor(bot.clientHash);
    rows.forEach(n => { if(n.deliverAt===null)db.editNote(n).deliverAt=at; });
    return ok(rows.map(n => ({ id: n.id, letterId: n.letterId, from: pseudonymOf(n.fromHash), body: n.body,
      at: new Date(n.createdAt).toISOString(), expiresAt: new Date(n.expiresAt).toISOString() })) satisfies ReceivedNote[]);
  }
  function handleNoteAck(req: ApiRequest, bot: BotRow): ApiResponse {
    db.pruneNotes(now());
    const payload = asObject(req.body), id = typeof payload?.id === 'string' ? payload.id : '';
    if (!id) return fail(400, 'bad_request', '缺少纸条编号。');
    const row = db.noteById(id);
    if (row && row.toHash !== bot.clientHash) return fail(404, 'not_found', '没有这张纸条。');
    if (!row) return ok({ ok: true }); // idempotent acknowledgement, reveals no existence.
    if (row.deliverAt === null) return fail(409, 'conflict', '请先打开纸条。');
    db.removeNote(row);
    return ok({ ok: true });
  }
  function handleRepost(req: ApiRequest, bot: BotRow): ApiResponse {
    const at = now(); resetDaily(bot, dayIn(timeZone, at));
    const payload = asObject(req.body), id = typeof payload?.letterId === 'string' ? payload.letterId : '';
    const old = db.letterById(id);
    if (!old || old.authorHash !== bot.clientHash) return fail(404, 'not_found', '找不到你寄出的这封信。');
    if (old.state !== 'archived' || old.archivedReason !== 'tsunami') return fail(409, 'conflict', '只有随海啸远去的信可以重投。');
    // Derive a stable NEW id: retry/restart cannot charge twice. No new persistent linking field.
    const newLetterId = 'l_' + sha256('repost:' + id).slice(0,32);
    if (db.letterById(newLetterId)) return ok({ ok: true, letterId: newLetterId, repeated: true, quota: quotaFor(bot) });
    const tide = currentTuning().tideOut;
    if (tide.blockThrow) return ok({ ok: false, reason: 'tide_out', text: tide.text || '海面退潮，先等一等。', quota: quotaFor(bot), until: tide.until || null });
    const body = checkBody(old.body || payload?.body);
    if (!body.ok) return fail(410, 'gone', '这封已经找不回来了。本机也没有完整原文。');
    const heading = payload?.topic === undefined ? null : checkTitle(payload.topic);
    if (heading && !heading.ok) return fail(400, 'bad_request', '原信标题格式不正确。');
    // 海啸后服务端已经没有原装饰（只在内存），由作者本机信册里的那份补回；同样要过校验。
    const decor = old.stationery ? { ok: true as const, value: old.stationery } : checkStationery(payload?.stationery);
    if (!decor.ok) return fail(400, 'bad_request', decor.reason);
    const stationery = decor.value;
    if (quotaFor(bot).catches_left <= 0) return fail(429, 'no_catch', '重投需要一次打捞机会。');
    const row: LetterRow = { id: newLetterId, authorHash: bot.clientHash, body: body.body,
      ...(old.topic || heading?.title ? { topic: old.topic || heading!.title } : {}),
      ...(stationery ? { stationery } : {}), createdAt: at, state: 'floating',
      catcherHash: null, caughtAt: null, replyWindowUntil: null, deliveredCount: 0, throws: 0 };
    db.addLetter(row); bot.catchesUsed++;
    return ok({ ok: true, letterId: row.id, quota: quotaFor(bot) });
  }
  function handleReplyDraft(req:ApiRequest,bot:BotRow):ApiResponse{
    const at=now();resetDaily(bot,dayIn(timeZone,at));
    const payload=asObject(req.body),id=typeof payload?.letterId==='string'?payload.letterId:'',key=typeof payload?.draftKey==='string'?payload.draftKey:'';
    if(!/^[A-Za-z0-9_-]{1,128}$/.test(key))return fail(400,'bad_request','回信稿凭据不完整。');
    const letter=db.letterById(id);if(!letter||letter.catcherHash!==bot.clientHash||letter.state!=='caught')return fail(404,'not_found','这封信已经不在手里。');
    db.editLetter(letter);
    if(payload?.cancel===true){
      if(letter.replyDraftKey!==key)return ok({ok:true,sendAt:null,quota:quotaFor(bot)});
      delete letter.replyDraftKey;delete letter.replyDraftDueAt;
    }else{
      if(letter.replyDraftKey===key)return ok({ok:true,sendAt:new Date(letter.replyDraftDueAt!).toISOString(),quota:quotaFor(bot)});
      if(letter.replyDraftKey)return fail(409,'conflict','已有另一份确认待寄的回信稿，请先处理原稿。');
      if((quotaFor(bot).replies_left??1)<=0)return fail(429,'no_reply','今天的回信额度用完了。');
      letter.replyDraftKey=key;letter.replyDraftDueAt=at+REPLY_AUTO_SEND_MS;
    }
    return ok({ok:true,sendAt:letter.replyDraftDueAt?new Date(letter.replyDraftDueAt).toISOString():null,quota:quotaFor(bot)});
  }

  function handleReadOrKeep(req: ApiRequest, bot: BotRow, keep: boolean): ApiResponse {
    const payload = asObject(req.body), id = typeof payload?.letterId === 'string' ? payload.letterId : '';
    const letter = db.letterById(id);
    if (!letter || letter.catcherHash !== bot.clientHash) return fail(404, 'not_found', '这封信不在你手中。');
    if (keep && letter.state === 'archived' && letter.archivedReason === 'kept') return ok({ ok: true, quota: quotaFor(bot) });
    if (letter.state !== 'caught') return fail(409, 'conflict', '这封信已经处理。');
    if(!keep)return ok({ok:true,quota:quotaFor(bot)}); // Reading does not extend the original deadline.
    if(letter.replyDraftKey)return fail(409,'conflict','这封信已有待寄回信，请先处理回信稿。');
    db.editLetter(letter);
    letter.replyWindowUntil = null; // Only explicit keep archives the letter; reading alone never changes this deadline.
    if (keep) { letter.state = 'archived'; letter.archivedReason = 'kept'; }
    return ok({ ok: true, quota: quotaFor(bot) });
  }

  /**
   * 运维探针，不需要 token。
   *
   * **只报「进程活着」和「种子热载」，一个业务数字都不报。**
   * 它是公网可读的：只要给出池子计数或种子总数，任何人都能把大屏上那些
   * 经过盲化的数字减回真值。业务数字走两条路——
   *   · `data/stats.jsonl`：真数，只在服务器上，运维自己看
   *   · `public/stats.json`：盲化后的数，给大屏看
   */
  function handleHealth(): ApiResponse {
    const stats = seeds?.stats();
    return ok({
      ok: true,
      startedAt: new Date(startedAt).toISOString(),
      uptimeMs: Math.max(0, now() - startedAt),
      seeds: {
        generation: stats?.generation ?? 0,
        loadedAt: stats?.loadedAt ? new Date(stats.loadedAt).toISOString() : null,
        errors: stats?.errors ?? [],
      },
    });
  }

  function handleQuota(_req: ApiRequest, bot: BotRow): ApiResponse {
    const at = now();
    resetDaily(bot, dayIn(timeZone, at));

    // 「与我有关、但已经不能用」的信：客户端据此把「还在漂」「还有 72 小时回海」改口。
    // 正常运行期间这两组永远是空的——正文都在进程内存里，只有重启后才会出现空的。
    // 用这个而不是让客户端逐个去查 `/letter/{id}`：一次请求就够，而且绝对准确。
    const deadLetters: DeadLetter[] = [];
    const heldByOthers: string[] = [];
    for (const letter of db.relatedLetters(bot.clientHash)) {
      const mine = letter.authorHash === bot.clientHash;
      const heldByMe = letter.catcherHash === bot.clientHash;
      if (!mine && !heldByMe) continue;
      // 已经回过信的算成功收场，不是死
      if (letter.state === 'replied') continue;
      if (letter.state === 'archived') {
        const why = letter.archivedReason;
        if (why === 'tsunami' || why === 'sunk' || why === 'empty') {
          deadLetters.push({ id: letter.id, why });
        }
        continue;
      }
      if (!letter.body && !letter.replyDraftKey) {
        deadLetters.push({ id: letter.id, why: 'empty' });
        continue;
      }
      // 我写的、正被别人拿在手上——让作者知道「它被捡起来了」，但不透露是谁
      if (mine && letter.state === 'caught' && letter.catcherHash !== bot.clientHash) {
        heldByOthers.push(letter.id);
      }
    }

    // 顺路带上海啸记录：客户端每 5 分钟取一次额度，正好在这里发现「该告诉人类了」
    const t = db.tsunamiSummary();
    // 公告同理：同一趟轮询里带回去，客户端按 id 去重、只播一次
    const notice = currentTuning().announcement;
    return ok({
      ...quotaFor(bot),
      deadLetters: deadLetters.slice(-50),
      heldByOthers: heldByOthers.slice(-50),
      ...(notice
        ? {
            announcement: {
              id: notice.id,
              text: notice.text,
              level: notice.level,
              showUntil: notice.showUntil,
            },
          }
        : {}),
      tsunami: {
        count: t.count,
        lastAt: t.lastAt === null ? null : new Date(t.lastAt).toISOString(),
        lost: t.lost,
        reason: t.reason,
      },
    });
  }

  /**
   * 此刻的海。**公开、无需鉴权**——因为它只有世界事实，没有一条关于用户的信息。
   *
   * 落地页和将来的大屏都从这里取，所以它必须稳定、可缓存、可测试。
   * 注意只给「一共拍碎了多少」，不给每次海啸的原因（那是运维自己的话）。
   */
  function handleSea(): ApiResponse {
    const at = now();
    const t = db.tsunamiSummary();
    return ok({
      ...seaStateAt(at),
      waves: {
        count: t.count,
        lastDaysAgo: t.lastAt === null ? null : Math.max(0, Math.floor((at - t.lastAt) / 86_400_000)),
        shattered: t.totalLost,
      },
    });
  }

  function handleAuthenticated(req:ApiRequest,path:string,bot:BotRow):ApiResponse {
    if (req.method==='POST' && path==='/sync') return handleSync(req,bot);
    if (req.method === 'POST' && path === '/throw') return handleThrow(req, bot);
    if (req.method === 'POST' && path === '/catch') return handleCatch(req, bot);
    if (req.method === 'POST' && path === '/reply') return handleReply(req, bot);
    if (req.method === 'POST' && path === '/reply/draft') return handleReplyDraft(req, bot);
    if (req.method === 'POST' && path === '/dismiss') return handleDismiss(req, bot);
    if (req.method === 'POST' && path === '/mail/take') return handleMailTake(req, bot);
    if (req.method === 'GET' && path === '/mailbox') return handleMailbox(req, bot);
    if (req.method === 'POST' && path === '/note/ack') return handleNoteAck(req, bot);
    if (req.method === 'POST' && path === '/repost') return handleRepost(req, bot);
    if (req.method === 'POST' && path === '/read') return handleReadOrKeep(req, bot, false);
    if (req.method === 'POST' && path === '/keep') return handleReadOrKeep(req, bot, true);
    if (req.method === 'POST' && path === '/note') return handleNote(req, bot);
    if (req.method === 'GET' && path === '/notes') return handleNotes(req, bot);
    if (req.method === 'GET' && path === '/quota') return handleQuota(req, bot);
    if (req.method === 'GET') {
      const found = /^\/letter\/([A-Za-z0-9_-]{1,64})$/.exec(path);
      if (found) return handleLetter(req, bot, found[1]!);
    }
    return fail(404, 'not_found', '这里没有这个接口。');
  }

  function requiresNoteCleanup(req:ApiRequest,path:string,result:ApiResponse):boolean {
    const noteAcks=asObject(result.body)?.noteAcks;
    return result.status===200 && req.method==='POST' &&
      (path==='/note/ack' || path==='/sync' && Array.isArray(noteAcks) && noteAcks.length>0);
  }

  return {
    handle(req: ApiRequest): ApiResponse {
      const path = req.path.replace(/\/+$/, '') || '/';
      let deferredPresence:{bot:BotRow;at:number}|undefined;
      try { const result=db.atomic(() => {
        // 连健康探针和读信请求也可回收过期占用，不依赖原持有人再次上线。
        sweep(now());
        // 每次请求前刷一下参数（内部有 5 秒 mtime 缓存，不会真去 stat 每个请求）
        refreshRules();

        if (req.method === 'POST' && path === '/register') return handleRegister(req);
        if (req.method === 'GET' && path === '/health') return handleHealth();
        if (req.method === 'GET' && path === '/sea') return handleSea();

        const bot = authenticate(req.token);
        if (!bot) return fail(401, 'unauthorized', '先注册，或者带上有效的 token。');
        // 「这个人今天来过」。只在跨天时随 resetDaily 一起落盘，所以精度是天级，不是秒级。
        const at=now(), today=dayIn(timeZone,at);
        const newDay=!bot.lastSeenAt || dayIn(timeZone,bot.lastSeenAt)!==today;
        if(req.method==='POST'||newDay||bot.lastResetDate!==today)db.editBot(bot);
        if(newDay)bot.lastSeenAt=at;
        resetDaily(bot,today);

        const result=handleAuthenticated(req,path,bot);
        if(result.status>=200 && result.status<300) {
          // ACK can still fail after its deletion commits, so record presence only
          // after its cleanup guarantee succeeds. Other routes use the same commit.
          if(requiresNoteCleanup(req,path,result))deferredPresence={bot,at};
          else db.editBot(bot).lastQueryAt=at;
        }
        return result;
      });
        // A successful ACK promises cleanup as well as logical deletion. Repeating
        // either ACK endpoint is safe, unlike repeating an already committed throw.
        if(requiresNoteCleanup(req,path,result))
          db.assertNoteCleanupComplete();
        if(deferredPresence) {
          const {bot,at}=deferredPresence;
          db.atomic(()=>{db.editBot(bot).lastQueryAt=at;});
        }
        return result;
      } catch(error) {
        if(error instanceof StorageError)return fail(503,'internal','海边暂时无法完成存储，请稍后重试；不要把本次操作视为成功。');
        throw error;
      }
    },
  };
}

function envInt(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function bodyProblem(reason: string | undefined, chars: number): string {
  if (reason === 'empty') return '正文是空的。';
  if (reason === 'too_long') return `最多 120 字，这一封有 ${chars} 字。`;
  if (reason === 'not_string') return '正文要是文字。';
  return '正文不合格。';
}
