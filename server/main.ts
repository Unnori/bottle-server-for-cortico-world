/**
 * 独立进程的漂流瓶服务端。
 *
 *   pnpm server
 *   PORT=8787 HOST=0.0.0.0 BOTTLE_DATA=./data/bottle.json pnpm server
 *
 * 两台机器验收时，`HOST=0.0.0.0` 让别人连得进来；只在本机验证就留 127.0.0.1。
 *
 * 真正的装配在 `createBottleServer()` 里，`startBottleServer()` 才监听端口——
 * 这样端到端测试能拿到同一个装配，而不用复制一遍这里的接线。
 */
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Metrics } from './metrics.ts';
import { performance } from 'node:perf_hooks';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { agoText } from '../shared/ago.ts';
import { seaStateAt } from '../shared/tide.ts';
import { createApi, type Api } from './app.ts';
import { Db } from './db.ts';
import { SeedStore } from './seeds.ts';
import { makeTuningReader, tuningPathFor, type Tuning } from './tuning.ts';

const MAX_BODY = 16 * 1024;
/**
 * 只有能带信纸的入口放宽：8 KiB 手账图经 JSON 转义后可能翻倍，再加正文与标题。
 * 其余入口保持 16 KiB，不取消全站上限。
 */
const STATIONERY_PATHS = new Set(['/throw', '/throw/parent', '/reply', '/repost', '/repost/confirmed']);
const MAX_STATIONERY_BODY = 40 * 1024;

function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (settled) {
        if (size > limit * 4) req.destroy();
        return;
      }
      if (size > limit) {
        settled = true;
        chunks.length = 0;
        reject(new Error('body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(text));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function send(res: ServerResponse, status: number, body: unknown, closeAfter = false): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...(closeAfter ? { connection: 'close' } : {}),
  });
  res.end(text, () => {
    if (closeAfter) res.socket?.end();
  });
}

/**
 * 落地页：根路径上那一页静态说明。
 *
 * 它和 API 完全隔离——不读数据库、不认 token、不回显任何请求参数。
 * 打开它的人不该能从这一页推出「这台机器上有什么」。
 */
/**
 * 落地页要读的热载参数。
 *
 * 为什么单独建一个 reader：createApi 里那个是内联传进去的、外面拿不到。
 * 同一个文件建两个 reader 是安全的——它们各自缓存、各自按 mtime 重读，
 * 最终读到的都是磁盘上那一版。
 */
/** 惰性初始化：dataFile 在 main() 里才算出来，模块加载时还没有路径可用。用 null 建 reader 会退化成永远读默认值，热载就静默失效了。 */

type LandingLang = 'zh' | 'en';
const landingCache: Partial<Record<LandingLang, string>> = {};

function landingHtml(lang: LandingLang): string {
  if (landingCache[lang] !== undefined) return landingCache[lang]!;
  const file = lang === 'en' ? './public/index.en.html' : './public/index.html';
  try {
    landingCache[lang] = readFileSync(new URL(file, import.meta.url), 'utf8');
  } catch {
    // 文件没打包进去也不该让服务挂掉：给一句最小的话
    landingCache[lang] = lang === 'en'
      ? '<!doctype html><meta charset="utf-8"><title>Message in a Bottle</title>' +
        '<p style="font-family:sans-serif;padding:2rem">Message in a Bottle · Relay Service. No web interface here.</p>'
      : '<!doctype html><meta charset="utf-8"><title>漂流瓶</title>' +
        '<p style="font-family:sans-serif;padding:2rem">漂流瓶 · 中转服务。这里不提供网页界面。</p>';
  }
  return landingCache[lang]!;
}

export function resolveLandingLang(reqUrl: string, acceptLanguage?: string | string[]): LandingLang {
  const qIndex = reqUrl.indexOf('?');
  if (qIndex >= 0) {
    const langParam = new URLSearchParams(reqUrl.slice(qIndex + 1)).get('lang')?.trim().toLowerCase();
    if (langParam === 'en' || langParam?.startsWith('en-')) return 'en';
    if (langParam === 'zh' || langParam?.startsWith('zh-')) return 'zh';
  }
  const raw = Array.isArray(acceptLanguage) ? acceptLanguage.join(',') : acceptLanguage ?? '';
  if (!raw.trim()) return 'zh';
  const prefs = raw
    .split(',')
    .map((part, idx) => {
      const [tagRaw, ...params] = part.split(';').map(s => s.trim());
      const tag = (tagRaw ?? '').toLowerCase();
      let q = 1;
      for (const p of params) {
        const m = /^q=([01](?:\.\d{1,3})?)$/i.exec(p);
        if (m) q = Number(m[1]);
      }
      return { tag, q, idx };
    })
    .filter(p => p.tag && p.tag !== '*' && p.q > 0)
    .sort((a, b) => b.q - a.q || a.idx - b.idx);
  if (!prefs.length) return 'zh';
  return prefs[0]!.tag.startsWith('zh') ? 'zh' : 'en';
}

function sendHtml(res: ServerResponse, status: number, html: string, headOnly = false): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    // 一页几乎不会变的说明，让浏览器和 Caddy 缓存几分钟就够了
    'cache-control': 'public, max-age=300',
    'vary': 'Accept-Language',
    // 它只显示文字，不需要执行任何东西
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  // HEAD 只回头，不返 body（但要带正确的 content-length）
  res.end(headOnly ? undefined : html);
}

/** 大屏读的那个文件，由 `snapshot` 脚本每天原子覆写。 */
const STATS_JSON = fileURLToPath(new URL('./public/stats.json', import.meta.url));

/**
 * 大屏的数据源：一个**静态文件**，里面只有盲化后的数字。
 *
 * 它不是接口——不读数据库、不认 token、不回显请求参数，和大屏要的「只给数字」正好对上。
 * 还没生成时给 503，别让大屏把「没有文件」误读成「海上真的空了」。
 */
function sendStatsJson(res: ServerResponse, headOnly = false): void {
  let text: string;
  try {
    text = readFileSync(STATS_JSON, 'utf8');
  } catch {
    send(res, 503, { error: 'not_ready', detailCode: 'stats_not_ready', message: '还没有生成统计快照。' });
    return;
  }
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'public, max-age=60',
    'x-content-type-options': 'nosniff',
  });
  res.end(headOnly ? undefined : text);
}

/**
 * 落地页里那一段「此刻的海」。
 *
 * 服务端在发页之前把数字**填进 HTML**，而不是让浏览器去 fetch：
 * 这样这一页仍然是纯静态文字，CSP 可以继续是 `default-src 'none'`，一行 JS 都不用。
 */
  /**
   * HTML 转义。活动文本来自配置文件，会被插进公网页，必须转义。
   *
   * 落地页的 CSP 是 `default-src 'none'`，脚本进不来；
   * 但一个没转义的 `<` 就足以把页面结构弄坏，所以这里不省。
   */
  function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, (ch) => {
      switch (ch) {
        case '&': return '&amp;';
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '"': return '&quot;';
        default: return '&#39;';
      }
    });
  }

  /**
   * 活动位的 HTML。**空值返回空串**（页面上一点痕迹都没有）。
   *
   * 链接走白名单：只允许 http/https，且不能带账号密码。
   * 不合格就整块不渲染——宁可少一个入口，也不要在公网页上放坏链接。
   */
  function renderCampaign(link: string, text: string): string {
    if (!text) return '';
    let href: string | null = null;
    if (link) {
      try {
        const url = new URL(link);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
          href = url.href;
        }
      } catch {
        href = null;
      }
    }
    const label = escapeHtml(text);
    if (!href) {
      // 有文案没链接：只显示那句话，不给一个点了没反应的东西
      return `<div class="campaign">${label}</div>`;
    }
    return `<div class="campaign"><a href="${escapeHtml(href)}" rel="noopener noreferrer">${label}</a></div>`;
  }

  const EN_MOON: Record<string, string> = {
    new: 'New moon',
    waxing_crescent: 'Waxing crescent',
    first_quarter: 'First quarter',
    waxing_gibbous: 'Waxing gibbous',
    full: 'Full moon',
    waning_gibbous: 'Waning gibbous',
    last_quarter: 'Last quarter',
    waning_crescent: 'Waning crescent',
  };
  const EN_VIS: Record<string, string> = {
    clear: 'clear',
    fair: 'fair',
    mist: 'light mist',
    fog: 'foggy',
  };
  function agoTextEn(diffMs: number): string {
    const mins = Math.max(0, Math.floor(diffMs / 60_000));
    if (mins < 5) return 'just now';
    if (mins < 60) return `${mins} minutes ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
    const days = Math.floor(hours / 24);
    return `${days} day${days === 1 ? '' : 's'} ago`;
  }

  function renderSeaBlock(db: Db, at: number, tuning: Tuning, lang: LandingLang): string {
    const sea = seaStateAt(at);
    const t = db.tsunamiSummary();
    if (lang === 'en') {
      const tide = sea.tide.stateCode === 'slack' ? 'slack tide' : `${sea.tide.stateCode} tide`;
      const waves =
        t.count === 0
          ? 'No bottle-losing waves have been recorded on this sea yet.'
          : `${t.count} bottle-losing wave${t.count === 1 ? '' : 's'} recorded, most recently ${agoTextEn(at - (t.lastAt ?? at))}, carrying away ${t.totalLost} drifting bottle${t.totalLost === 1 ? '' : 's'} in total.`;
      const campaign = renderCampaign(tuning.campaignLink, tuning.campaignTextI18n?.en || tuning.campaignText);
      return (
        `<div class="surprise"><b>Tideharbor Sea · Day ${sea.day}</b><br>` +
        `Now ${tide}, level ${sea.tide.level}; ${sea.wind.dirCode} wind force ${sea.wind.level}; ` +
        `${EN_MOON[sea.moon.code] ?? sea.moon.code}; visibility ${EN_VIS[sea.visibilityCode] ?? sea.visibilityCode}; water ${sea.waterTempC}°C.<br>${waves}</div>` +
        campaign
      );
    }
    const tide = sea.tide.state === '平' ? '潮水很稳' : `${sea.tide.state}潮`;
    const waves =
      t.count === 0
        ? '这片海还没有记录到损失瓶子的浪。'
        : `这片海记录过 ${t.count} 次损失瓶子的浪，最近一次有损失的是${agoText(at - (t.lastAt ?? at))}，累计有 ${t.totalLost} 个海面上的瓶子被浪带走。`;
    // 活动位：每次渲染都重读 tuning，所以改配置 5 秒生效，不用重启。
    const campaign = renderCampaign(tuning.campaignLink, tuning.campaignText);
    return (
      '<div class="surprise"><b>栖潮海 · 第 ' +
      `${sea.day} 天</b><br>` +
      `此刻${tide}，潮位 ${sea.tide.level}；${sea.wind.dir}风 ${sea.wind.level} 级；` +
      `${sea.moon.name}；能见度${sea.visibility}；水温 ${sea.waterTempC}℃。<br>${waves}</div>` +
      campaign
    );
  }
  function landingPage(db: Db, at: number, tuning: Tuning, lang: LandingLang): string {
    return landingHtml(lang).replace('<!--SEA-->', renderSeaBlock(db, at, tuning, lang));
  }

export interface BottleServerOptions {
  /** 数据文件；`null` 是纯内存（测试用）。 */
  dataFile: string | null;
  /** 种子目录；`null` = 完全没有种子。 */
  seedsDir: string | null;
  log?: (line: string) => void;
}

export interface BottleServer {
  api: Api;
  db: Db;
  seeds: SeedStore;
  /** 还没 listen 的 http.Server，调用方自己决定端口。 */
  server: Server;
  close(): Promise<void>;
}

/**
 * 这次重启算「计划内」还是「意外」。
 *
 * 运维在重启前写下原因，两种写法都行：
 *   · 环境变量 `BOTTLE_TSUNAMI_REASON="上线 v0.2"`
 *   · 往数据目录丢一个 `next-tsunami-reason.txt`（启动时被读走并删除，只对这一次生效）
 *
 * 两个都没有，就记成 `unplanned` —— 那通常意味着崩溃、断电或 OOM，是唯一需要人
 * 事后看一眼的那一类。**没有这个字段，「计划发布」和「意外崩溃」在日志里长得一模一样。**
 */
function consumeTsunamiReason(dataFile: string | null): string | undefined {
  const fromEnv = process.env.BOTTLE_TSUNAMI_REASON?.trim();
  if (fromEnv) return fromEnv;
  if (!dataFile) return undefined;
  const path = resolve(dirname(dataFile), 'next-tsunami-reason.txt');
  try {
    if (!existsSync(path)) return undefined;
    const text = readFileSync(path, 'utf8').trim();
    unlinkSync(path);
    return text || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 装配一个服务端，但不监听端口。`startBottleServer()` 与端到端测试都用它，
 * 所以「测试跑的那一套」和「线上跑的那一套」是同一份代码。
 */
export function createBottleServer(opts: BottleServerOptions): BottleServer {
  const db = opts.dataFile
    ? Db.open(opts.dataFile, { tsunamiReason: consumeTsunamiReason(opts.dataFile) })
    : Db.open(null);
  const seeds = new SeedStore({ dir: opts.seedsDir, log: (line) => opts.log?.(line) });
  seeds.start();
    // 热载 reader 提成局部变量：createApi 和落地页都要用它。
    // 两边必须读同一份文件，否则会出现「额度按新配置、活动位按旧配置」的割裂。
    const tuning = makeTuningReader(tuningPathFor(opts.dataFile));

  const api = createApi(db, {
    seeds,
    // 系统邮件走独立通道：不占捞取额度，也不再由 `/catch` 兜底
    seedChannel: 'mail',
    // 每天几封、全服去重开不开都在这个热载文件里：调参不用重启，因而不用海啸
      tuning,
  });

  const metrics=new Metrics(db,opts.dataFile?resolve(dirname(opts.dataFile),'bottle-metrics.json'):null);

  const server = createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase();
      const path = (req.url ?? '/').split('?')[0] ?? '/';
      const auth = req.headers.authorization ?? '';
      const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : undefined;
      // 真实来源 IP，按可靠性排序：
      //   1. `X-Real-IP` —— 反代用 `header_up X-Real-IP {remote_host}` 设的。
      //      `header_up` 是**覆盖**写，客户端自己伪造的那个会被丢掉（已在本机 Caddy v2.11.7 实测）。
      //   2. `X-Forwarded-For` 的**最后一跳** —— Caddy 默认也会带；取最后一个而不是第一个，
      //      因为前面的是客户端自己写的、可以伪造。实测客户端伪造的 XFF 会被 Caddy 丢掉。
      //   3. 直连地址 —— 没有反代时的兜底。
      //
      // 为什么必须这么干：服务端在反代后面，`socket.remoteAddress` 永远是 127.0.0.1，
      // 于是「按 IP 限流」会退化成「全服共用一个桶」——所有新用户加起来每小时只能开 N 个号。
      const realIpHeader = req.headers['x-real-ip'];
      const realIp = Array.isArray(realIpHeader) ? realIpHeader[0] : realIpHeader;
      const forwarded = req.headers['x-forwarded-for'];
      const chain = Array.isArray(forwarded) ? forwarded.join(',') : forwarded ?? '';
      const hops = chain
        .split(',')
        .map((hop) => hop.trim())
        .filter((hop) => hop !== '');
      const ip =
        (realIp ?? '').trim() || hops[hops.length - 1] || req.socket.remoteAddress || 'unknown';

      let body: unknown;
      if (method === 'POST') {
        const limit = STATIONERY_PATHS.has(path) ? MAX_STATIONERY_BODY : MAX_BODY;
        try {
          body = await readJson(req, limit);
        } catch (error) {
          const tooLarge = error instanceof Error && error.message === 'body too large';
          send(res, 400, {
            error: 'bad_request',
            detailCode: tooLarge ? 'body_too_large' : 'invalid_json',
            ...(tooLarge ? { params: { maxBytes: limit } } : {}),
            message: tooLarge ? '请求太大了。' : '请求体不是 JSON。',
          }, tooLarge);
          return;
        }
      }

      try {
        // 根路径是给「不小心点进来的人」看的：一页静态说明，不是 API。
        // 只认 GET /，且不碰任何鉴权与数据——它必须是这个服务里最安全的一跳。
        //
        // HEAD 也要认：`curl -I`、反代健康检查、部分浏览器预检都发 HEAD，
        // 落到 401 分支会让运维误判「服务挂了」。
        if ((method === 'GET' || method === 'HEAD') && (path === '/' || path === '/index.html')) {
          const lang = resolveLandingLang(req.url ?? '/', req.headers['accept-language']);
          // 把「此刻的海」填进去：页面因此每天都不一样，但依然没有一行 JS
          sendHtml(res, 200, landingPage(db, Date.now(), tuning.current(), lang), method === 'HEAD');
          return;
        }
        // 大屏的数据源。和落地页一样是「纯静态一跳」：不认 token、不碰数据库。
        if ((method === 'GET' || method === 'HEAD') && path === '/stats.json') {
          sendStatsJson(res, method === 'HEAD');
          return;
        }
        // 浏览器顺手要的，给个空图省得日志里一堆 404
        if ((method === 'GET' || method === 'HEAD') && path === '/favicon.ico') {
          res.writeHead(204, { 'cache-control': 'public, max-age=86400' });
          res.end();
          return;
        }

        const started=performance.now();
        const result = api.handle({ method, path, token, ip, body });
        metrics.request(performance.now()-started,result.status);
        send(res, result.status, result.body);
      } catch (error) {
        opts.log?.(`请求处理失败 ${error instanceof Error ? error.name : 'unknown'}`);
        send(res, 500, { error: 'internal', detailCode: 'server_internal', message: '海边出了点问题。' });
      }
    })();
  });

  const noteSweep = setInterval(() => {
    try{db.atomic(()=>db.pruneNotes(Date.now()));}catch{opts.log?.('纸条到期清理暂未完成，下次重试。');}
  }, 60_000);
  noteSweep.unref(); server.once('close', () => clearInterval(noteSweep));
  return {
    api,
    db,
    seeds,
    server,
    close: () =>
      new Promise<void>((done,reject) => {
        seeds.stop();
        clearInterval(noteSweep);
        server.closeAllConnections?.();
        server.close(() => {
          const at=Date.now();
          void metrics.close().then(()=>{
            try{if(opts.dataFile)db.recordDeparture(at);}
            finally{db.close();}
          }).then(done,reject);
        });
      }),
  };
}

/** 监听端口。`port` 传 0 让系统分配，测试用。 */
export async function startBottleServer(
  opts: BottleServerOptions & { port: number; host: string },
): Promise<BottleServer & { port: number; host: string }> {
  const built = createBottleServer(opts);
  try { await new Promise<void>((resolvePromise, reject) => {
    const onError = (error: Error): void => reject(error);
    built.server.once('error', onError);
    built.server.listen(opts.port, opts.host, () => {
      built.server.off('error', onError);
      resolvePromise();
    });
  }); } catch(error) { await built.close(); throw error; }
  const address = built.server.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;
  return { ...built, port, host: opts.host };
}

/** 被 `node server/main.ts` 直接跑时才执行；被 import 时不碰进程。 */
function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
}

async function cli(): Promise<void> {
  const port = Number.parseInt(process.env.PORT ?? '8787', 10);
  const host = process.env.HOST ?? '0.0.0.0';
  const dataFile = resolve(process.env.BOTTLE_DATA ?? resolve(process.cwd(), 'data', 'bottle.sqlite'));
  if(!process.env.BOTTLE_DATA && !existsSync(dataFile) && existsSync(resolve(dirname(dataFile),'bottle.json')))
    throw Error('发现旧 bottle.json，请先用 storage-cli.ts migrate 离线迁移；未创建空海边。');
  /** 种子目录可以挂成 git clone，另由 cron / systemd timer 定时 pull（§13.5）。 */
  const seedsDir = resolve(process.env.BOTTLE_SEEDS_DIR ?? resolve(process.cwd(), 'seeds'));

  const running = await startBottleServer({
    dataFile,
    seedsDir,
    port,
    host,
    log: (line) => console.log(`[bottle] ${line}`),
  });

  const shown = host === '0.0.0.0' ? '127.0.0.1' : host;
  console.log(`[bottle] 海边在 http://${shown}:${running.port}/ ，数据写在 ${dataFile}`);
  console.log('[bottle] 老信的字只在内存里：重启即丢，这是有意的。');
  const stats = running.seeds.stats();
  console.log(`[bottle] 种子 ${stats.count} 封（第 ${stats.generation} 代），目录 ${seedsDir}；改文件会热载，不用重启。`);
  console.log(`[bottle] 运维探针 http://${shown}:${running.port}/health （含 uptime 与种子代次）。`);

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void running.close().then(() => process.exit(0));
    });
  }
}

if (isMain()) void cli();
