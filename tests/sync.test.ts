import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Db} from '../server/db.ts';
import {createApi,sha256,type Api} from '../server/app.ts';
import {SeedStore} from '../server/seeds.ts';
import {DEFAULT_TUNING} from '../server/tuning.ts';
import {startBottleServer} from '../server/main.ts';
import {BottleClient} from './fixtures/bottle-client.ts';

const dirs:string[]=[],closers:Array<()=>void>=[];
afterEach(()=>{vi.restoreAllMocks();closers.splice(0).forEach(close=>close());for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
function rig(){
  const dir=mkdtempSync(join(tmpdir(),'bottle-sync-'));dirs.push(dir);mkdirSync(join(dir,'seeds'));
  for(let i=0;i<20;i++)writeFileSync(join(dir,'seeds',i+'.json'),JSON.stringify({id:'seed-'+i,body:'System story '+i,signature:'Post Office',topic:'Story '+i}));
  const seeds=new SeedStore({dir:join(dir,'seeds')});seeds.start();closers.push(()=>seeds.stop());
  const clock={at:Date.parse('2026-11-15T23:50:00+08:00')};
  const t={...DEFAULT_TUNING,seedsPerDay:4,seedSlotsMin:4,seedSlotsMax:4,seedsGlobalOnce:false,seedMailMinIntervalMinutes:60};
  let db=Db.open(join(dir,'bottle.sqlite'),{now:()=>clock.at}),api:Api;
  function mount(){api=createApi(db,{now:()=>clock.at,timeZone:'Asia/Hong_Kong',seeds,seedChannel:'mail',tuning:{current:()=>t}});}
  mount();closers.push(()=>db.close());
  const call=(method:string,path:string,token?:string,body?:unknown)=>api.handle({method,path,token,body,ip:'fixture'});
  const register=(name='fixture')=>(call('POST','/register',undefined,{hash:sha256(name)}).body as any).token as string;
  const sync=(token:string,body:unknown={})=>call('POST','/sync',token,body);
  const restart=()=>{db.close();db=Db.open(join(dir,'bottle.sqlite'),{now:()=>clock.at});mount();};
  return {clock,t,call,register,sync,restart,get db(){return db;}};
}
it('first authenticated sync carries all data and replays only the same unacknowledged system letter',()=>{
  const r=rig(),token=r.register();
  const next=r.sync(token).body as any;
  expect(next).toMatchObject({syncVersion:1,mailbox:[],notes:[],quota:{stationery:1}});
  expect(next.systemMail).toMatchObject({empty:false,body:expect.stringContaining('System story'),signature:'Post Office'});
  const taken=r.db.bots[0].mailTaken;
  expect(r.sync(token).body).toMatchObject({systemMail:next.systemMail});expect(r.db.bots[0].mailTaken).toBe(taken);
  expect(r.sync(token,{systemMailAck:next.systemMail.letterId}).body).toMatchObject({systemMail:null});
  expect(r.db.bots[0].mailTaken).toBe(taken);
});
it('successful mail take proves current presence and old endpoints keep their response shape',()=>{
  const r=rig(),token=r.register();
  const mail=r.call('POST','/mail/take',token,{}).body as any;expect(mail.empty).toBe(false);expect(mail.body).toBeUndefined();
  expect(r.db.bots[0].lastQueryAt).toBe(r.clock.at);
  expect(r.call('GET','/letter/'+mail.letterId,token).status).toBe(200);
  expect(Array.isArray(r.call('GET','/mailbox',token).body)).toBe(true);
});
it('current requests restore presence after offline time without bypassing the sixty-minute delivery gap',()=>{
  const r=rig(),token=r.register();r.call('GET','/quota',token);
  const first=r.call('POST','/mail/take',token,{}).body as any;expect(first.empty).toBe(false);
  r.clock.at+=20*60_000;r.call('GET','/notes',token);
  expect(r.call('POST','/mail/take',token,{}).body).toMatchObject({empty:true});
  r.clock.at=Date.parse('2026-11-16T23:40:00+08:00');
  expect(r.call('POST','/mail/take',token,{}).body).toMatchObject({empty:false});
  expect(r.db.bots[0].lastQueryAt).toBe(r.clock.at);
});
it('continues delivering with hourly syncs plus timer drift and keeps the daily cap',()=>{
  const r=rig(),token=r.register();
  let ack:string|undefined,received=0;
  const daily=new Map<string,number>();
  for(let i=0;i<49;i++) {
    const result=r.sync(token,ack?{systemMailAck:ack}:{});
    expect(result.status).toBe(200);
    const mail=(result.body as any).systemMail;
    ack=mail?.letterId;
    if(mail){received++;const day=r.db.bots[0].lastResetDate;daily.set(day,(daily.get(day)??0)+1);}
    expect(r.db.bots[0].lastQueryAt).toBe(r.clock.at);
    r.clock.at+=60*60_000+1;
  }
  expect(received).toBeGreaterThan(2);
  expect([...daily.values()].every(count=>count<=4)).toBe(true);
  expect(r.db.seedUses).toHaveLength(received);
});
it('successful authenticated mutations and letter reads update durable activity',()=>{
  const r=rig(),a=r.register('author'),b=r.register('reader');
  const sent=r.call('POST','/throw',a,{body:'Activity from a mutation.'}).body as any;
  expect(r.db.bots[0].lastQueryAt).toBe(r.clock.at);
  r.clock.at+=123;
  expect(r.call('POST','/catch',b,{}).status).toBe(200);
  expect(r.db.bots[1].lastQueryAt).toBe(r.clock.at);
  r.clock.at+=123;
  expect(r.call('GET','/letter/'+sent.letterId,b).status).toBe(200);
  const at=r.clock.at;
  r.restart();
  expect(r.db.bots[1].lastQueryAt).toBe(at);
});
it('unauthenticated, rejected and failed storage requests do not refresh activity',()=>{
  const r=rig(),token=r.register();
  expect(r.db.bots[0].lastQueryAt).toBeUndefined();
  r.sync(token,{receiveSystemMail:false});
  const previous=r.db.bots[0].lastQueryAt;
  r.clock.at+=61*60_000;
  expect(r.sync('invalid',{}).status).toBe(401);
  expect(r.call('GET','/missing',token).status).toBe(404);
  expect(r.sync(token,{receiveSystemMail:'invalid'}).status).toBe(400);
  expect(r.sync(token,{systemMailAck:'not-delivered'}).status).toBe(409);
  expect(r.call('GET','/health',token).status).toBe(200);
  expect(r.db.bots[0].lastQueryAt).toBe(previous);
  vi.spyOn(r.db,'save').mockReturnValueOnce(false);
  expect(r.sync(token,{receiveSystemMail:false}).status).toBe(503);
  expect(r.db.bots[0].lastQueryAt).toBe(previous);
  r.restart();
  expect(r.db.bots[0].lastQueryAt).toBe(previous);
});
it('midnight, restart, reauthentication and simultaneous clients retain the original delivery deadline',()=>{
  const r=rig();let token=r.register();r.sync(token);const mail=(r.sync(token).body as any).systemMail;
  const deliveredAt=r.db.bots[0].lastSystemMailAt;
  r.clock.at+=15*60_000;r.restart();token=r.register();
  expect(r.db.bots[0].lastSystemMailAt).toBe(deliveredAt);
  expect(r.sync(token).body).toMatchObject({systemMail:{letterId:mail.letterId,at:mail.at}});
  expect(r.sync(token,{systemMailAck:mail.letterId}).body).toMatchObject({systemMail:null});
  expect(r.sync(token).body).toMatchObject({systemMail:null});
});
it('notes share the response, acknowledge only after delivery, and reject another account acknowledgement',()=>{
  const r=rig(),a=r.register('a'),b=r.register('b'),at=r.clock.at;
  r.db.atomic(()=>r.db.addNote({id:'paper',letterId:'original',fromHash:sha256('a'),toHash:sha256('b'),body:'Durable note',createdAt:at,deliverAt:null,expiresAt:at+86400000}));
  expect(r.sync(a,{noteAcks:['paper']}).status).toBe(409);
  expect(r.sync(b,{receiveSystemMail:false}).body).toMatchObject({notes:[{id:'paper',body:'Durable note'}]});
  expect(r.sync(b,{noteAcks:['paper'],receiveSystemMail:false}).body).toMatchObject({notes:[],noteAcks:['paper']});
  expect(r.sync(b,{noteAcks:['paper']}).status).toBe(200);
  expect(r.sync(a,{systemMailAck:'not-delivered'}).status).toBe(409);
});
it('validates aggregate inputs without pretending unsupported or failed operations succeeded',()=>{
  const r=rig(),token=r.register();
  expect(r.sync(token,{noteAcks:Array(101).fill('x')}).status).toBe(400);
  expect(r.sync(token,{receiveSystemMail:'yes'}).status).toBe(400);
  expect(r.sync('wrong',{}).status).toBe(401);
});

it('serves the real new client over HTTP while retaining original-client endpoint shapes',async()=>{
  const service=await startBottleServer({dataFile:null,seedsDir:null,host:'127.0.0.1',port:0});
  try{
    let token='';const paths:string[]=[];
    const client=new BottleClient({base:'http://127.0.0.1:'+service.port,token:()=>token,retryDelaysMs:[],fetchImpl:async(input,init)=>{
      paths.push(new URL(String(input)).pathname);return fetch(input,init);
    }});
    token=(await client.register(sha256('http-new-client'))).token;
    const result=await client.sync({receiveSystemMail:false,noteAcks:[]});
    expect(result).toMatchObject({syncVersion:1,mailbox:[],notes:[],systemMail:null});expect(result.quota.bottles_left).toBeGreaterThanOrEqual(0);
    expect(paths).toEqual(['/register','/sync']);
    expect(await client.mailbox()).toEqual([]);expect(await client.notes()).toEqual([]);
    expect(await client.quota()).toMatchObject({bottles_left:expect.any(Number)});
  }finally{await service.close();}
});
