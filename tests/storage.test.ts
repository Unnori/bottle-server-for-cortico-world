import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { Db, type BotRow, type LetterRow, type Snapshot } from '../server/db.ts';
import { createApi, sha256 } from '../server/app.ts';
import { backupDatabase, migrateDatabase, snapshotForBackup } from '../server/storage-cli.ts';
import { NOTE_TTL_MS } from '../shared/contract.ts';
import { Metrics } from '../server/metrics.ts';
const { DatabaseSync }=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const dirs:string[]=[],dbs:Db[]=[];
afterEach(()=>{vi.restoreAllMocks();for(const db of dbs.splice(0))db.close();for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true});});
function location(){const dir=mkdtempSync(join(tmpdir(),'bottle-storage-'));dirs.push(dir);return {dir,file:join(dir,'bottle.sqlite')};}
function open(file:string){const db=Db.open(file);dbs.push(db);return db;}
const at=Date.now();
function bot(id='a'):BotRow{return {clientHash:sha256(id),tokenHash:sha256('token-'+id),pseudonym:id,createdAt:at,lastResetDate:'2026-11-14',bottlesUsed:0,catchesUsed:0,repliesMade:0};}
function letter(id='l'):LetterRow{return {id,authorHash:sha256('a'),body:'LETTER-CANARY',topic:'TITLE-CANARY',stationery:{v:1,doodle:'wave-line'},createdAt:at,state:'floating',catcherHash:null,caughtAt:null,replyWindowUntil:null,deliveredCount:0,throws:0};}
function fixture():Snapshot{return {bots:[bot('a'),bot('b')],letters:[letter()],replies:[],seedUses:[],notes:[],noteReceipts:[],tsunami:{count:0,lastAt:null,totalLost:0,log:[]}};}
function api(db:Db){let seq=0;const clock={at};const instance=createApi(db,{now:()=>clock.at,timeZone:'Asia/Hong_Kong',newToken:()=>`token-${++seq}`,
  newId:p=>`${p}_${++seq}`,ipLimit:1000,rules:{sendBase:100,sendCap:100,catchBase:100,catchCap:100,poolDivisor:5,replyCap:100}});
  return {clock,call:(method:'GET'|'POST',path:string,token?:string,body?:unknown)=>instance.handle({method,path,token,body,ip:'127.0.0.1'}),
    register:(id:string)=>(instance.handle({method:'POST',path:'/register',body:{hash:sha256(id)},ip:'127.0.0.1'}).body as any).token as string};}
function allBytes(dir:string){return readdirSync(dir).filter(f=>f.endsWith('.sqlite')||f.endsWith('-wal')||f.endsWith('-shm')).map(f=>readFileSync(join(dir,f)).toString('utf8')).join('\n');}

describe('1.0.0 incremental storage and transactions',()=>{
  it('persists identity/quota but never letter/reply text, title or SVG, including the WAL',()=>{
    const {dir,file}=location(),db=open(file),h=api(db),a=h.register('a'),b=h.register('b');
    const id=(h.call('POST','/throw',a,{body:'LETTER-CANARY',topic:'TITLE-CANARY',stationery:{v:1,customSvg:'<svg viewBox="0 0 1 1"><path d="M0 0L1 1"/></svg>'}}).body as any).letterId;
    expect(h.call('POST','/catch',b).status).toBe(200);
    expect(h.call('POST','/reply',b,{letterId:id,body:'REPLY-CANARY'}).status).toBe(200);
    const bytes=allBytes(dir);for(const text of ['LETTER-CANARY','TITLE-CANARY','REPLY-CANARY','<svg','stationery'])expect(bytes).not.toContain(text);
    const raw=Db.readRaw(file);expect(raw.bots).toHaveLength(2);expect(raw.bots[0].bottlesUsed).toBe(1);
    expect(db.letters[0].body).toBe('LETTER-CANARY');expect(db.replies[0].body).toBe('REPLY-CANARY');
  });
  it('failed SQL after a quota change rolls back both memory and disk, then a retry charges once',()=>{
    const {file}=location(),db=open(file),h=api(db),token=h.register('a');
    const sql=(db as any).storage.sql as InstanceType<typeof DatabaseSync>;
    sql.exec("CREATE TRIGGER disk_full BEFORE INSERT ON letters BEGIN SELECT RAISE(ABORT,'database or disk is full'); END;");
    expect(h.call('POST','/throw',token,{body:'retry me'}).status).toBe(503);
    expect(db.letters).toHaveLength(0);expect(db.bots[0].bottlesUsed).toBe(0);
    expect(Db.readRaw(file).bots[0].bottlesUsed).toBe(0);
    sql.exec('DROP TRIGGER disk_full');
    expect(h.call('POST','/throw',token,{body:'retry me'}).status).toBe(200);
    expect(db.bots[0].bottlesUsed).toBe(1);expect(Db.readRaw(file).letters).toHaveLength(1);
  });
  it('failed registration does not create a phantom identity or rotate an existing token',()=>{
    const {file}=location(),db=open(file),h=api(db),token=h.register('a');
    const save=vi.spyOn(db,'save').mockReturnValue(false);
    expect(h.call('POST','/register',undefined,{hash:sha256('b')}).status).toBe(503);expect(db.bots).toHaveLength(1);
    expect(h.call('POST','/register',undefined,{hash:sha256('a')}).status).toBe(503);
    save.mockRestore();expect(h.call('GET','/quota',token).status).toBe(200);
    expect(Db.readRaw(file).bots[0].tokenHash).toBe(sha256(token));
  });
  it('a colliding token cannot silently bind two identities to the same credential',()=>{
    const {file}=location(),db=open(file),instance=createApi(db,{newToken:()=> 'same-token'});
    const register=(name:string)=>instance.handle({method:'POST',path:'/register',body:{hash:sha256(name)},ip:'127.0.0.1'});
    expect(register('a').status).toBe(200);expect(register('b').status).toBe(503);expect(db.bots).toHaveLength(1);expect(Db.readRaw(file).bots).toHaveLength(1);
    expect(instance.handle({method:'GET',path:'/quota',token:'same-token',ip:'127.0.0.1'}).status).toBe(200);
  });
  it('a failed catch or return does not lose the bottle, quota, or deadline',()=>{
    const {file}=location(),db=open(file),h=api(db),a=h.register('a'),b=h.register('b');
    const id=(h.call('POST','/throw',a,{body:'hello'}).body as any).letterId;
    const save=vi.spyOn(db,'save').mockReturnValue(false);
    expect(h.call('POST','/catch',b).status).toBe(503);expect(db.letters[0].state).toBe('floating');expect(db.bots[1].catchesUsed).toBe(0);
    save.mockRestore();h.call('POST','/catch',b);const until=db.letters[0].replyWindowUntil;
    vi.spyOn(db,'save').mockReturnValue(false);
    expect(h.call('POST','/dismiss',b,{letterId:id}).status).toBe(503);
    expect(db.letters[0]).toMatchObject({state:'caught',replyWindowUntil:until,throws:0});
    expect(Db.readRaw(file).letters[0].state).toBe('caught');
  });
  it('manual saves cannot commit half a business transaction',()=>{
    const {file}=location(),db=open(file);expect(()=>db.save()).toThrow();
    expect(()=>db.atomic(()=>{db.addBot(bot());db.save();})).toThrow();expect(Db.readRaw(file).bots).toHaveLength(0);expect(db.bots).toHaveLength(0);
  });
  it('polling on the same day performs no durable writes, while a new day is saved once',()=>{
    const {file}=location(),db=open(file),h=api(db),token=h.register('a');h.call('GET','/quota',token);
    const before=db.storageMetrics()!.commits;
    for(let i=0;i<50;i++){h.call('GET','/quota',token);h.call('GET','/mailbox',token);h.call('GET','/notes',token);}
    expect(db.storageMetrics()!.commits).toBe(before);
    h.clock.at+=86_400_000;h.call('GET','/quota',token);expect(db.storageMetrics()!.commits).toBe(before+1);
    h.call('GET','/quota',token);expect(db.storageMetrics()!.commits).toBe(before+1);
  });
  it('SQLite write contention is a bounded 503 and never a successful uncommitted operation',()=>{
    const {file}=location(),db=open(file),h=api(db),token=h.register('a'),other=new DatabaseSync(file);
    try{other.exec('BEGIN IMMEDIATE');expect(h.call('POST','/throw',token,{body:'blocked'}).status).toBe(503);expect(db.letters).toHaveLength(0);other.exec('ROLLBACK');
      expect(h.call('POST','/throw',token,{body:'now works'}).status).toBe(200);
    }finally{other.close();}
  });
  it('a second sea writer is rejected; read-only stats do not cause a tsunami',()=>{
    const {file}=location(),db=open(file),h=api(db),token=h.register('a');h.call('POST','/throw',token,{body:'still afloat'});
    expect(()=>Db.open(file)).toThrow();const raw=Db.readRaw(file);expect(raw.letters[0].state).toBe('floating');expect(raw.tsunami.count).toBe(0);
    expect(db.letters[0].body).toBe('still afloat');db.close();const restarted=open(file);expect(restarted.letters[0].state).toBe('archived');expect(restarted.tsunami.count).toBe(1);
  });
  it('corrupt, empty, wrong-version and legacy files fail closed without replacing their bytes',()=>{
    const {dir}=location();for(const [name,text] of [['bad','{broken'],['empty',''],['legacy',JSON.stringify({version:3,bots:[],letters:[],replies:[]})]]){
      const path=join(dir,name);writeFileSync(path,text);expect(()=>Db.open(path)).toThrow();expect(readFileSync(path,'utf8')).toBe(text);
    }
    const file=join(dir,'wrong.sqlite'),db=open(file);db.close();const sql=new DatabaseSync(file);sql.exec('PRAGMA user_version=999');sql.close();
    expect(()=>Db.open(file)).toThrow();const check=new DatabaseSync(file,{readOnly:true});try{expect(check.prepare('PRAGMA user_version').all()[0].user_version).toBe(999);}finally{check.close();}
  });
  it('serialized changes stay constant when an unrelated history grows to 20,000 records',()=>{
    const {file}=location(),db=open(file);db.atomic(()=>{db.addBot(bot());for(let i=0;i<20_000;i++)db.addLetter({...letter('h'+i),state:'archived'});});
    const before=db.storageMetrics()!;db.atomic(()=>{db.editBot(db.bots[0]).bottlesUsed++;});const after=db.storageMetrics()!;
    expect(after.rowsWritten-before.rowsWritten).toBe(1);expect(after.bytesSerialized-before.bytesSerialized).toBeLessThan(1000);
  });
  it('committed identity survives an abrupt process exit and a stale writer lock is reclaimed',()=>{
    const {file}=location();
    const code=`import {Db} from ${JSON.stringify(new URL('../server/db.ts',import.meta.url).href)};import{createApi,sha256}from ${JSON.stringify(new URL('../server/app.ts',import.meta.url).href)};
      const db=Db.open(process.argv[1]);const api=createApi(db);const res=api.handle({method:'POST',path:'/register',ip:'crash',body:{hash:sha256('crash')}});console.log(JSON.stringify(res));process.exit(23);`;
    const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',code,file],{encoding:'utf8'});
    expect(child.status,child.stderr).toBe(23);const token=JSON.parse(child.stdout).body.token;
    const db=open(file);expect(db.bots).toHaveLength(1);expect(api(db).call('GET','/quota',token).status).toBe(200);
  });
  it('an interrupted SQLite transaction does not persist a half-written quota',()=>{
    const {file}=location(),db=open(file),h=api(db);h.register('a');db.close();
    const code=`const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('BEGIN IMMEDIATE');d.exec(\"UPDATE bots SET data=json_set(data,'$.bottlesUsed',99)\");process.exit(24);`;
    const child=spawnSync(process.execPath,['-e',code,file],{encoding:'utf8'});expect(child.status,child.stderr).toBe(24);
    expect(Db.readRaw(file).bots[0].bottlesUsed).toBe(0);
  });
});

describe('1.0.0 migration, restore and short-note privacy',()=>{
  it('migrates validated legacy identity/history/notes and leaves the original untouched',()=>{
    const {dir,file}=location(),source=join(dir,'bottle.json'),snap=fixture();
    snap.notes=[{id:'n',letterId:'l',fromHash:'a',toHash:'b',body:'PAPER-CANARY',createdAt:at,deliverAt:null,expiresAt:at+NOTE_TTL_MS}];
    snap.noteReceipts=[{id:'n',letterId:'l',fromHash:'a',expiresAt:at+NOTE_TTL_MS}];
    const original=JSON.stringify({...snapshotForBackup(snap),notes:snap.notes});writeFileSync(source,original);
    expect(migrateDatabase(source,file)).toMatchObject({bots:2,letters:1,notes:1});expect(readFileSync(source,'utf8')).toBe(original);
    const raw=Db.readRaw(file,true);expect(raw.letters[0].state).toBe('floating');expect(raw.notes[0].body).toBe('PAPER-CANARY');
    expect(()=>migrateDatabase(source,file)).toThrow();expect(Db.readRaw(file).bots).toHaveLength(2);
    const db=open(file);expect(db.letters[0].state).toBe('archived');expect(db.tsunami.count).toBe(1);
  });
  it('rejects malformed/duplicate rows before creating a target',()=>{
    const {dir,file}=location(),source=join(dir,'bad.json'),snap=fixture();snap.bots.push({...snap.bots[0]});
    writeFileSync(source,JSON.stringify(snapshotForBackup(snap)));expect(()=>migrateDatabase(source,file)).toThrow();expect(existsSync(file)).toBe(false);
    writeFileSync(source,'{broken');expect(()=>migrateDatabase(source,file)).toThrow();expect(existsSync(file)).toBe(false);
  });
  it('filtered backups restore identity/quota/receipts without text, notes or startup side effects',()=>{
    const {dir,file}=location(),db=open(file),h=api(db),token=h.register('a');h.call('POST','/throw',token,{body:'BACKUP-CANARY'});
    db.atomic(()=>{db.addNote({id:'n',letterId:'l',fromHash:'a',toHash:'b',body:'PAPER-CANARY',createdAt:at,deliverAt:null,expiresAt:at+NOTE_TTL_MS});db.addReceipt({id:'n',letterId:'l',fromHash:'a',expiresAt:at+NOTE_TTL_MS});});
    const out=join(dir,'backup.json');backupDatabase(file,out);const text=readFileSync(out,'utf8');expect(text).not.toContain('CANARY');
    expect(db.letters[0].state).toBe('floating');const restored=join(dir,'restored.sqlite');migrateDatabase(out,restored);
    const raw=Db.readRaw(restored,true);expect(raw.bots[0].bottlesUsed).toBe(1);expect(raw.notes).toHaveLength(0);expect(raw.noteReceipts).toHaveLength(1);
  });
  it('note ACK and expiry remove text from database and WAL; confirmed receipt survives until TTL',()=>{
    const {dir,file}=location(),db=open(file),h=api(db),a=h.register('a'),b=h.register('b');
    const id=(h.call('POST','/throw',a,{body:'hello'}).body as any).letterId;h.call('POST','/catch',b);h.call('POST','/reply',b,{letterId:id,body:'reply'});
    expect(h.call('POST','/note',a,{letterId:id,body:'PAPER-ACK-CANARY'}).status).toBe(200);
    const notes=h.call('GET','/notes',b).body as any[];expect(notes).toHaveLength(1);expect(allBytes(dir)).toContain('PAPER-ACK-CANARY');
    expect(h.call('POST','/note/ack',b,{id:notes[0].id}).status).toBe(200);expect(allBytes(dir)).not.toContain('PAPER-ACK-CANARY');expect(db.noteReceipts).toHaveLength(1);
    expect((h.call('POST','/note',a,{letterId:id,body:'second'}).body as any).repeated).toBe(true);
    db.atomic(()=>db.addNote({id:'expired',letterId:id,fromHash:'a',toHash:'b',body:'PAPER-TTL-CANARY',createdAt:at-NOTE_TTL_MS,deliverAt:null,expiresAt:at}));
    h.call('GET','/health');expect(allBytes(dir)).not.toContain('PAPER-TTL-CANARY');
  });
  it('a failed note commit preserves both opportunity and receipt eligibility',()=>{
    const {file}=location(),db=open(file),h=api(db),a=h.register('a'),b=h.register('b');
    const id=(h.call('POST','/throw',a,{body:'hello'}).body as any).letterId;h.call('POST','/catch',b);h.call('POST','/reply',b,{letterId:id,body:'reply'});
    const before=db.bots[0].catchesUsed,save=vi.spyOn(db,'save').mockReturnValue(false);
    expect(h.call('POST','/note',a,{letterId:id,body:'keep me'}).status).toBe(503);expect(db.notes).toHaveLength(0);expect(db.noteReceipts).toHaveLength(0);expect(db.bots[0].catchesUsed).toBe(before);
    save.mockRestore();expect(h.call('POST','/note',a,{letterId:id,body:'keep me'}).status).toBe(200);expect(db.bots[0].catchesUsed).toBe(before+1);
  });
  it('a reader blocking WAL cleanup yields a retryable ACK without restoring the deleted paper',()=>{
    const {dir,file}=location(),db=open(file),h=api(db),a=h.register('a'),b=h.register('b');
    const id=(h.call('POST','/throw',a,{body:'hello'}).body as any).letterId;h.call('POST','/catch',b);h.call('POST','/reply',b,{letterId:id,body:'reply'});
    h.call('POST','/note',a,{letterId:id,body:'BUSY-PAPER-CANARY'});const note=(h.call('GET','/notes',b).body as any[])[0];
    const reader=new DatabaseSync(file,{readOnly:true});
    try{reader.exec('BEGIN');reader.prepare('SELECT data FROM notes').all();
      expect(h.call('POST','/note/ack',b,{id:note.id}).status).toBe(503);expect(db.notes).toHaveLength(0);expect(db.storageMetrics()!.cleanupPending).toBe(true);
      reader.exec('ROLLBACK');expect(h.call('POST','/note/ack',b,{id:note.id}).status).toBe(200);expect(allBytes(dir)).not.toContain('BUSY-PAPER-CANARY');
    }finally{reader.close();}
  });
  it('metrics contain operational numbers only and are not exposed by health',async()=>{
    const {dir,file}=location(),db=open(file),h=api(db),token=h.register('secret-user');h.call('POST','/throw',token,{body:'METRICS-CANARY'});
    const path=join(dir,'metrics.json'),metrics=new Metrics(db,path);metrics.request(4,200);metrics.request(8,503);await metrics.close();
    const text=readFileSync(path,'utf8'),data=JSON.parse(text);expect(data.requests).toMatchObject({total:2,serverErrors:1});expect(text).not.toContain('CANARY');expect(text).not.toContain(token);expect(text).not.toContain('secret-user');
    expect(h.call('GET','/health').body).not.toHaveProperty('storage');
  });
});
