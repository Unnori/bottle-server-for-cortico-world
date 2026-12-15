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
  function holding(){
    const author=register('author'),holder=register('holder');
    const id=(call('/throw',author,{body:'Original stays in memory.',topic:'TITLE-CANARY'}).body as {letterId:string}).letterId;
    expect(call('/catch',holder,{}).body).toMatchObject({empty:false,letterId:id});
    return {author,holder,id,until:db.letterById(id)!.replyWindowUntil!};
  }
  function pendingReply(){
    const {author,holder,id}=holding();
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
  return {clock,call,register,restart,holding,pendingReply,paper,reader,diskText,get db(){return db;},get file(){return file;}};
}

function answered(){
  const h=rig(),{author,holder,id}=h.holding();
  const letterId=id,owner=sha256('reply-landing:'+sha256('author'));
  expect(h.call('/reply',holder,{letterId,body:'ANSWER-CANARY',stationery:{v:1,paper:'grid'}}).status).toBe(200);
  const replyId=h.db.replyFor(id)!.id;
  const ack={letterId,replyId};
  const sync=(acks:unknown[]=[],token=author,account=owner,privateReplies=true)=>
    h.call('/sync',token,{receiveSystemMail:false,replyLanding:{owner:account,privateReplies,acks}});
  return {h,author,holder,owner,ack,sync};
}

it('distinguishes acceptance, family landing and loss without shortening the lifetime of a reply',()=>{
  const {h,author,holder,owner,ack,sync}=answered();
  const available={...ack,available:true,landed:false};
  expect(sync().body).toMatchObject({syncVersion:1,mailbox:[{letterId:ack.letterId,body:'ANSWER-CANARY',receipt:{owner,replyId:ack.replyId}}],
    replyLanding:{owner,states:[available]}});
  expect(h.db.replyFor(ack.letterId)).not.toHaveProperty('landed');
  expect(h.call('/sync',author,{}).body).not.toHaveProperty('replyLanding');
  for(let n=0;n<2;n++){
    expect(sync([ack,ack]).body).toMatchObject({replyLanding:{states:[{...available,landed:true}]},mailbox:[{body:'ANSWER-CANARY'}]});
    expect(h.call('/mailbox',author).body).toMatchObject([{body:'ANSWER-CANARY',stationery:{paper:'grid'}}]);
    expect(h.call('/sync',holder,{}).body).not.toHaveProperty('replyLanding');
    expect(sync([],holder,sha256('reply-landing:'+sha256('holder'))).body).toMatchObject({replyLanding:{states:[]},mailbox:[]});
  }
  const snapshot=snapshotForBackup(h.db);
  expect(snapshot.replies).toEqual([{id:ack.replyId,letterId:ack.letterId,createdAt:h.clock.at,body:'',landed:true}]);
  expect(JSON.stringify(snapshot)+h.diskText()).not.toMatch(/ANSWER-CANARY|TITLE-CANARY|stationery|"grid"/);
  h.restart(true);
  expect(sync().body).toMatchObject({replyLanding:{states:[{...ack,available:false,landed:true}]},mailbox:[]});
  expect(h.call('/repost',author,{letterId:ack.letterId,body:'again'}).status).toBe(409);
  expect(h.call('/reply',holder,{letterId:ack.letterId,body:'another'}).status).toBe(409);
  expect(h.db.botByClientHash(sha256('holder'))!.repliesMade).toBe(1);
});

it('accepts a late exact ACK after restart, never a foreign, mismatched, malformed or rolled-back one',()=>{
  const {h,author,holder,owner,ack,sync}=answered();
  h.restart();
  const unconfirmed={replyLanding:{states:[{...ack,available:false,landed:false}]},mailbox:[]};
  expect(sync().body).toMatchObject(unconfirmed);
  expect(sync([ack],holder,owner).status).toBe(400);
  expect(sync([ack],holder,sha256('reply-landing:'+sha256('holder'))).body).toMatchObject({replyLanding:{states:[]}});
  expect(sync([{...ack,letterId:'another'},{...ack,replyId:'another'}]).body).toMatchObject(unconfirmed);
  for(const invalid of [null,{...ack,body:'not an ACK'},{...ack,letterId:''},{...ack,replyId:42}]){
    expect(sync([ack,invalid]).status).toBe(400);
  }
  expect(sync(Array(101).fill(ack)).status).toBe(400);
  expect(h.call('/sync',author,{replyLanding:{owner,acks:[ack]},systemMailAck:'not-taken'}).status).toBe(409);
  expect(sync().body).toMatchObject(unconfirmed);
  const writer=new DatabaseSync(h.file);
  try{
    writer.exec("CREATE TRIGGER reject_landing BEFORE INSERT ON replies BEGIN SELECT RAISE(ABORT,'disk full'); END");
    expect(sync([ack]).status).toBe(503);
    expect(h.db.replyFor(ack.letterId)).not.toHaveProperty('landed');
    writer.exec('DROP TRIGGER reject_landing');
  }finally{writer.close();}
  expect(sync([ack]).body).toMatchObject({replyLanding:{states:[{...ack,available:false,landed:true}]}});
  h.restart();
  expect(sync().body).toMatchObject({replyLanding:{states:[{...ack,available:false,landed:true}]}});
});

it('keeps private reply contents out of both legacy exports and requires an explicit isolated receiver',()=>{
  const {h,author,owner,ack,sync}=answered();
  h.db.atomic(()=>{h.db.editLetter(h.db.letterById(ack.letterId)!).privateReply=true;});
  expect(h.call('/mailbox',author).body).toEqual([]);
  expect(h.call('/sync',author,{}).body).toMatchObject({mailbox:[]});
  expect(sync([ack],author,owner,false).body).toMatchObject({mailbox:[],replyLanding:{states:[]}});
  expect(sync().body).toMatchObject({mailbox:[{body:'ANSWER-CANARY',receipt:{private:true}}],
    replyLanding:{states:[{...ack,private:true,available:true,landed:false}]}});
  h.restart();
  expect(sync([ack]).body).toMatchObject({mailbox:[],replyLanding:{states:[{...ack,private:true,available:false,landed:true}]}});
  expect(sync([],author,owner,false).body).toMatchObject({replyLanding:{states:[]}});
});

it.each(['floating','caught','archived'] as const)('a unique accepted reply takes priority over an outdated %s flag during recovery',state=>{
  const {h,author,holder,ack,sync}=answered();
  // Reproduce an older snapshot whose letter flag no longer matches its unique reply row.
  h.db.atomic(()=>{
    const letter=h.db.editLetter(h.db.letterById(ack.letterId)!);
    letter.state=state;
    if(state==='archived')letter.archivedReason='tsunami';
  });
  h.restart(true);
  expect(sync().body).toMatchObject({replyLanding:{states:[{...ack,available:false,landed:false}],floating:[]},
    quota:{deadLetters:[],heldByOthers:[]},mailbox:[]});
  expect(h.db.tsunamiSummary().totalLost).toBe(0);
  expect(h.db.activeLetters()).toHaveLength(0);
  expect(h.call('/repost',author,{letterId:ack.letterId,body:'another'}).status).toBe(409);
  expect(h.call('/reply',holder,{letterId:ack.letterId,body:'another'}).status).toBe(409);
  expect(h.db.botByClientHash(sha256('holder'))!.repliesMade).toBe(1);
  h.restart();
  expect(h.db.letterById(ack.letterId)).toMatchObject({state:'replied'});
  expect(h.db.letterById(ack.letterId)).not.toHaveProperty('archivedReason');
});

it('preserves a historical answered flag without inventing a missing receipt or inferring loss',()=>{
  const {h,author,ack,sync}=answered();
  const writer=new DatabaseSync(h.file);
  try{writer.prepare('DELETE FROM replies WHERE id=?').run(ack.replyId);}finally{writer.close();}
  h.restart();
  const result=sync([ack]).body;
  expect(result).toMatchObject({mailbox:[],replyLanding:{floating:[]}});
  expect(result).toHaveProperty('replyLanding.states',[{letterId:ack.letterId}]);
  expect(h.db.replyFor(ack.letterId)).toBeUndefined();
  expect(h.call('/repost',author,{letterId:ack.letterId,body:'another'}).status).toBe(409);
});

it.each([false,true])('protects an ordinary hold through repeated restarts (legacy migration: %s)',migrate=>{
  const h=rig(),{author,holder,id,until}=h.holding(),third=h.register('third');
  const caughtAt=h.clock.at;
  h.clock.at+=HOUR;h.restart(migrate);
  h.clock.at+=HOUR;h.restart();
  expect(h.db.letterById(id)).toMatchObject({state:'caught',body:'',catcherHash:sha256('holder'),caughtAt,replyWindowUntil:until,tsunamiAt:caughtAt+HOUR});
  expect(h.db.tsunamiSummary()).toMatchObject({count:0,totalLost:0});
  const meta={letterId:id,windowUntil:new Date(until).toISOString(),caughtAt:new Date(caughtAt).toISOString(),offshore:true};
  expect(h.call('/catch',holder,{}).body).toMatchObject({empty:true,reason:'holding',held:meta});
  expect(h.call('/sync',holder,{receiveSystemMail:false,noteAcks:[]}).body).toMatchObject({syncVersion:1,quota:{deadLetters:[],offshoreHeld:meta}});
  expect(h.call('/quota',author).body).toMatchObject({heldByOthers:[id],deadLetters:[],offshoreHeld:null});
  expect(h.call('/letter/'+id,holder).status).toBe(409);
  expect(h.call('/letter/'+id,third).status).toBe(404);
  expect(h.call('/catch',third,{}).body).toMatchObject({empty:true});
  expect(h.call('/repost',author,{letterId:id,body:'copy'}).status).toBe(409);
  expect(h.call('/dismiss',holder,{}).status).toBe(409);
  expect(h.call('/dismiss',holder,{letterId:id,offshore:false}).status).toBe(409);
  expect(h.call('/read',holder,{letterId:id}).status).toBe(200);
  expect(h.db.botByClientHash(sha256('holder'))!.catchesUsed).toBe(1);
  expect(h.db.letterById(id)!.replyWindowUntil).toBe(until);
  const reply={letterId:id,body:'REPLY-CANARY',draftKey:'manual-1'};
  expect(h.call('/reply',holder,reply).status).toBe(200);
  expect(h.call('/dismiss',holder,{letterId:id}).status).not.toBe(200);
  h.restart();
  const sync={receiveSystemMail:false,heldLetterId:id};
  expect(h.call('/sync',holder,sync).body).toMatchObject({heldEnd:{id,outcome:'replied'},quota:{offshoreHeld:null,deadLetters:[]}});
  for(const token of [author,third])expect(h.call('/sync',token,sync).body).not.toHaveProperty('heldEnd');
  expect(h.call('/reply',holder,{...reply,draftKey:'another'}).body).toMatchObject({detailCode:'already_replied',heldEnd:{id,outcome:'replied'}});
  expect(h.call('/reply/draft',holder,{letterId:id,draftKey:reply.draftKey,cancel:true}).body).toMatchObject({detailCode:'already_replied',heldEnd:{id,outcome:'replied'}});
  for(const token of [author,third])for(const path of ['/reply','/reply/draft','/keep','/dismiss'])
    expect(h.call(path,token,reply).body).not.toHaveProperty('heldEnd');
  expect(h.call('/reply',holder,reply).status).toBe(200);
  expect(h.call('/repost',author,{letterId:id,body:'copy'}).status).toBe(409);
  expect(h.db.replies).toHaveLength(1);
  expect(h.db.botByClientHash(sha256('holder'))!.repliesMade).toBe(1);
  expect(h.diskText()).not.toMatch(/Original stays in memory|TITLE-CANARY|REPLY-CANARY/);
});

it.each(['/dismiss','/keep'])('settles offshore %s once without a crack, even after a lost receipt',path=>{
  const h=rig(),{author,holder,id}=h.holding();
  h.db.atomic(()=>{h.db.editLetter(h.db.letterById(id)!).throws=7;});
  h.restart();
  expect(h.call(path,holder,{letterId:id}).body).toMatchObject({ok:true,offshore:true});
  h.restart();
  expect(h.call(path,holder,{letterId:id}).body).toMatchObject({ok:true,offshore:true});
  expect(h.db.letterById(id)).toMatchObject({state:'archived',archivedReason:'tsunami',throws:7,body:''});
  expect(h.db.activeLetters()).toHaveLength(0);
  expect(h.call('/reply',holder,{letterId:id,body:'late'}).status).toBe(404);
  expect(h.call('/reply',holder,{letterId:id,body:'late'}).body).toMatchObject({heldEnd:{id,outcome:'returned'}});
  expect(h.call('/reply',author,{letterId:id,body:'late'}).body).not.toHaveProperty('heldEnd');
  expect(h.call('/quota',author).body).toMatchObject({heldByOthers:[],deadLetters:[{id,why:'tsunami'}]});
  expect(JSON.stringify(h.call('/quota',author).body)).not.toContain('returned');
  expect(h.call('/quota',holder).body).toMatchObject({offshoreHeld:null,deadLetters:[{id,why:'tsunami',offshoreEnd:'returned'}]});
  expect(h.call('/sync',holder,{heldLetterId:id}).body).toMatchObject({heldEnd:{id,outcome:'returned'}});
  expect(h.call('/sync',author,{heldLetterId:id}).body).not.toHaveProperty('heldEnd');
  expect(h.db.tsunamiSummary().totalLost).toBe(0);
});

it('confirms a returned hold outside recent history only to its former holder',()=>{
  const h=rig(),{author,holder,id}=h.holding();
  h.restart();
  expect(h.call('/dismiss',holder,{letterId:id,offshore:true}).status).toBe(200);
  const returned=h.db.letterById(id)!;
  h.db.atomic(()=>{
    for(let i=0;i<51;i++)h.db.addLetter({...returned,id:`later_${i}`,createdAt:returned.createdAt+i+1});
  });
  h.restart();
  const request={heldLetterId:id,receiveSystemMail:false};
  const result=h.call('/sync',holder,request).body as {quota:{deadLetters:Array<{id:string}>}};
  expect(result.quota.deadLetters).toHaveLength(50);
  expect(result.quota.deadLetters.some(row=>row.id===id)).toBe(false);
  expect(result).toMatchObject({heldEnd:{id,outcome:'returned'}});
  expect(h.call('/sync',author,request).body).not.toHaveProperty('heldEnd');
  expect(h.call('/sync',h.register('stranger'),request).body).not.toHaveProperty('heldEnd');
});

it.each(['restart','sweep','missing','invalid'] as const)('settles an offshore hold at the original boundary: %s',mode=>{
  const h=rig(),{holder,id,until}=h.holding();
  if(mode==='missing'||mode==='invalid')h.db.atomic(()=>{h.db.editLetter(h.db.letterById(id)!).replyWindowUntil=mode==='missing'?null:Number.MAX_SAFE_INTEGER;});
  if(mode==='restart')h.clock.at=until;
  h.restart();
  if(mode==='sweep'){
    h.clock.at=until-1;expect(h.call('/catch',holder,{}).body).toMatchObject({reason:'holding'});
    h.clock.at++;h.call('/quota',holder);
  }
  expect(h.db.letterById(id)).toMatchObject({state:'archived',archivedReason:'tsunami',throws:0});
  expect(h.call('/dismiss',holder,{letterId:id}).status).not.toBe(200);
  expect(h.call('/quota',holder).body).toMatchObject({deadLetters:[{id,offshoreEnd:'expired'}]});
});

it.each([false,true])('blocks release under reservation; cancellation rechecks original deadline (elapsed: %s)',elapsed=>{
  const h=rig(),{holder,id,due}=h.pendingReply();
  if(elapsed)h.clock.at=due;
  h.restart();
  for(const path of ['/keep','/dismiss'])expect(h.call(path,holder,{letterId:id}).status).toBe(409);
  expect(h.call('/dismiss',holder,{}).status).toBe(409);
  expect(h.call('/reply/draft',holder,{letterId:id,draftKey:'different'}).status).toBe(409);
  expect(h.call('/reply/draft',holder,{letterId:id,draftKey:'different',cancel:true}).status).toBe(409);
  expect(h.call('/quota',holder).body).toMatchObject({offshoreHeld:{letterId:id,protectedUntil:new Date(due+REPLY_DRAFT_RETRY_GRACE_MS).toISOString()}});
  expect(h.call('/reply',holder,{letterId:id,body:'do not override'}).status).toBe(409);
  const protection={letterId:id,protectedUntil:new Date(due+REPLY_DRAFT_RETRY_GRACE_MS).toISOString()};
  const retry=h.call('/reply/draft',holder,{letterId:id,draftKey:'confirmed-draft'});
  expect(retry.body).toMatchObject({sendAt:new Date(due).toISOString(),quota:{offshoreHeld:protection}});
  expect(JSON.stringify(retry.body)).not.toContain('confirmed-draft');
  const cancelled=h.call('/reply/draft',holder,{letterId:id,draftKey:'confirmed-draft',cancel:true});
  expect(cancelled.body).toMatchObject({ok:true,sendAt:null,quota:{offshoreHeld:elapsed?null:{letterId:id}}});
  if(elapsed)expect(cancelled.body).toMatchObject({heldEnd:{id,outcome:'expired'}});
  else expect(cancelled.body).not.toHaveProperty('heldEnd');
  expect(cancelled.body).not.toHaveProperty('quota.offshoreHeld.protectedUntil');
  expect(h.db.letterById(id)!.state).toBe(elapsed?'archived':'caught');
  expect(h.db.letterById(id)!.replyDraftKey).toBeUndefined();
  if(elapsed)expect(h.call('/reply/draft',holder,{letterId:id,draftKey:'new'}).status).toBe(404);
});

it('ends protection at the grace boundary without shortening a later ordinary deadline',()=>{
  const h=rig(),{holder,id,until}=h.holding();
  const later=until+48*HOUR;
  h.db.atomic(()=>{h.db.editLetter(h.db.letterById(id)!).replyWindowUntil=later;});
  const reservation={letterId:id,draftKey:'reserved'};
  const due=Date.parse((h.call('/reply/draft',holder,reservation).body as {sendAt:string}).sendAt);
  h.restart();
  h.clock.at=due+REPLY_DRAFT_RETRY_GRACE_MS;
  const quota=h.call('/quota',holder).body;
  expect(quota).toMatchObject({offshoreHeld:{letterId:id,windowUntil:new Date(later).toISOString()},deadLetters:[]});
  expect(quota).not.toHaveProperty('offshoreHeld.protectedUntil');
  expect(h.call('/reply/draft',holder,reservation).status).toBe(409);
  expect(h.call('/reply',holder,{...reservation,body:'obsolete legacy timer'}).status).toBe(409);
  expect(h.call('/reply',holder,{letterId:id,draftKey:'not-reserved',body:'stale timer',requireReservation:true}).status).toBe(409);
  expect(h.db.replies).toHaveLength(0);
  expect(h.call('/dismiss',holder,{letterId:id,offshore:true}).body).toMatchObject({ok:true,counted:false,sank:false});
  expect(Db.readRaw(h.file).letterById(id)?.closedReplyIds).toBeUndefined();
});

it('rejects late handshakes across cancellations and migration without retaining draft credentials',()=>{
  const h=rig(),{holder,author,id,until}=h.holding();
  for(const draftKey of ['closed-credential-one','closed-credential-two']){
    expect(h.call('/reply/draft',holder,{letterId:id,draftKey}).status).toBe(200);
    expect(h.call('/reply/draft',holder,{letterId:id,draftKey,cancel:true}).status).toBe(200);
  }
  h.restart(true);
  const row=h.db.letterById(id)!;
  expect(row).toMatchObject({state:'caught',replyWindowUntil:until});
  expect(JSON.stringify(snapshotForBackup(h.db))).not.toContain('closed-credential');
  for(const token of [holder,author])expect(JSON.stringify(h.call('/sync',token,{heldLetterId:id}).body)).not.toContain('closedReplyIds');
  for(const draftKey of ['closed-credential-one','closed-credential-two']){
    expect(h.call('/reply/draft',holder,{letterId:id,draftKey}).status).toBe(409);
    expect(h.call('/reply',holder,{letterId:id,draftKey,body:'old timer'}).status).toBe(409);
  }
  expect(row.replyDraftDueAt).toBeUndefined();
  expect(h.db.replies).toHaveLength(0);
  const current={letterId:id,draftKey:'fresh'};
  const reservation=h.call('/reply/draft',holder,current);
  expect(reservation.status).toBe(200);
  h.clock.at=Date.parse((reservation.body as {sendAt:string}).sendAt);
  const reply={...current,body:'confirmed reply',requireReservation:true};
  expect(h.call('/reply',holder,reply).status).toBe(200);
  h.restart();
  expect(h.call('/reply',holder,reply).status).toBe(200);
  expect(h.db.replies).toHaveLength(1);
  expect(h.db.letterById(id)?.closedReplyIds).toBeUndefined();
});

it('drops stale protection on startup but keeps the later original deadline',()=>{
  const h=rig(),{holder,id,until}=h.holding();
  h.db.atomic(()=>Object.assign(h.db.editLetter(h.db.letterById(id)!),{replyDraftKey:'stale',replyDraftDueAt:h.clock.at-REPLY_DRAFT_RETRY_GRACE_MS}));
  h.restart();
  expect(h.db.letterById(id)).toMatchObject({state:'caught',replyWindowUntil:until});
  expect(h.db.letterById(id)!.replyDraftKey).toBeUndefined();
  expect(h.call('/reply',holder,{letterId:id,body:'manual'}).status).toBe(200);
});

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
  expect(h.db.letterById(r.id)).toMatchObject({state:'archived',body:'',archivedReason:'tsunami',catcherHash:sha256('holder')});
  expect(h.call('/quota',r.holder).body).toMatchObject({offshoreHeld:null,deadLetters:[{id:r.id,offshoreEnd:'expired'}]});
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
