import {describe,it,expect,vi} from 'vitest';
import {Db} from '../server/db.ts';
import {createApi,dayIn,sha256} from '../server/app.ts';
import {Deadlines} from '../server/deadlines.ts';
import {NOTE_TTL_MS,REPLY_DRAFT_RETRY_GRACE_MS} from '../shared/contract.ts';

function rig(){
  const db=Db.open(null),clock={at:Date.parse('2026-11-14T12:00:00+08:00')};let n=0;
  const api=createApi(db,{now:()=>clock.at,timeZone:'Asia/Hong_Kong',newToken:()=>`poll_${++n}`,newId:p=>`${p}_${++n}`,ipLimit:1000,
    rules:{sendBase:100,sendCap:100,catchBase:0,catchCap:100,poolDivisor:1,replyCap:100}});
  const call=(path:string,token?:string,body?:unknown)=>api.handle({method:body===undefined?'GET':'POST',path,token,body,ip:'test'});
  const register=(name:string)=>(call('/register',undefined,{hash:sha256(name)}).body as any).token as string;
  return {db,clock,call,register};
}
const reference=(db:Db,hash:string)=>db.letters.filter(l=>l.state==='floating'&&l.body!==''&&l.authorHash!==hash&&!(db.botByClientHash(hash)?.dismissedToday??[]).includes(l.id)).length;

describe('urgent polling CPU regression',()=>{
  it('all three polling endpoints and health avoid enumerating the active or floating sea',()=>{
    const h=rig(),token=h.register('viewer');h.call('/quota',token);
    h.db.atomic(()=>{
      for(let i=0;i<5000;i++)h.db.addLetter({id:'active_'+i,authorHash:'other',body:'letter',createdAt:h.clock.at,state:i%2?'floating':'caught',catcherHash:i%2?null:'someone',caughtAt:i%2?null:h.clock.at,replyWindowUntil:i%2?null:h.clock.at+86_400_000,deliveredCount:0,throws:0});
    });
    const active=vi.spyOn(h.db,'activeLetters').mockImplementation(()=>{throw Error('full active scan');});
    const floating=vi.spyOn(h.db,'floatingLetters').mockImplementation(()=>{throw Error('full floating scan');});
    try{for(let i=0;i<100;i++)for(const path of ['/quota','/mailbox','/notes','/health'])expect(h.call(path,token).status).toBe(200);}
    finally{active.mockRestore();floating.mockRestore();}
  });
  it('pool counts remain exact for own letters, dismissed IDs, catch, reply and failed commits',()=>{
    const h=rig(),a=h.register('a'),b=h.register('b'),c=h.register('c');
    const check=()=>{for(const bot of h.db.bots)expect(h.db.poolSizeFor(bot)).toBe(reference(h.db,bot.clientHash));};
    for(const token of [a,b,c,a,b]){h.call('/throw',token,{body:'a letter'});check();}
    const caught=(h.call('/catch',b,{}).body as any).letterId;check();
    h.call('/dismiss',b,{letterId:caught});check();expect(h.db.poolSizeFor(h.db.bots[1])).toBeLessThan(h.db.floatingLetters().length);
    const held=(h.call('/catch',c,{}).body as any).letterId;check();h.call('/reply',c,{letterId:held,body:'a reply'});check();
    const save=vi.spyOn(h.db,'save').mockReturnValue(false);
    expect(h.call('/throw',a,{body:'failed'}).status).toBe(503);save.mockRestore();check();
  });
  it('health reclaims a reply exactly at its deadline, without a 30-second stale window',()=>{
    const h=rig(),a=h.register('a'),b=h.register('b');h.call('/throw',a,{body:'letter'});
    const id=(h.call('/catch',b,{}).body as any).letterId;
    h.call('/reply/draft',b,{letterId:id,draftKey:'draft'});const row=h.db.letterById(id)!;
    h.clock.at=row.replyDraftDueAt!+REPLY_DRAFT_RETRY_GRACE_MS-1;h.call('/health');expect(row.state).toBe('caught');
    h.clock.at++;h.call('/health');expect(row.replyDraftKey).toBeUndefined();
    if(row.replyWindowUntil&&row.replyWindowUntil>h.clock.at){h.clock.at=row.replyWindowUntil;h.call('/health');}
    expect(row.state).toBe('floating');expect(h.db.poolSizeFor(h.db.bots[1])).toBe(1);
  });
  it('cancelled protection restores the original deadline and stale queue entries cannot expire a new reservation',()=>{
    const h=rig(),a=h.register('a'),b=h.register('b');h.call('/throw',a,{body:'letter'});const id=(h.call('/catch',b,{}).body as any).letterId;
    h.call('/reply/draft',b,{letterId:id,draftKey:'old'});const row=h.db.letterById(id)!,old=row.replyDraftDueAt!+REPLY_DRAFT_RETRY_GRACE_MS;
    h.call('/reply/draft',b,{letterId:id,draftKey:'old',cancel:true});h.clock.at+=1000;
    h.call('/reply/draft',b,{letterId:id,draftKey:'new'});h.clock.at=old;h.call('/health');expect(row.replyDraftKey).toBe('new');
    h.clock.at+=1000;h.call('/health');expect(row.replyDraftKey).toBeUndefined();
  });
  it('failed expiry cleanup is retried on the next request instead of losing its scheduled entry',()=>{
    const h=rig(),a=h.register('a'),b=h.register('b');h.call('/throw',a,{body:'letter'});const id=(h.call('/catch',b,{}).body as any).letterId,row=h.db.letterById(id)!;
    h.clock.at=row.replyWindowUntil!;const save=vi.spyOn(h.db,'save').mockReturnValue(false);expect(h.call('/health').status).toBe(503);expect(row.state).toBe('caught');save.mockRestore();
    expect(h.call('/health').status).toBe(200);expect(row.state).toBe('floating');
  });
  it('note and receipt deadlines are processed at exact TTL while polling returns only the recipient records',()=>{
    const h=rig(),token=h.register('viewer'),hash=sha256('viewer'),due=h.clock.at+100;
    h.db.atomic(()=>{
      for(let i=0;i<500;i++)h.db.addNote({id:'foreign_'+i,letterId:'l',fromHash:'other',toHash:'another',body:'paper',createdAt:due-NOTE_TTL_MS,deliverAt:null,expiresAt:due});
      h.db.addNote({id:'mine',letterId:'l',fromHash:'other',toHash:hash,body:'mine',createdAt:due-NOTE_TTL_MS,deliverAt:null,expiresAt:due});
      h.db.addReceipt({id:'mine',letterId:'l',fromHash:'other',expiresAt:due});
    });
    expect(h.call('/notes',token).body).toMatchObject([{id:'mine'}]);h.clock.at=due;h.call('/health');expect(h.db.notes).toHaveLength(0);expect(h.db.noteReceipts).toHaveLength(0);
  });
  it('timezone formatters are reused without caching a stale calendar date',()=>{
    const spy=vi.spyOn(Intl,'DateTimeFormat');
    try{
      expect(dayIn('Pacific/Honolulu',Date.parse('2026-11-14T09:59:59Z'))).toBe('2026-11-13');
      expect(dayIn('Pacific/Honolulu',Date.parse('2026-11-14T10:00:00Z'))).toBe('2026-11-14');
      for(let i=0;i<100;i++)dayIn('Pacific/Honolulu',Date.parse('2026-11-14T10:00:00Z')+i);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    }finally{spy.mockRestore();}
  });
});

it('deadline heap handles reordered updates, cancellations, identical times and bounded stale entries',()=>{
  const q=new Deadlines();for(let i=0;i<1000;i++)q.set('id_'+i,1000-i);
  q.set('id_1',2000);q.set('id_2',undefined);q.set('id_3',997);
  expect(q.take(1)).toEqual(['id_999']);expect(q.take(1)).toEqual([]);
  for(let i=0;i<500;i++)q.set('moving',3000+i);
  const due=q.take(1000);expect(due).not.toContain('id_1');expect(due).not.toContain('id_2');expect(new Set(due).size).toBe(due.length);
  expect(q.take(2000)).toEqual(['id_1']);expect(q.take(3499)).toEqual(['moving']);expect(q.take(Infinity)).toEqual([]);
});
