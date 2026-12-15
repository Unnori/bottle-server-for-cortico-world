import {afterEach,expect,it,vi} from 'vitest';
import {mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {createApi,dayIn,sha256,type Api} from '../server/app.ts';
import {Db,parseSnapshot,type LetterRow} from '../server/db.ts';
import {effectiveWait,encountered} from '../server/drift.ts';
import {successorId} from '../server/original.ts';
import {collectRealStats} from '../server/stats.ts';
import {snapshotForBackup,migrateDatabase} from '../server/storage-cli.ts';
import {DEFAULT_TUNING} from '../server/tuning.ts';
import {originalMessage,type OriginalProof,type OriginalSync,type ThrowRes,type RepostRes} from '../shared/contract.ts';

const HOUR=3600000,owner=sha256('reply-landing:'+sha256('author'));
const art={v:2 as const,paper:'grid' as const,paperColor:'#FFEABB',decorations:[
  {doodle:'rain-cloud',color:'#456789',x:15,y:20,width:25,rotation:30,opacity:.3,layer:'behind' as const,z:1},
  {doodle:'paper-plane',color:'#995566',x:80,y:85,width:15,rotation:-10,opacity:.25,layer:'front' as const,z:0,flipX:true},
]};
const paper={topic:'TITLE-CANARY',body:'ORIGINAL-CANARY',stationery:art};
const instruction=(operation:string=randomUUID())=>({writer:'bot' as const,operation,owner});
const cleanup:Array<()=>void>=[];
afterEach(()=>{vi.restoreAllMocks();for(const close of cleanup.splice(0))close();});

function sea(){
  const dir=mkdtempSync(join(tmpdir(),'p11-original-'));
  let file=join(dir,'sea.sqlite'),db:Db,api:Api;
  const clock={at:Date.parse('2026-10-26T10:00:00Z')},tide={...DEFAULT_TUNING.tideOut,blockThrow:false};
  const rules={sendBase:100,sendCap:100,catchBase:10,catchCap:100,poolDivisor:5,replyCap:10,maxThrows:8};
  const draw={value:0,rolls:[] as number[]};
  const plan={maintenance:undefined as import('../server/tuning.ts').MaintenancePlan|undefined};
  function mount(){
    db=Db.open(file,{now:()=>clock.at});
    api=createApi(db,{now:()=>clock.at,timeZone:'UTC',rules,ipLimit:1000,random:()=>draw.rolls.shift()??draw.value,
      tuning:{current:()=>({...DEFAULT_TUNING,...plan,replyWindowHours:24,tideOut:tide,seedsEnabled:false})}});
  }
  mount();
  cleanup.push(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const call=(path:string,token?:string,body?:unknown)=>api.handle({method:body===undefined?'GET':'POST',path,token,body,ip:'fixture'});
  const register=(name:string)=>(call('/register',undefined,{hash:sha256(name)}).body as {token:string}).token;
  const a=register('author'),b=register('holder');
  function send(original=instruction(),input:object=paper){
    const response=call('/throw',a,{...input,original});
    expect(response.status).toBe(200);
    const {letterId,delivery}=response.body as ThrowRes;
    expect(delivery?.proof).toMatchObject({v:1,root:letterId,issuer:letterId,writer:original.writer});
    return {id:letterId,proof:delivery!.proof!,operation:original.operation};
  }
  const legacy=()=>(call('/throw',a,paper).body as ThrowRes).letterId;
  const sync=(extra:object={})=>(call('/sync',a,{originals:{owner,...extra}}).body as {originals:OriginalSync}).originals;
  const cast=(letterId:string,proof?:OriginalProof,input:object=paper,extra:object={})=>
    call('/repost/confirmed',a,{letterId,...input,original:{...instruction(),proof,free:true,...extra}});
  function restart(backup=false){
    db.close();
    if(backup){
      const json=join(dir,'backup.json');
      writeFileSync(json,JSON.stringify(snapshotForBackup(Db.readRaw(file))));
      file=join(dir,'migrated.sqlite');migrateDatabase(json,file);
    }
    mount();
  }
  const stats=()=>collectRealStats(db,null,{timeZone:'UTC',today:dayIn('UTC',clock.at),at:clock.at});
  const row=(id:string)=>db.letterById(id)!;
  const disk=()=>readdirSync(dir).map(name=>readFileSync(join(dir,name)).toString('utf8')).join('');
  return {a,b,clock,tide,plan,rules,draw,call,send,legacy,cast,sync,restart,stats,row,disk,register,get db(){return db;}};
}

it('separates a parent operation from legacy submissions and keeps authorship off the receiving shore',()=>{
  const h=sea(),original={...instruction(),writer:'parent'};
  const result=h.call('/throw/parent',h.a,{...paper,original}).body as ThrowRes;
  expect(result.delivery?.proof?.writer).toBe('parent');
  expect(h.call('/throw',h.a,{...paper,original:{...original,writer:'bot'}}).status).toBe(409);
  const letterId=result.letterId;
  expect(h.call('/throw/parent',h.a,{...paper,original}).body).toMatchObject({letterId,repeated:true});
  const caught=h.call('/catch',h.b,{}).body;
  expect(caught).toMatchObject({letterId,quota:{firstCatch:false}});
  expect(JSON.stringify([caught,h.call('/letter/'+letterId,h.b).body])).not.toMatch(/parent"|privateReply|originalWriter/);
  expect(h.call('/reply',h.b,{letterId,body:'PRIVATE-REPLY'}).status).toBe(200);
  expect(h.call('/mailbox',h.a).body).toEqual([]);
  expect(h.call('/sync',h.a,{}).body).toMatchObject({mailbox:[]});
  expect(h.call('/sync',h.a,{replyLanding:{owner,acks:[],privateReplies:true}}).body)
    .toMatchObject({mailbox:[{letterId,body:'PRIVATE-REPLY',receipt:{private:true}}]});
  h.restart();
  expect(h.disk()).not.toMatch(/ORIGINAL-CANARY|PRIVATE-REPLY|TITLE-CANARY|rain-cloud/);
});

it.each(['unserved','served','tomorrow'] as const)('settles a lost allocation exactly once: %s',mode=>{
  const h=sea(),letterId=h.legacy();
  h.call('/catch',h.b,{});
  if(mode==='served')expect(h.call('/letter/'+letterId,h.b).status).toBe(200);
  h.restart();
  if(mode==='tomorrow'){
    h.clock.at+=15*HOUR;
    h.call('/quota',h.b);
    h.db.atomic(()=>{h.db.editBot(h.db.botByClientHash(sha256('holder'))!).catchesUsed=1;});
  }
  for(let i=0;i<2;i++){
    expect(h.call('/dismiss',h.b,{letterId,offshore:true}).status).toBe(200);
    expect(h.db.botByClientHash(sha256('holder'))?.catchesUsed).toBe(mode==='unserved'?0:1);
    expect(h.row(letterId)).toMatchObject({deliveredCount:1,throws:0});
  }
});

it('limits only new throws at ebb; time alone cannot confirm the end of maintenance',()=>{
  const h=sea(),start=h.clock.at+24*HOUR,original=instruction();
  h.plan.maintenance={id:'window',startsAt:new Date(start).toISOString(),endsAt:new Date(start+HOUR).toISOString(),status:'planned'};
  const sent=h.send(original);
  expect(h.call('/quota',h.a).body).toMatchObject({maintenance:{phase:'forecast',blockThrow:false}});
  h.clock.at=start-900_000;
  expect(h.call('/throw',h.a,{...paper,original}).body).toMatchObject({letterId:sent.id,repeated:true});
  expect(h.call('/throw',h.a,paper).body).toMatchObject({reason:'tide_out',quota:{maintenance:{phase:'ebb'}}});
  expect(h.call('/catch',h.b,{}).body).toMatchObject({letterId:sent.id});
  h.clock.at=start+2*HOUR;
  expect(h.call('/quota',h.a).body).toMatchObject({maintenance:{phase:'maintenance'}});
  for(const status of ['cancelled','completed'] as const){
    h.plan.maintenance.status=status;
    expect(h.call('/quota',h.a).body).toMatchObject({maintenance:{phase:status,blockThrow:false}});
  }
});

it('issues only to the author, deduplicates the first operation and never stores content, digest, signature or private key',()=>{
  const h=sea(),{id,operation,proof}=h.send();
  const duplicate=h.call('/throw',h.a,{original:instruction(operation),body:'a different draft'});
  expect(duplicate.body).toMatchObject({letterId:id,repeated:true,delivery:{operation,proof}});
  expect(h.row(id).body).toBe(paper.body);
  expect(h.sync({operation,recover:[id]})).toMatchObject({delivery:{letterId:id,operation,proof},recovered:[{letterId:id,proof}]});
  expect(h.call('/sync',h.b,{originals:{owner,operation,recover:[id]}}).status).toBe(400);
  expect(h.call('/sync',h.b,{originals:{owner:sha256('reply-landing:'+sha256('holder')),operation,recover:[id]}}).body)
    .toMatchObject({originals:{recovered:[],losses:[]}});
  expect(h.call('/sync',h.a,{originals:{owner,operation,body:'do not sign'}}).status).toBe(400);
  expect(h.call('/sync',h.a,{originals:{owner,recover:Array(33).fill(id)}}).status).toBe(400);
  expect(h.call('/throw',h.a,{original:{...instruction(),writer:'parent'},...paper}).status).toBe(400);
  expect(h.stats().throwActionsToday).toBe(1);
  const backup=snapshotForBackup(h.db),data=JSON.stringify(backup)+h.disk();
  for(const canary of [paper.body,paper.topic,operation,proof.signature,'rain-cloud','FFEABB','stationery','PRIVATE KEY',
    sha256(paper.body),sha256(originalMessage(owner,proof,h.row(id)))])expect(data).not.toContain(canary);
  expect(backup.letters[0]).toMatchObject({originalVersion:1,originalKey:proof.key,body:''});
  expect(()=>parseSnapshot({...backup,letters:[{...backup.letters[0],originalVersion:2}]})).toThrow();
  h.restart(true);
  const recovered=h.sync({operation,recover:[id]});
  expect(recovered.delivery).toEqual({operation,letterId:id,at:h.row(id).createdAt});
  expect(recovered.recovered).toEqual([]);
  expect(h.call('/throw',h.a,{original:instruction(operation),...paper}).body).toMatchObject({repeated:true,letterId:id});
  expect(h.db.letters).toHaveLength(1);
  expect(h.cast(id,proof).status).toBe(200);
});

it('checks the entire accepted rendition, family, service key, writer, version and correspondence before spending eligibility',()=>{
  const h=sea(),other=sea(),intent=instruction();
  const {id,proof}=h.send(intent),foreign=other.send(intent),second=h.send();
  expect(foreign.id).toBe(id);
  h.restart();
  for(const wrong of [undefined,foreign.proof,second.proof,{...proof,issuer:second.id},{...proof,root:second.id},
    {...proof,v:2},{...proof,signature:'A'.repeat(86)},{...proof,writer:'bridge'}]){
    expect(h.cast(id,wrong as OriginalProof).status).toBe(409);
  }
  for(const change of [{body:'new text'},{topic:'different'},{topic:undefined},{stationery:undefined},
    {stationery:{...art,paperColor:'#123456'}},{stationery:{...art,decorations:[...art.decorations].reverse()}},
    {stationery:{...art,decorations:[art.decorations[0],{...art.decorations[1],flipX:false}]}}])
    expect(h.cast(id,proof,{...paper,...change}).status).toBe(409);
  for(const change of [{owner:sha256('wrong')},{free:false},{writer:'bridge'},{writer:'parent'},{operation:'x'}])
    expect(h.cast(id,proof,paper,change).status).toBe(409);
  expect(h.call('/repost',h.b,{letterId:id,...paper}).status).toBe(404);
  expect(h.call('/repost',h.a,{letterId:id,...paper}).status).toBe(409);
  expect(h.sync().losses).toContainEqual({letterId:id,signed:true,free:true});
  expect(h.db.letters).toHaveLength(2);
  const accepted=h.cast(id,proof,{topic:` ${paper.topic} `,body:` ${paper.body} `,stationery:{...art,paperColor:'#ffeabb'}});
  expect(accepted.status).toBe(200);
  expect(h.row((accepted.body as RepostRes).letterId)).toMatchObject({body:paper.body,topic:paper.topic,originalRoot:id});
});

it('binds the absence of a title and retains the external writer class',()=>{
  const h=sea(),original={...instruction(),writer:'bridge'};
  const sent=h.call('/throw',h.a,{original,body:paper.body}).body as ThrowRes;
  const proof=sent.delivery!.proof!;
  h.restart();
  expect(h.cast(sent.letterId,proof,{body:paper.body,topic:'added'},{writer:'bridge'}).status).toBe(409);
  expect(h.cast(sent.letterId,proof,{body:paper.body}).status).toBe(409);
  expect(h.cast(sent.letterId,proof,{body:paper.body},{writer:'bridge'}).body).toMatchObject({delivery:{proof:{writer:'bridge'}}});
});

it('keeps 70 hours through a three-day outage, a failed commit, a retry, another key rotation and a second independent loss',()=>{
  const h=sea(),start=h.clock.at,{id,proof}=h.send();
  h.clock.at+=70*HOUR;h.db.recordDeparture(h.clock.at);
  h.clock.at+=72*HOUR;h.restart();h.restart();
  expect(h.row(id).waitingMs).toBe(70*HOUR);
  expect(h.db.tsunami.totalLost).toBe(1);
  h.clock.at+=365*24*HOUR;
  h.rules.sendCap=h.rules.catchCap=0;
  h.tide.blockThrow=true;
  expect(h.cast(id,proof).body).toMatchObject({ok:false,reason:'tide_out'});
  expect(h.sync().losses[0]).not.toHaveProperty('successor');
  h.tide.blockThrow=false;
  vi.spyOn(h.db,'save').mockReturnValueOnce(false);
  expect(h.cast(id,proof).status).toBe(503);
  expect(h.db.activeLetters()).toHaveLength(0);
  const operation=randomUUID();
  const next=h.cast(id,proof,paper,{operation}).body as RepostRes;
  expect(next).toMatchObject({ok:true,free:true,quota:{bottles_left:0,catches_left:0},delivery:{operation,proof:{root:id}}});
  expect(next.delivery!.proof!.key).not.toBe(proof.key);
  expect(h.row(next.letterId)).toMatchObject({firstSentAt:start,createdAt:h.clock.at,waitingMs:70*HOUR,deliveredCount:0});
  expect(h.stats()).toMatchObject({compensatedToday:1,thrownToday:0,actualCatchesToday:0,throwActionsToday:0,catchActionsToday:0});
  expect(h.sync({pending:{letterId:id,operation}}).losses[0].successor).toEqual(next.delivery);
  expect(h.cast(id,proof).body).toMatchObject({repeated:true,letterId:next.letterId});
  h.clock.at+=2*HOUR;
  expect(effectiveWait(h.row(next.letterId),h.clock.at)).toBe(72*HOUR);
  h.call('/quota',h.b); // last known live instant, not the next startup
  h.clock.at+=24*HOUR;h.restart();
  expect(h.row(next.letterId).waitingMs).toBe(72*HOUR);
  const third=h.cast(next.letterId,proof).body as RepostRes;
  expect(third).toMatchObject({ok:true,free:true});
  expect(h.row(third.letterId).waitingMs).toBe(72*HOUR);
  h.tide.blockThrow=true;
  expect(h.call('/repost',h.a,{letterId:id}).body).toMatchObject({letterId:next.letterId,repeated:true});
  expect(h.db.activeLetters().map(l=>l.id)).toEqual([third.letterId]);
  expect(h.stats()).toMatchObject({compensatedTotal:2,catchCountTotal:0});
});

it('uses the same inherited wait for the 72-hour gate and longest-wait comparison; only the final choice counts',()=>{
  const h=sea(),old=h.send();
  h.clock.at+=240*HOUR;h.db.recordDeparture(h.clock.at);
  h.clock.at+=7*24*HOUR;h.restart();
  const first=h.legacy(),second=h.legacy();
  const longest=(h.cast(old.id,old.proof).body as RepostRes).letterId;
  expect(effectiveWait(h.row(longest),h.clock.at)).toBe(240*HOUR);
  h.clock.at+=72*HOUR;
  expect(h.call('/catch',h.b,{}).body).toMatchObject({letterId:longest});
  expect(h.row(first).deliveredCount+h.row(second).deliveredCount).toBe(0);
  expect(h.stats()).toMatchObject({actualCatchesToday:1,catchCountTotal:1,catchActionsToday:1});
});

it.each([
  {name:'72 hours less one millisecond',wait:72*HOUR-1,chance:0,replace:false},
  {name:'exactly 72 hours, enter comparison',wait:72*HOUR,chance:.49999,replace:true},
  {name:'exactly 72 hours, keep the random draw',wait:72*HOUR,chance:.5,replace:false},
  {name:'two eligible letters',wait:72*HOUR,chance:0,replace:false,short:true},
  {name:'a previous allocation without a crack',wait:72*HOUR,chance:0,replace:false,met:true},
])('C1 checks only the actual draw: $name',({wait,chance,replace,short,met})=>{
  const h=sea(),longest=h.legacy();
  h.clock.at+=4*HOUR;
  if(!short)h.legacy();
  h.clock.at+=2*HOUR;
  const drawn=h.legacy();
  if(met){
    h.draw.rolls.push(.99);
    const previous=h.call('/catch',h.b,{});
    expect(previous.body).toMatchObject({letterId:drawn});
    expect(h.call('/dismiss',h.b,{}).status).toBe(200);
    expect(h.row(drawn)).toMatchObject({state:'floating',throws:0,deliveredCount:1});
  }
  h.clock.at+=wait;
  h.draw.rolls.push(.99,chance,0,0);
  expect(h.call('/catch',h.b,{}).body).toMatchObject({letterId:replace?longest:drawn});
  expect(h.stats()).toMatchObject({actualCatchesToday:1,catchActionsToday:1,catchCountTotal:met?2:1});
});

it('C1 never borrows a third candidate from the catcher, a holder or a return made today',()=>{
  const h=sea(),holder=h.register('temporary-reader');
  const own=(h.call('/throw',h.b,paper).body as ThrowRes).letterId;
  const held=h.legacy(),returned=h.legacy();
  h.clock.at+=20*HOUR;
  const other=h.legacy();
  h.clock.at+=HOUR;
  const draw=h.legacy();
  h.clock.at+=72*HOUR;
  h.draw.rolls.push(.25,.99);
  expect(h.call('/catch',holder,{}).body).toMatchObject({letterId:held});
  h.draw.rolls.push(0,.99);
  expect(h.call('/catch',h.b,{}).body).toMatchObject({letterId:returned});
  expect(h.call('/dismiss',h.b,{letterId:returned}).status).toBe(200);
  h.draw.rolls.push(.99,0,0,0);
  expect(h.call('/catch',h.b,{}).body).toMatchObject({letterId:draw});
  expect(h.row(own).deliveredCount+h.row(other).deliveredCount).toBe(0);
  expect(h.row(held).state).toBe('caught');
  expect(h.row(returned)).toMatchObject({state:'floating',deliveredCount:1});
  expect(h.stats()).toMatchObject({actualCatchesToday:3,catchActionsToday:3});
});

it('C1 samples two different alternatives and can retain the original as the longest wait',()=>{
  const h=sea(),first=h.legacy();
  h.clock.at+=HOUR;
  const second=h.legacy();
  h.clock.at+=HOUR;
  const third=h.legacy();
  h.clock.at+=72*HOUR;
  h.draw.rolls.push(0,.1,0,0);
  expect(h.call('/catch',h.b,{}).body).toMatchObject({letterId:first});
  expect(h.row(second).deliveredCount+h.row(third).deliveredCount).toBe(0);
  expect(h.draw.rolls).toEqual([]);
});

it.each([0,.49999,.5,.999])('breaks a tie only between the longest waits at %s',roll=>{
  const h=sea(),one=h.legacy(),two=h.legacy();
  h.clock.at+=HOUR;
  const drawn=h.legacy();
  h.clock.at+=72*HOUR;
  h.draw.rolls.push(.99,0,0,0,roll);
  expect(h.call('/catch',h.b,{}).body).toMatchObject({letterId:roll<.5?one:two});
  expect(h.row(one).deliveredCount+h.row(two).deliveredCount).toBe(1);
  expect(h.row(drawn).deliveredCount).toBe(0);
});

it('does not promote an orphaned legacy successor to a proven first encounter',()=>{
  const h=sea(),old=h.legacy(),orphan=successorId('unavailable-predecessor');
  h.db.atomic(()=>h.db.addLetter({...h.row(old),id:orphan}));
  h.clock.at+=90*HOUR;h.db.recordDeparture(h.clock.at);h.restart();
  expect(encountered(h.row(orphan))).toBe('unknown');
  const child=(h.cast(orphan).body as RepostRes).letterId;
  expect(encountered(h.row(child))).toBe('unknown');
  h.legacy();h.clock.at+=HOUR;
  const drawn=h.legacy();
  h.clock.at+=72*HOUR;
  h.draw.rolls.push(.99,0,0,0);
  expect(h.call('/catch',h.b,{}).body).toMatchObject({letterId:drawn});
  expect(h.row(child).deliveredCount).toBe(0);
  h.draw.rolls=[0];
  expect(h.call('/catch',h.register('another-reader'),{}).body).toMatchObject({letterId:child});
  expect(encountered(h.row(child))).toBe(true);
});

it('excludes held time and downtime, inherits cracks and counts an assignment even if the text was never fetched',()=>{
  const h=sea(),{id,proof}=h.send();
  h.clock.at+=12*HOUR;
  expect(h.call('/catch',h.b,{}).body).toMatchObject({letterId:id});
  h.clock.at+=6*HOUR;
  expect(h.call('/dismiss',h.b,{letterId:id}).body).toMatchObject({throws:1});
  h.clock.at+=3*HOUR;
  const nextHolder=h.register('another');
  expect(h.call('/catch',nextHolder,{}).body).toMatchObject({letterId:id});
  h.clock.at+=HOUR;h.restart();
  expect(h.sync().losses).toEqual([]);
  expect(h.cast(id,proof).status).toBe(409);
  expect(h.call('/dismiss',nextHolder,{letterId:id,offshore:true}).body).toMatchObject({offshore:true,counted:false});
  const next=h.cast(id,proof).body as RepostRes;
  expect(h.row(next.letterId)).toMatchObject({throws:1,deliveredCount:0,priorEncounter:true,waitingMs:15*HOUR});
  expect(h.stats()).toMatchObject({catchCountTotal:2,compensatedTotal:1});
  expect(h.sync().losses[0]).toEqual({letterId:id,signed:true,free:true,successor:{letterId:next.letterId,at:h.clock.at}});
});

it.each(['expire','reply'] as const)('waits for an offshore reservation past the original window: %s',mode=>{
  const h=sea(),{id,proof}=h.send();
  h.call('/catch',h.b,{});
  h.clock.at+=23*HOUR;
  expect(h.call('/reply/draft',h.b,{letterId:id,draftKey:'retry'}).status).toBe(200);
  h.clock.at+=2*HOUR;h.restart();
  expect(h.cast(id,proof).status).toBe(409);
  if(mode==='reply')expect(h.call('/reply',h.b,{letterId:id,draftKey:'retry',body:'answer'}).status).toBe(200);
  h.clock.at+=25*HOUR;h.restart();
  expect(h.cast(id,proof).status).toBe(mode==='expire'?200:409);
  expect(h.sync().losses).toHaveLength(mode==='expire'?1:0);
});

it('keeps pre-upgrade archived pricing, excludes other terminal causes and signs a compatible original only on upgraded acceptance',()=>{
  const h=sea(),old=h.legacy(),sunk=h.legacy(),empty=h.legacy(),kept=h.legacy(),recent=h.legacy(),oldClient=h.legacy();
  h.db.atomic(()=>{
    for(const [id,why] of [[old,'tsunami'],[sunk,'sunk'],[empty,'empty'],[kept,undefined]] as const){
      const row=h.db.editLetter(h.row(id));row.state='archived';row.archivedReason=why;
    }
    delete h.db.editLetter(h.row(recent)).floatingSince;
  });
  h.clock.at+=77*HOUR;h.restart();
  expect(h.row(recent).waitingMs).toBe(0);
  for(const id of [sunk,kept,empty])expect(h.call('/repost',h.a,{letterId:id,...paper}).status).toBe(409);
  expect(h.sync().losses).toHaveLength(3);
  expect(h.cast(old).status).toBe(409);
  expect(h.cast(old,undefined,paper,{free:false}).body).toMatchObject({ok:true,free:false});
  expect(h.call('/repost',h.a,{letterId:oldClient,...paper}).body).toMatchObject({ok:true,free:true});
  const next=h.cast(recent).body as RepostRes;
  expect(next.delivery!.proof).toMatchObject({root:next.letterId});
  expect(h.stats()).toMatchObject({chargedRepostsToday:1,compensatedToday:2,catchActionsToday:1,actualCatchesToday:0});
  h.restart();
  expect(h.call('/repost',h.a,{letterId:next.letterId,...paper}).status).toBe(409);
  expect(h.cast(next.letterId,next.delivery!.proof).status).toBe(200);
});

it('recovers a provable past encounter from a legacy paid chain and never limits eligibility to 50 recent entries',()=>{
  const h=sea(),id=h.legacy(),child=successorId(id);
  h.db.atomic(()=>{
    const old=h.db.editLetter(h.row(id));old.state='archived';old.archivedReason='tsunami';old.deliveredCount=1;
    const fresh:LetterRow={...old,id:child,state:'floating',archivedReason:undefined,deliveredCount:0};
    h.db.addLetter(fresh);
    for(let n=0;n<55;n++)h.db.addLetter({...fresh,id:'older-'+n});
  });
  h.restart();
  expect(h.sync().losses).toHaveLength(57);
  expect(encountered(h.row(child))).toBe(true);
  expect(h.cast(child).status).toBe(200);
  expect(encountered(h.row(successorId(child)))).toBe(true);
});

it('never permits an unconfirmed old client to reclassify a private original as public',()=>{
  const h=sea(),id=h.legacy();
  h.db.atomic(()=>{h.db.editLetter(h.row(id)).privateReply=true;});
  h.restart();
  expect(h.call('/repost',h.a,{letterId:id,...paper}).status).toBe(409);
  expect(h.cast(id).status).toBe(409);
  const next=h.cast(id,undefined,paper,{writer:'parent'}).body as RepostRes;
  expect(next.delivery?.proof?.writer).toBe('parent');
  expect(h.row(next.letterId).privateReply).toBe(true);
  h.restart();
  expect(h.cast(next.letterId,next.delivery!.proof).status).toBe(409);
  expect(h.cast(next.letterId,next.delivery!.proof,paper,{writer:'parent'}).status).toBe(200);
});

it('reports exact caller holding status on /sync and guards non-offshore /dismiss against an active reservation',()=>{
  const h=sea(),{id}=h.send(),third=h.register('third-family');
  expect(h.call('/catch',h.b,{}).body).toMatchObject({letterId:id});
  expect(h.call('/sync',h.b,{heldLetterId:id}).body).toMatchObject({holding:{id,active:true}});
  expect((h.call('/sync',h.b,{heldLetterId:id}).body as any).holding.protectedUntil).toBeUndefined();
  expect(h.call('/sync',third,{heldLetterId:id}).body).toMatchObject({holding:{id,active:false}});
  expect(h.call('/reply/draft',h.b,{letterId:id,draftKey:'hold-key'}).status).toBe(200);
  const withReserve=(h.call('/sync',h.b,{heldLetterId:id}).body as any).holding;
  expect(withReserve).toMatchObject({id,active:true,protectedUntil:expect.any(String)});
  expect(h.call('/dismiss',h.b,{letterId:id})).toMatchObject({status:409,body:{detailCode:'reply_draft_conflict'}});
  expect(h.call('/reply/draft',h.b,{letterId:id,draftKey:'hold-key',cancel:true}).status).toBe(200);
  expect(h.call('/dismiss',h.b,{letterId:id}).status).toBe(200);
  expect(h.call('/sync',h.b,{heldLetterId:id}).body).toMatchObject({holding:{id,active:false}});
});
