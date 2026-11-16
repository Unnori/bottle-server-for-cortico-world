import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createApi, sha256 } from '../server/app.ts';
import { Db } from '../server/db.ts';
import { makeTuningReader } from '../server/tuning.ts';
import { BottleClient, BottleError } from './fixtures/bottle-client.ts';

const HOUR = 3_600_000;
const START = Date.parse('2026-11-14T09:00:00+08:00');
const directories: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const directory of directories.splice(0)) {
    expect(resolve(directory).startsWith(resolve(tmpdir()) + sep + 'bottle-tuning-expiry-')).toBe(true);
    rmSync(directory, { recursive: true, force: true });
  }
});

function fixture(extra: Record<string, unknown> = {}, duration = 4 * HOUR) {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  const directory = mkdtempSync(join(tmpdir(), 'bottle-tuning-expiry-'));
  directories.push(directory);
  const file = join(directory, 'tuning.json');
  const settings = {
    tideOut: { until: new Date(START + duration).toISOString(), blockThrow: true, blockReply: false, text: 'Maintenance.' },
    ...extra,
  };
  writeFileSync(file, JSON.stringify(settings));
  return { file, settings, reader: makeTuningReader(file, {}) };
}

describe('maintenance deadlines are independent of the tuning file cache', () => {
  it('ends a four-hour tide without editing the file and preserves other settings', () => {
    const h = fixture({ sendCap: 9 });
    const original = h.reader.current();
    expect(original.tideOut.blockThrow).toBe(true);
    vi.setSystemTime(START + 4 * HOUR - 1);
    expect(h.reader.current().tideOut.blockThrow).toBe(true);
    vi.setSystemTime(START + 4 * HOUR);
    expect(h.reader.current()).toMatchObject({ sendCap: 9, tideOut: { blockThrow: false, blockReply: false } });
    expect(original.tideOut.blockThrow).toBe(true);
  });

  it('enforces the exact deadline even while the five-second file cache is valid', () => {
    const h = fixture({}, 1_000);
    expect(h.reader.current().tideOut.blockThrow).toBe(true);
    vi.setSystemTime(START + 1_000);
    expect(h.reader.current().tideOut.blockThrow).toBe(false);
  });

  it('expires the cached tide even if the file is removed', () => {
    const h = fixture();
    expect(h.reader.current().tideOut.blockThrow).toBe(true);
    unlinkSync(h.file);
    vi.setSystemTime(START + 4 * HOUR);
    expect(h.reader.current().tideOut.blockThrow).toBe(false);
  });

  it('also expires a maintenance announcement without a file update', () => {
    const h = fixture({ announcement: { id: 'maintenance', text: 'Maintenance.', showUntil: new Date(START + 1_000).toISOString(), level: 'notice' } });
    expect(h.reader.current().announcement?.id).toBe('maintenance');
    vi.setSystemTime(START + 1_000);
    expect(h.reader.current().announcement).toBeNull();
    expect(h.reader.current().tideOut.blockThrow).toBe(true);
  });

  it('honors a hot-loaded extension and clears both flags at the new deadline', () => {
    const h = fixture();
    expect(h.reader.current().tideOut.blockThrow).toBe(true);
    const extended = { ...h.settings, tideOut: { ...h.settings.tideOut, blockReply: true, until: new Date(START + 6 * HOUR).toISOString() } };
    writeFileSync(h.file, JSON.stringify(extended));
    utimesSync(h.file, new Date(START + HOUR), new Date(START + HOUR));
    vi.setSystemTime(START + HOUR);
    expect(h.reader.current().tideOut.blockReply).toBe(true);
    vi.setSystemTime(START + 4 * HOUR);
    expect(h.reader.current().tideOut.blockThrow).toBe(true);
    vi.setSystemTime(START + 6 * HOUR);
    expect(h.reader.current().tideOut).toMatchObject({ blockThrow: false, blockReply: false });
  });

  it('keeps catch and reply available during maintenance, then accepts new letters at expiry', () => {
    const h = fixture();
    const db = Db.open(null);
    try {
      const api = createApi(db, { tuning: h.reader, now: () => Date.now(), ipLimit: 100,
        rules: { sendBase: 20, sendCap: 20, catchBase: 20, catchCap: 20, poolDivisor: 5, replyCap: 20 } });
      const call = (method: string, path: string, token?: string, body?: unknown): any => {
        const response = api.handle({ method, path, token, body, ip: '127.0.0.1' });
        expect(response.status).toBe(200);
        return response.body;
      };
      const a = call('POST', '/register', undefined, { hash: sha256('a') }).token;
      const b = call('POST', '/register', undefined, { hash: sha256('b') }).token;
      db.atomic(() => db.addLetter({ id: 'existing', authorHash: sha256('a'), body: 'Existing letter.',
        createdAt: START, state: 'floating', catcherHash: null, caughtAt: null, replyWindowUntil: null, deliveredCount: 0, throws: 0 }));
      expect(call('POST', '/throw', a, { body: 'New letter.' })).toMatchObject({ ok: false, reason: 'tide_out' });
      expect(db.bots[0].bottlesUsed).toBe(0);
      expect(call('POST', '/catch', b, {})).toMatchObject({ empty: false, letterId: 'existing' });
      expect(call('POST', '/reply', b, { letterId: 'existing', body: 'Reply.' }).ok).toBe(true);
      vi.setSystemTime(START + 4 * HOUR);
      expect(call('POST', '/throw', a, { body: 'New letter.' }).ok).toBe(true);
      expect(db.bots[0].bottlesUsed).toBe(1);
    } finally { db.close(); }
  });

  it.each([false,true])('blocks a new reply without charging or losing its reservation, and resumes at expiry (reserved: %s)', async reserved => {
    const h=fixture({tideOut:{until:new Date(START+1000).toISOString(),blockThrow:false,blockReply:true,text:'Replies paused.'}});
    const db=Db.open(null);
    try {
      const api=createApi(db,{tuning:h.reader,now:()=>Date.now()});
      const call=(path:string,token?:string,body?:unknown)=>api.handle({method:'POST',path,token,body,ip:'test'});
      const a=(call('/register',undefined,{hash:sha256('author')}).body as any).token;
      const b=(call('/register',undefined,{hash:sha256('reader')}).body as any).token;
      const id=(call('/throw',a,{body:'Original.'}).body as any).letterId;
      expect(call('/catch',b,{}).status).toBe(200);
      if(reserved)expect(call('/reply/draft',b,{letterId:id,draftKey:'confirmed'}).status).toBe(200);
      const before={...db.letterById(id)!},used=db.bots[1].repliesMade,activity=db.bots[1].lastQueryAt;
      const client=new BottleClient({base:'http://fixture',token:()=>b,retryDelaysMs:[],fetchImpl:async(input,init)=>{
        const result=call(new URL(String(input)).pathname,b,JSON.parse(String(init?.body)));
        return new Response(JSON.stringify(result.body),{status:result.status});
      }});
      vi.setSystemTime(START+1);
      const send=()=>client.reply(id,'Reply.',reserved?'confirmed':'manual');
      await expect(send()).rejects.toMatchObject({code:'conflict',status:409,message:'Replies paused.'});
      await expect(send()).rejects.toBeInstanceOf(BottleError);
      expect(db.letterById(id)).toEqual(before);
      expect(db.replies).toHaveLength(0);
      expect(db.bots[1].repliesMade).toBe(used);
      expect(db.bots[1].lastQueryAt).toBe(activity);
      vi.setSystemTime(START+1000);
      await expect(send()).resolves.toMatchObject({ok:true});
      expect(db.replies).toHaveLength(1);
      expect(db.bots[1].repliesMade).toBe(used+1);

      writeFileSync(h.file,JSON.stringify({tideOut:{until:new Date(START+HOUR).toISOString(),blockThrow:false,blockReply:true,text:'Paused again.'}}));
      utimesSync(h.file,new Date(START+10_000),new Date(START+10_000));
      vi.setSystemTime(START+10_000);
      expect(h.reader.current().tideOut.blockReply).toBe(true);
      await expect(send()).resolves.toMatchObject({ok:true});
      expect(db.replies).toHaveLength(1);
      expect(db.bots[1].repliesMade).toBe(used+1);
    } finally {db.close();}
  });
});
