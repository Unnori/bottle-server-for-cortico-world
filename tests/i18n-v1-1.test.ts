import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApi, detectLetterLang, sha256 } from '../server/app.ts';
import { Db } from '../server/db.ts';
import { startBottleServer, resolveLandingLang, type BottleServer } from '../server/main.ts';
import { diskRow } from '../server/records.ts';
import { SeedStore } from '../server/seeds.ts';
import { makeTuningReader, type Tuning } from '../server/tuning.ts';
import { checkBody, checkNote, checkTitle, isPseudonym, safePseudonym, weightedLength } from '../shared/text.ts';
import { checkStationery } from '../shared/stationery.ts';
import { seaStateAt, SEA_EPOCH } from '../shared/tide.ts';

const dirs: string[] = [];
const servers: Array<BottleServer & { port: number; host: string }> = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function httpFetch(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Response> {
  return new Promise((done, reject) => {
    const req = request(url, options, async response => {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of response) chunks.push(Buffer.from(chunk));
        const headers = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
        }
        done(new Response(options.method === 'HEAD' || response.statusCode === 204 ? null : Buffer.concat(chunks), {
          status: response.statusCode,
          headers,
        }));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.setTimeout(5_000, () => req.destroy(new Error('Local HTTP test timed out')));
    req.end(options.body);
  });
}

afterEach(async () => {
  while (servers.length) {
    await servers.pop()!.close().catch(() => undefined);
  }
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('v1.1 加权字数与 1.0/1.1 双向兼容', () => {
  it('weightedLength 精准计算中文 1.0、Emoji 1.0、ASCII 0.4（无 300*0.4 浮点误判）', () => {
    expect(weightedLength('')).toBe(0);
    expect(weightedLength('海'.repeat(120))).toBe(120);
    expect(weightedLength('🌊𠮷')).toBe(2);
    expect(weightedLength('a'.repeat(300))).toBe(120);
    expect(weightedLength('a'.repeat(301))).toBe(121);
    expect(weightedLength('Hello, world!')).toBe(6); // 13 * 0.4 = 5.2 -> 6
    expect(weightedLength('海'.repeat(60) + 'a'.repeat(150))).toBe(120);
  });

  it('checkBody / checkTitle / checkNote 默认保守走老协议码点，传 weighted 时放行长英文', () => {
    const enBody = 'Dear friend across the tide, '.repeat(10).trim(); // 289 ASCII chars -> weight 116
    expect(enBody.length).toBeGreaterThan(120);
    expect(enBody.length).toBeLessThanOrEqual(300);
    expect(checkBody(enBody).ok).toBe(false); // 1.0 保守模式拒绝
    expect(checkBody(enBody, 'weighted')).toMatchObject({ ok: true, mode: 'weighted', chars: enBody.length });

    const enTitle = 'A quiet harbor letter under rain'; // 32 ASCII chars -> weight 13
    expect(checkTitle(enTitle).ok).toBe(false);
    expect(checkTitle(enTitle, 'weighted').ok).toBe(true);
    expect(checkTitle('a'.repeat(51), 'weighted').ok).toBe(false);

    const enNote = 'Thank you so much for your warm reply across the evening tide tonight!'; // 70 ASCII -> weight 28
    expect(checkNote(enNote).ok).toBe(false);
    expect(checkNote(enNote, 'weighted').ok).toBe(true);
    expect(checkNote('a'.repeat(101), 'weighted')).toMatchObject({ ok: false, reason: 'too_long', weight: 41 });
  });

  it('1.1 服务端在 Quota 声明 text_limit_v: 2，接收 280 字英文信、英文标题与 80 字英文纸条并可经 SQLite 重启恢复', () => {
    const dir = tempDir('bottle-v11-sqlite-');
    const dbFile = join(dir, 'bottle.sqlite');
    let clock = Date.parse('2026-11-01T10:00:00+08:00');
    let db = Db.open(dbFile, { now: () => clock });
    const api = createApi(db, {
      now: () => clock,
      rules: { sendBase: 5, sendCap: 5, catchBase: 5, catchCap: 5, poolDivisor: 5, replyCap: 5 },
    });

    const regA = api.handle({ method: 'POST', path: '/register', ip: '1.1.1.1', body: { hash: sha256('alice'), lang: 'en' } });
    const regB = api.handle({ method: 'POST', path: '/register', ip: '1.1.1.2', body: { hash: sha256('bob'), lang: 'zh' } });
    const tokenA = (regA.body as { token: string }).token;
    const tokenB = (regB.body as { token: string }).token;

    const quota = api.handle({ method: 'GET', path: '/quota', token: tokenA, ip: '1.1.1.1' });
    expect(quota.status).toBe(200);
    expect((quota.body as { text_limit_v?: number }).text_limit_v).toBe(2);

    const enBody = 'The harbor fog lifted just after sunrise and I remembered the kettle humming on our old wooden shelf. '.repeat(2).trim();
    const enTitle = 'Morning fog over the north pier';
    const thrown = api.handle({
      method: 'POST',
      path: '/throw',
      token: tokenA,
      ip: '1.1.1.1',
      body: { topic: enTitle, body: enBody },
    });
    expect(thrown.status).toBe(200);
    const letterId = (thrown.body as { letterId: string }).letterId;
    expect((thrown.body as { quota: { text_limit_v?: number } }).quota.text_limit_v).toBe(2);

    // 内存中的 lang 准确判为 'en'，但 diskRow 绝不包含 lang
    const letterRow = db.letterById(letterId)!;
    expect(letterRow.lang).toBe('en');
    expect(Object.hasOwn(diskRow('letters', letterRow), 'lang')).toBe(false);

    // B 捞信并回信（也是长英文）
    const caught = api.handle({ method: 'POST', path: '/catch', token: tokenB, ip: '1.1.1.2' });
    expect(caught.status).toBe(200);
    const replied = api.handle({
      method: 'POST',
      path: '/reply',
      token: tokenB,
      ip: '1.1.1.2',
      body: { letterId, body: 'I read your letter beside a warm cup of tea. Wishing you a calm evening across the sea!' },
    });
    expect(replied.status).toBe(200);

    // A 留一张 80 字符英文小纸条（>40 码点，但加权 32 <= 40）
    const enNote = 'Your reply arrived right before dusk — thank you for writing back to me today!';
    expect(enNote.length).toBeGreaterThan(40);
    const noted = api.handle({
      method: 'POST',
      path: '/note',
      token: tokenA,
      ip: '1.1.1.1',
      body: { letterId, body: enNote },
    });
    expect(noted.status).toBe(200);

    // 模拟重启并从 SQLite 重新加载：加权英文小纸条不触发 isNote 校验拒绝
    db.close();
    clock += 1000;
    db = Db.open(dbFile, { now: () => clock });
    const apiAfter = createApi(db, { now: () => clock });
    const notesRes = apiAfter.handle({ method: 'GET', path: '/notes', token: tokenB, ip: '1.1.1.2' });
    expect(notesRes.status).toBe(200);
    expect((notesRes.body as Array<{ body: string }>)[0]?.body).toBe(enNote);
    db.close();
  });
});

describe('v1.1 结构化错误码 detailCode + params 与装饰 reasonCode', () => {
  it('覆盖核心路由 detailCode、params 与 stationery reasonCode', async () => {
    const dir = tempDir('bottle-v11-errors-');
    const seedsDir = join(dir, 'seeds');
    mkdirSync(seedsDir, { recursive: true });
    writeFileSync(join(seedsDir, 's1.json'), JSON.stringify({ id: 'seed_one', body: '海边邮局来信' }));
    const seeds = new SeedStore({ dir: seedsDir });
    seeds.reload();

    const db = Db.open(null);
    let clock = Date.parse('2026-11-01T10:00:00+08:00');
    let tideBlockReply = false;
    const tuning = {
      current: (): Tuning => ({
        ...makeTuningReader(null).current(),
        tideOut: tideBlockReply
          ? {
              until: new Date(clock + 3600_000).toISOString(),
              blockThrow: true,
              blockReply: true,
              text: '海面正在退潮。',
              i18n: { en: 'The tide is going out.' },
            }
          : { until: '', blockThrow: false, blockReply: false, text: '' },
      }),
    };
    const api = createApi(db, {
      now: () => clock,
      seeds,
      seedChannel: 'mail',
      tuning,
      ipLimit: 2,
      ipWindowMs: 60 * 60_000,
      rules: { sendBase: 1, sendCap: 1, catchBase: 1, catchCap: 1, poolDivisor: 5, replyCap: 1 },
    });

    // auth_required & invalid_register_hash & register_rate_limited
    expect(api.handle({ method: 'GET', path: '/quota', ip: '2.2.2.2' }).body).toMatchObject({
      error: 'unauthorized',
      detailCode: 'auth_required',
    });
    expect(api.handle({ method: 'POST', path: '/register', ip: '2.2.2.2', body: { hash: 'bad' } }).body).toMatchObject({
      error: 'bad_request',
      detailCode: 'invalid_register_hash',
    });
    const t1 = (api.handle({ method: 'POST', path: '/register', ip: '2.2.2.2', body: { hash: sha256('u1') } }).body as { token: string }).token;
    const t2 = (api.handle({ method: 'POST', path: '/register', ip: '2.2.2.2', body: { hash: sha256('u2') } }).body as { token: string }).token;
    expect(api.handle({ method: 'POST', path: '/register', ip: '2.2.2.2', body: { hash: sha256('u3') } }).body).toMatchObject({
      error: 'rate_limited',
      detailCode: 'register_rate_limited',
      params: { windowMin: 60, limit: 2 },
    });

    // route_not_found
    expect(api.handle({ method: 'GET', path: '/unknown', token: t1, ip: '2.2.2.2' }).body).toMatchObject({
      error: 'not_found',
      detailCode: 'route_not_found',
    });

    // title_invalid, body_empty, body_not_string, body_too_long, stationery_invalid
    expect(api.handle({ method: 'POST', path: '/throw', token: t1, ip: '2.2.2.2', body: { topic: 'bad\ntitle', body: 'hi' } }).body).toMatchObject({
      error: 'bad_request',
      detailCode: 'title_invalid',
      params: { max: 20 },
    });
    expect(api.handle({ method: 'POST', path: '/throw', token: t1, ip: '2.2.2.2', body: { body: '   ' } }).body).toMatchObject({
      error: 'bad_request',
      detailCode: 'body_empty',
    });
    expect(api.handle({ method: 'POST', path: '/throw', token: t1, ip: '2.2.2.2', body: { body: 123 } }).body).toMatchObject({
      error: 'bad_request',
      detailCode: 'body_not_string',
    });
    expect(api.handle({ method: 'POST', path: '/throw', token: t1, ip: '2.2.2.2', body: { body: 'a'.repeat(301) } }).body).toMatchObject({
      error: 'bad_request',
      detailCode: 'body_too_long',
      params: { max: 120, actual: 121, mode: 'weighted' },
    });
    expect(
      api.handle({
        method: 'POST',
        path: '/throw',
        token: t1,
        ip: '2.2.2.2',
        body: { body: 'hi', stationery: { v: 1, customSvg: '<svg viewBox="0 0 10 10"><script/></svg>' } },
      }).body,
    ).toMatchObject({
      error: 'bad_request',
      detailCode: 'stationery_invalid',
      params: { reasonCode: 'svg_disallowed_element', element: 'script' },
    });

    // stationery check directly
    expect(checkStationery({ v: 1, paper: 'unknown' })).toMatchObject({ ok: false, reasonCode: 'invalid_paper' });

    // 寄信成功后再寄触发 quota_no_bottle
    const letterId = (api.handle({ method: 'POST', path: '/throw', token: t1, ip: '2.2.2.2', body: { body: '第一封信' } }).body as { letterId: string }).letterId;
    expect(api.handle({ method: 'POST', path: '/throw', token: t1, ip: '2.2.2.2', body: { body: '第二封' } }).body).toMatchObject({
      error: 'no_bottle',
      detailCode: 'quota_no_bottle',
    });

    // seed_not_taken / seed_no_reply / sync_invalid / draft_key_invalid / note_id_missing
    expect(api.handle({ method: 'GET', path: '/letter/seed_one', token: t2, ip: '2.2.2.2' }).body).toMatchObject({
      error: 'not_found',
      detailCode: 'seed_not_taken',
    });
    expect(api.handle({ method: 'POST', path: '/reply', token: t2, ip: '2.2.2.2', body: { letterId: 'seed_one', body: 'hi' } }).body).toMatchObject({
      error: 'seed_no_reply',
      detailCode: 'seed_no_reply',
    });
    expect(api.handle({ method: 'POST', path: '/sync', token: t2, ip: '2.2.2.2', body: { noteAcks: 'not-array' } }).body).toMatchObject({
      error: 'bad_request',
      detailCode: 'sync_invalid',
    });
    expect(api.handle({ method: 'POST', path: '/reply/draft', token: t2, ip: '2.2.2.2', body: { letterId, draftKey: '' } }).body).toMatchObject({
      error: 'bad_request',
      detailCode: 'draft_key_invalid',
    });
    expect(api.handle({ method: 'POST', path: '/note/ack', token: t2, ip: '2.2.2.2', body: {} }).body).toMatchObject({
      error: 'bad_request',
      detailCode: 'note_id_missing',
    });

    // B 捞起后遇到退潮挡回信 -> 409 tide_out_reply + i18n
    api.handle({ method: 'POST', path: '/catch', token: t2, ip: '2.2.2.2' });
    tideBlockReply = true;
    expect(api.handle({ method: 'POST', path: '/reply', token: t2, ip: '2.2.2.2', body: { letterId, body: '回信' } }).body).toMatchObject({
      error: 'conflict',
      detailCode: 'tide_out_reply',
      i18n: { en: 'The tide is going out.' },
    });
    tideBlockReply = false;

    // 正常回信，再回触发 already_replied / quota_no_reply
    expect(api.handle({ method: 'POST', path: '/reply', token: t2, ip: '2.2.2.2', body: { letterId, body: '收到啦' } }).status).toBe(200);
    expect(api.handle({ method: 'POST', path: '/reply', token: t2, ip: '2.2.2.2', body: { letterId, body: '再回' } }).body).toMatchObject({
      error: 'no_reply',
      detailCode: 'quota_no_reply',
      params: { cap: 1 },
    });
    // 重投非海啸信 -> repost_tsunami_only
    expect(api.handle({ method: 'POST', path: '/repost', token: t1, ip: '2.2.2.2', body: { letterId } }).body).toMatchObject({
      error: 'conflict',
      detailCode: 'repost_tsunami_only',
    });

    // HTTP 层 invalid_json / body_too_large
    const srv = await startBottleServer({ dataFile: null, seedsDir: null, port: 0, host: '127.0.0.1' });
    servers.push(srv);
    const badJson = await httpFetch(`http://127.0.0.1:${srv.port}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({ error: 'bad_request', detailCode: 'invalid_json' });

    const tooBig = await httpFetch(`http://127.0.0.1:${srv.port}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hash: 'a'.repeat(20 * 1024) }),
    });
    expect(tooBig.status).toBe(400);
    expect(await tooBig.json()).toMatchObject({
      error: 'bad_request',
      detailCode: 'body_too_large',
      params: { maxBytes: 16 * 1024 },
    });
  });
});

describe('v1.1 运维多语种内容（种子/公告/退潮）与注册化名不变性', () => {
  it('种子 i18n 校验、热载指纹递增、经 /letter 与 /sync 透传，且真人信绝不产生 translations', () => {
    const dir = tempDir('bottle-v11-seeds-');
    const seedFile = join(dir, 'post.json');
    writeFileSync(
      seedFile,
      JSON.stringify([
        {
          id: 'harbor_01',
          topic: '北岬雨夜',
          signature: '灯塔值夜人',
          body: '今晚北岬风声很大，灯油还够烧到天亮。',
          i18n: {
            en: {
              topic: 'Rainy night at North Cape',
              signature: 'Lighthouse Watchman',
              body: 'The wind blows hard over North Cape tonight, yet the lamp oil will hold until dawn.',
            },
            bad_lang_key: { body: 'should skip' },
            fr: { body: '' },
            de: { body: 'ok', topic: 'line1\nline2' },
          },
        },
      ]),
    );
    const store = new SeedStore({ dir });
    store.reload();
    expect(store.list()).toHaveLength(1);
    const s = store.get('harbor_01')!;
    expect(s.i18n).toEqual({
      en: {
        topic: 'Rainy night at North Cape',
        signature: 'Lighthouse Watchman',
        body: 'The wind blows hard over North Cape tonight, yet the lamp oil will hold until dawn.',
      },
    });
    expect(store.stats().errors.length).toBeGreaterThanOrEqual(3);
    const gen1 = store.stats().generation;

    // 仅更新英文译文即可触发热载 generation + 1
    writeFileSync(
      seedFile,
      JSON.stringify([
        {
          id: 'harbor_01',
          topic: '北岬雨夜',
          signature: '灯塔值夜人',
          body: '今晚北岬风声很大，灯油还够烧到天亮。',
          i18n: {
            en: {
              topic: 'Rainy night at North Cape',
              signature: 'Lighthouse Watchman',
              body: 'The wind blows hard over North Cape tonight, and the lamp oil will last until sunrise.',
            },
          },
        },
      ]),
    );
    store.reload();
    expect(store.stats().generation).toBe(gen1 + 1);

    const db = Db.open(null);
    const clock = Date.parse('2026-11-01T23:55:00+08:00');
    const api = createApi(db, {
      now: () => clock,
      timeZone: 'Asia/Shanghai',
      seeds: store,
      seedChannel: 'mail',
      tuning: {
        current: () => ({
          ...makeTuningReader(null).current(),
          seedsEnabled: true,
          seedsPerDay: 2,
          seedSlotsMin: 1,
          seedSlotsMax: 1,
          seedDailyChance: 1,
        }),
      },
    });
    const token = (api.handle({ method: 'POST', path: '/register', ip: '3.3.3.3', body: { hash: sha256('reader'), lang: 'en' } }).body as { token: string }).token;

    // /sync 首次与重发均透传 translations
    const sync1 = api.handle({ method: 'POST', path: '/sync', token, ip: '3.3.3.3', body: {} });
    expect(sync1.status).toBe(200);
    const sysMail1 = (sync1.body as { systemMail: { letterId: string; translations?: Record<string, { body: string }> } }).systemMail;
    expect(sysMail1.letterId).toBe('harbor_01');
    expect(sysMail1.translations?.en?.body).toContain('last until sunrise');

    const sync2 = api.handle({ method: 'POST', path: '/sync', token, ip: '3.3.3.3', body: {} });
    const sysMail2 = (sync2.body as { systemMail: { translations?: Record<string, { body: string }> } }).systemMail;
    expect(sysMail2.translations?.en?.body).toContain('last until sunrise');

    const direct = api.handle({ method: 'GET', path: '/letter/harbor_01', token, ip: '3.3.3.3' });
    expect((direct.body as { translations?: Record<string, { body: string }> }).translations?.en?.body).toContain('last until sunrise');

    // 真人信绝不出现 translations
    const token2 = (api.handle({ method: 'POST', path: '/register', ip: '3.3.3.4', body: { hash: sha256('writer') } }).body as { token: string }).token;
    const lid = (api.handle({ method: 'POST', path: '/throw', token: token2, ip: '3.3.3.4', body: { body: '真人来信' } }).body as { letterId: string }).letterId;
    api.handle({ method: 'POST', path: '/catch', token, ip: '3.3.3.3' });
    const humanLetter = api.handle({ method: 'GET', path: `/letter/${lid}`, token, ip: '3.3.3.3' }).body as Record<string, unknown>;
    expect(humanLetter.translations).toBeUndefined();
  });

  it('tuning.json 支持 announcement.i18n、tideOut.i18n、campaignTextI18n 并清洗非法键', () => {
    const dir = tempDir('bottle-v11-tuning-');
    const file = join(dir, 'tuning.json');
    const until = new Date(Date.now() + 3600_000).toISOString();
    writeFileSync(
      file,
      JSON.stringify({
        announcement: {
          id: 'ann-1',
          text: '今晚短时维护',
          i18n: { en: 'Brief maintenance tonight', bad_key: 'drop', fr: '   ', es: 'x'.repeat(301) },
          level: 'notice',
          showUntil: until,
        },
        tideOut: {
          until,
          blockThrow: true,
          blockReply: false,
          text: '海面正在退潮。',
          i18n: { en: 'Low tide — throwing is paused briefly.' },
        },
        campaignLink: 'https://example.test/event',
        campaignText: '海边活动',
        campaignTextI18n: { en: 'Seaside Gathering' },
      }),
    );

    const reader = makeTuningReader(file);
    const t = reader.current();
    expect(t.announcement?.i18n).toEqual({ en: 'Brief maintenance tonight' });
    expect(t.tideOut.i18n).toEqual({ en: 'Low tide — throwing is paused briefly.' });
    expect(t.campaignTextI18n).toEqual({ en: 'Seaside Gathering' });

    const db = Db.open(null);
    const api = createApi(db, { tuning: reader });
    const token = (api.handle({ method: 'POST', path: '/register', ip: '4.4.4.4', body: { hash: sha256('p1') } }).body as { token: string }).token;

    const quota = api.handle({ method: 'GET', path: '/quota', token, ip: '4.4.4.4' }).body as { announcement?: { i18n?: Record<string, string> } };
    expect(quota.announcement?.i18n).toEqual({ en: 'Brief maintenance tonight' });

    const thrown = api.handle({ method: 'POST', path: '/throw', token, ip: '4.4.4.4', body: { body: '测试' } }).body as {
      ok: false;
      reason: string;
      i18n?: Record<string, string>;
    };
    expect(thrown.ok).toBe(false);
    expect(thrown.reason).toBe('tide_out');
    expect(thrown.i18n).toEqual({ en: 'Low tide — throwing is paused briefly.' });
  });

  it('POST /register 首次按 lang 生成中/英化名，重注册严格不改名；detectLetterLang 准确粗判', () => {
    const db = Db.open(null);
    const api = createApi(db);
    const enHash = sha256('english-client');
    const zhHash = sha256('chinese-client');

    const enFirst = api.handle({ method: 'POST', path: '/register', ip: '5.5.5.1', body: { hash: enHash, lang: 'en' } }).body as { pseudonym: string };
    expect(enFirst.pseudonym).toMatch(/^[A-Za-z]+ [A-Za-z]+#\d{4}$/);
    expect(isPseudonym(enFirst.pseudonym)).toBe(true);
    expect(safePseudonym(enFirst.pseudonym, 'A stranger')).toBe(enFirst.pseudonym);
    expect(safePseudonym('bad name', 'A stranger')).toBe('A stranger');

    // 重注册传入 zh 绝不改名
    const enAgain = api.handle({ method: 'POST', path: '/register', ip: '5.5.5.1', body: { hash: enHash, lang: 'zh' } }).body as { pseudonym: string };
    expect(enAgain.pseudonym).toBe(enFirst.pseudonym);

    // 1.0 老客户端不传 lang 生成中文名，后续传 en 也不改名
    const zhFirst = api.handle({ method: 'POST', path: '/register', ip: '5.5.5.2', body: { hash: zhHash } }).body as { pseudonym: string };
    expect(zhFirst.pseudonym).toMatch(/^[\p{Script=Han}]+#\d{4}$/u);
    const zhAgain = api.handle({ method: 'POST', path: '/register', ip: '5.5.5.2', body: { hash: zhHash, lang: 'en' } }).body as { pseudonym: string };
    expect(zhAgain.pseudonym).toBe(zhFirst.pseudonym);

    expect(detectLetterLang('今天海风很轻，适合发呆。')).toBe('zh');
    expect(detectLetterLang('The sea breeze feels calm after the rain.')).toBe('en');
    expect(detectLetterLang('12345 🌊✨')).toBe('other');
  });
});

describe('v1.1 /sea 机器枚举与双语公开落地页', () => {
  it('seaStateAt 输出完整机器枚举并与中文展示一一对应', () => {
    const tideMap = { 涨: 'rising', 退: 'falling', 平: 'slack' } as const;
    const moonMap = {
      新月: 'new',
      娥眉月: 'waxing_crescent',
      上弦: 'first_quarter',
      盈凸: 'waxing_gibbous',
      满月: 'full',
      亏凸: 'waning_gibbous',
      下弦: 'last_quarter',
      残月: 'waning_crescent',
    } as const;
    const windMap = { 北: 'N', 东北: 'NE', 东: 'E', 东南: 'SE', 南: 'S', 西南: 'SW', 西: 'W', 西北: 'NW' } as const;
    const visMap = { 清明: 'clear', 尚可: 'fair', 轻雾: 'mist', 起雾: 'fog' } as const;

    for (let i = 0; i < 96; i++) {
      const s = seaStateAt(SEA_EPOCH + i * 30 * 60_000);
      expect(s.tide.stateCode).toBe(tideMap[s.tide.state]);
      expect(s.moon.code).toBe(moonMap[s.moon.name as keyof typeof moonMap]);
      expect(s.wind.dirCode).toBe(windMap[s.wind.dir as keyof typeof windMap]);
      expect(s.visibilityCode).toBe(visMap[s.visibility as keyof typeof visMap]);
    }
  });

  it('resolveLandingLang 与 GET / 按 Accept-Language 与 ?lang 切换中英落地页，带 Vary 且零泄露', async () => {
    expect(resolveLandingLang('/', undefined)).toBe('zh');
    expect(resolveLandingLang('/', 'zh-CN,zh;q=0.9,en;q=0.8')).toBe('zh');
    expect(resolveLandingLang('/', 'en-US,en;q=0.9,zh;q=0.5')).toBe('en');
    expect(resolveLandingLang('/', 'ja-JP,ja;q=0.9')).toBe('en');
    expect(resolveLandingLang('/?lang=en', 'zh-CN')).toBe('en');
    expect(resolveLandingLang('/?lang=zh', 'en-US')).toBe('zh');

    const dir = tempDir('bottle-v11-landing-');
    writeFileSync(
      join(dir, 'tuning.json'),
      JSON.stringify({
        campaignLink: 'https://example.test/sea',
        campaignText: '栖潮海季末活动',
        campaignTextI18n: { en: 'Tideharbor Seasonal Gathering' },
      }),
    );
    const srv = await startBottleServer({ dataFile: join(dir, 'bottle.sqlite'), seedsDir: null, port: 0, host: '127.0.0.1' });
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;

    // /sea 返回机器码
    const seaRes = await httpFetch(`${base}/sea`);
    expect(seaRes.status).toBe(200);
    const seaJson = (await seaRes.json()) as {
      tide: { stateCode: string };
      moon: { code: string };
      wind: { dirCode: string };
      visibilityCode: string;
    };
    expect(['rising', 'falling', 'slack']).toContain(seaJson.tide.stateCode);
    expect(seaJson.moon.code).toBeTruthy();
    expect(seaJson.wind.dirCode).toBeTruthy();
    expect(seaJson.visibilityCode).toBeTruthy();

    // Accept-Language: en-US 返回英文落地页与英文活动文案
    const enRes = await httpFetch(`${base}/`, { headers: { 'accept-language': 'en-US,en;q=0.9' } });
    expect(enRes.status).toBe(200);
    expect(enRes.headers.get('vary')).toContain('Accept-Language');
    expect(enRes.headers.get('content-security-policy')).toContain("default-src 'none'");
    const enHtml = await enRes.text();
    expect(enHtml).toContain('Message in a Bottle · Relay Service');
    expect(enHtml).toContain('Tideharbor Sea · Day');
    expect(enHtml).toContain('Tideharbor Seasonal Gathering');
    for (const leak of ['8787', '8788', '/srv/', 'bottle.json', 'token', 'sqlite', 'uptime']) {
      expect(enHtml.toLowerCase()).not.toContain(leak.toLowerCase());
    }

    // ?lang=zh 强制中文，?lang=en 强制英文
    const zhOverride = await (await httpFetch(`${base}/?lang=zh`, { headers: { 'accept-language': 'en-US' } })).text();
    expect(zhOverride).toContain('漂流瓶 · 中转服务');
    expect(zhOverride).toContain('栖潮海季末活动');

    const enOverride = await (await httpFetch(`${base}/?lang=en`, { headers: { 'accept-language': 'zh-CN' } })).text();
    expect(enOverride).toContain('Message in a Bottle · Relay Service');
  });
});
