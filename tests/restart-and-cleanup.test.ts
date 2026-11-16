import {afterEach,expect,it} from 'vitest';
import {createRequire} from 'node:module';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Db} from '../server/db.ts';
import {createApi,sha256,type Api} from '../server/app.ts';
import {DEFAULT_TUNING} from '../server/tuning.ts';
import {migrateDatabase,snapshotForBackup} from '../server/storage-cli.ts';
import {NOTE_TTL_MS,REPLY_DRAFT_RETRY_GRACE_MS} from '../shared/contract.ts';

const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const HOUR=3_600_000;
const dirs:string[]=[],databases:Db[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});

function rig(){
  const dir=mkdtempSync(join(tmpdir(),'bottle-restart-cleanup-'));dirs.push(dir);
  const clock={at:Date.parse('2026-11-16T10:00:00+08:00')};
  let file=join(dir,'bottle.sqlite'),db:Db,api:Api,seq=0;
  function mount(){
    db=Db.open(file,{now:()=>clock.at});databases.push(db);
    api=createApi(db,{now:()=>clock.at,timeZone:'Asia/Hong_Kong',newToken:()=>`token_${++seq}`,newId:p=>`${p}_${++seq}`,
      tuning:{current:()=>({...DEFAULT_TUNING,seedsEnabled:false,replyWindowHours:24})},
      rules:{sendBase:20,sendCap:20,catchBase:20,catchCap:20,poolDivisor:5,replyCap:20}});
  }
  mount();
  const call=(path:string,token?:string,body?:unknown)=>api.handle({method:body===undefined?'GET':'POST',path,token,body,ip:'fixture'});
  const register=(name:string)=>(call('/register',undefined,{hash:sha256(name)}).body as {token:string}).token;
  function restart(migrate=false){
    db.close();
    if(migrate){
      const source=join(dir,'legacy.json');
      writeFileSync(source,JSON.stringify(snapshotForBackup(Db.readRaw(file))));
      file=join(dir,'migrated.sqlite');migrateDatabase(source,file);
    }
    mount();
  }
  function pendingReply(){
    const author=register('author'),holder=register('holder');
    const id=(call('/throw',author,{body:'Original stays in memory.'}).body as {letterId:string}).letterId;
    expect(call('/catch',holder,{}).body).toMatchObject({empty:false,letterId:id});
    clock.at+=23*HOUR;
    expect(call('/reply/draft',holder,{letterId:id,draftKey:'confirmed-draft'}).status).toBe(200);
    return {author,holder,id,due:db.letterById(id)!.replyDraftDueAt!};
  }
  function paper(to:string,expiresAt=clock.at+NOTE_TTL_MS){
    db.atomic(()=>db.addNote({id:'paper',letterId:'original',fromHash:sha256('sender'),toHash:sha256(to),
      body:'PAPER-CLEANUP-CANARY',createdAt:expiresAt-NOTE_TTL_MS,deliverAt:clock.at,expiresAt}));
  }
  function reader(){const reader=new DatabaseSync(file,{readOnly:true});reader.exec('BEGIN');reader.prepare('SELECT data FROM notes').all();return reader;}
  function diskText(){return readdirSync(dir).filter(f=>f.endsWith('.sqlite')||f.endsWith('-wal')).map(f=>readFileSync(join(dir,f)).toString('utf8')).join('\n');}
  return {clock,call,register,restart,pendingReply,paper,reader,diskText,get db(){return db;},get file(){return file;}};
}

it.each([false,true])('retains an unexpired confirmed reply through startup (legacy migration: %s)',migrate=>{
  const h=rig(),r=h.pendingReply();
  h.clock.at=r.due+HOUR; // The original 24-hour return window has already ended.
  h.restart(migrate);
  expect(h.db.letterById(r.id)).toMatchObject({state:'caught',body:'',replyDraftKey:'confirmed-draft',replyDraftDueAt:r.due});
  expect(h.call('/reply/draft',r.holder,{letterId:r.id,draftKey:'confirmed-draft'}).body).toMatchObject({sendAt:new Date(r.due).toISOString()});
  const reply={letterId:r.id,draftKey:'confirmed-draft',body:'Reply retained by the client.'};
  expect(h.call('/reply',r.holder,reply).status).toBe(200);
  expect(h.call('/reply',r.holder,reply).status).toBe(200);
  expect(h.db.replies).toHaveLength(1);
  expect(h.db.botByClientHash(sha256('holder'))!.repliesMade).toBe(1);
  expect(h.db.letterById(r.id)!.replyDraftKey).toBeUndefined();
  expect(Db.readRaw(h.file).replies[0].body).toBe('');
});

it.each(['expired','bad-key','missing-key','bad-due','missing-due'] as const)('archives bodyless letters with %s draft protection on real startup',kind=>{
  const h=rig(),r=h.pendingReply();
  h.db.atomic(()=>{
    const row=h.db.editLetter(h.db.letterById(r.id)!);
    if(kind==='bad-key')row.replyDraftKey='invalid key';
    if(kind==='missing-key')delete row.replyDraftKey;
    if(kind==='bad-due')row.replyDraftDueAt=0;
    if(kind==='missing-due')delete row.replyDraftDueAt;
  });
  h.clock.at=kind==='expired'?r.due+REPLY_DRAFT_RETRY_GRACE_MS:r.due;
  h.restart();
  expect(h.db.letterById(r.id)).toMatchObject({state:'archived',body:'',archivedReason:'tsunami'});
  expect(h.db.letterById(r.id)!.replyDraftKey).toBeUndefined();
  expect(h.call('/reply',r.holder,{letterId:r.id,draftKey:'confirmed-draft',body:'Too late.'}).status).toBe(404);
});

it('expires retained protection at its original boundary after restart without resurrecting the bodyless bottle',()=>{
  const h=rig(),r=h.pendingReply(),deadline=r.due+REPLY_DRAFT_RETRY_GRACE_MS;
  h.clock.at=deadline-1;h.restart();
  expect(h.db.letterById(r.id)!.state).toBe('caught');
  h.clock.at=deadline;expect(h.call('/health').status).toBe(200);
  expect(h.db.letterById(r.id)).toMatchObject({state:'archived',body:'',archivedReason:'empty',catcherHash:null});
  expect(h.db.letterById(r.id)!.replyDraftKey).toBeUndefined();
});

it('reports a committed throw as success when expiry cleanup is blocked, then cleans without duplicating or charging again',()=>{
  const h=rig(),token=h.register('author');h.paper('author',h.clock.at+1000);
  const reader=h.reader();
  try{
    h.clock.at+=2000;
    const response=h.call('/throw',token,{body:'Send exactly once.'});
    expect(response.status).toBe(200);
    expect(h.db.letters).toHaveLength(1);expect(h.db.botByClientHash(sha256('author'))!.bottlesUsed).toBe(1);
    expect(h.db.notes).toHaveLength(0);expect(h.db.storageMetrics()).toMatchObject({cleanupPending:true});
    expect(h.call('/sync',token,{receiveSystemMail:false,noteAcks:[]}).status).toBe(200);
    reader.exec('ROLLBACK');
    expect(h.call('/quota',token).status).toBe(200);
    expect(h.db.storageMetrics()).toMatchObject({cleanupPending:false});
    expect(h.diskText()).not.toContain('PAPER-CLEANUP-CANARY');
    expect(Db.readRaw(h.file).letters).toHaveLength(1);
    expect(Db.readRaw(h.file).bots[0].bottlesUsed).toBe(1);
  }finally{reader.close();}
});

it('reports a committed catch as success while an unrelated expired paper awaits cleanup',()=>{
  const h=rig(),author=h.register('author'),holder=h.register('holder');
  const id=(h.call('/throw',author,{body:'Catch exactly once.'}).body as {letterId:string}).letterId;
  h.paper('holder',h.clock.at+1000);const reader=h.reader();
  try{
    h.clock.at+=2000;
    expect(h.call('/catch',holder,{})).toMatchObject({status:200,body:{empty:false,letterId:id}});
    expect(h.db.botByClientHash(sha256('holder'))!.catchesUsed).toBe(1);
    expect(h.db.letterById(id)!.state).toBe('caught');
  }finally{reader.exec('ROLLBACK');reader.close();}
});

it.each(['legacy','sync'] as const)('keeps %s note ACK retryable until WAL cleanup finishes, while unrelated sends still succeed',mode=>{
  const h=rig(),token=h.register('recipient');h.paper('recipient');
  const acknowledge=()=>mode==='legacy'?h.call('/note/ack',token,{id:'paper'}):h.call('/sync',token,{receiveSystemMail:false,noteAcks:['paper']});
  const reader=h.reader();
  try{
    const previousActivity=h.db.bots[0].lastQueryAt;
    h.clock.at+=1000;
    expect(acknowledge().status).toBe(503);
    expect(h.db.bots[0].lastQueryAt).toBe(previousActivity);
    expect(h.db.notes).toHaveLength(0);expect(h.db.storageMetrics()).toMatchObject({cleanupPending:true});
    expect(acknowledge().status).toBe(503);
    expect(h.db.bots[0].lastQueryAt).toBe(previousActivity);
    expect(h.call('/throw',token,{body:'One unrelated send.'}).status).toBe(200);
    reader.exec('ROLLBACK');
    expect(acknowledge().status).toBe(200);
    expect(acknowledge().status).toBe(200);
    expect(h.db.storageMetrics()).toMatchObject({cleanupPending:false});
    expect(h.diskText()).not.toContain('PAPER-CLEANUP-CANARY');
    expect(h.db.letters).toHaveLength(1);expect(h.db.bots[0].bottlesUsed).toBe(1);
  }finally{reader.close();}
});
