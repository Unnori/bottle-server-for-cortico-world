/** Synthetic local benchmark only; never accepts a production database or address. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Db } from '../server/db.ts';
import { startBottleServer } from '../server/main.ts';
import { sha256 } from '../server/app.ts';
import { snapshotForBackup } from '../server/storage-cli.ts';

const dir=mkdtempSync(join(tmpdir(),'bottle-synthetic-'));
const file=join(dir,'bottle.sqlite');
const at=Date.now(),day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Hong_Kong',year:'numeric',month:'2-digit',day:'2-digit'}).format(at);
let db,server;
try{
  db=Db.open(file);
  const tokens=Array.from({length:1000},(_,i)=>'synthetic-token-'+i);
  db.atomic(()=>{
    for(let i=0;i<tokens.length;i++)db.addBot({clientHash:sha256('synthetic-'+i),tokenHash:sha256(tokens[i]),pseudonym:'synthetic '+i,createdAt:at,lastResetDate:day,lastSeenAt:at,bottlesUsed:0,catchesUsed:0,repliesMade:0});
    for(let i=0;i<20_000;i++)db.addLetter({id:'history_'+i,authorHash:db.bots[i%1000].clientHash,body:'',createdAt:at,state:'archived',archivedReason:'tsunami',catcherHash:null,caughtAt:null,replyWindowUntil:null,deliveredCount:0,throws:0});
  });
  const json=JSON.stringify(snapshotForBackup(db),null,2),serialization=[];
  for(let i=0;i<30;i++){const start=performance.now();JSON.stringify(snapshotForBackup(db),null,2);serialization.push(performance.now()-start);}
  const before=db.storageMetrics();
  for(let i=0;i<100;i++)db.atomic(()=>{db.editBot(db.bots[i]).bottlesUsed++;});
  const after=db.storageMetrics();db.close();db=undefined;
  server=await startBottleServer({dataFile:file,seedsDir:null,host:'127.0.0.1',port:0});
  // Keep a sizeable LIVE sea during the HTTP phase, not just an archived history.
  server.db.atomic(()=>{for(let i=0;i<5000;i++)server.db.addLetter({id:'live_'+i,authorHash:server.db.bots[i%1000].clientHash,body:'synthetic live letter',createdAt:at,
    state:i<1000?'caught':'floating',catcherHash:i<1000?server.db.bots[(i+1)%1000].clientHash:null,caughtAt:i<1000?at:null,
    replyWindowUntil:i<1000?at+86_400_000:null,deliveredCount:0,throws:0});});
  const durations=[],statuses={},routes={};
  const batch=async(offset)=>Promise.all(Array.from({length:24},async(_,i)=>{
    const n=offset+i,start=performance.now();
    const write=offset===0;
    const route=write?'/throw':['/quota','/mailbox','/notes'][n%3];routes[route]=(routes[route]??0)+1;
    const response=await fetch(`http://127.0.0.1:${server.port}${route}`,{method:write?'POST':'GET',headers:{authorization:'Bearer '+tokens[n],...(write?{'content-type':'application/json'}:{})},...(write?{body:JSON.stringify({body:'synthetic test'})}:{})});
    await response.arrayBuffer();durations.push(performance.now()-start);statuses[response.status]=(statuses[response.status]??0)+1;
  }));
  for(let offset=0;offset<240;offset+=24)await batch(offset);
  if(statuses[200]!==240)throw Error('Synthetic requests did not all succeed: '+JSON.stringify(statuses));
  const percentiles=(values)=>{const s=[...values].sort((a,b)=>a-b);return {p50Ms:s[Math.ceil(s.length*.5)-1],p95Ms:s[Math.ceil(s.length*.95)-1],p99Ms:s[Math.ceil(s.length*.99)-1]};};
  const result={synthetic:true,productionMeasured:false,node:process.version,bots:1000,historicalLetters:20_000,
    legacySnapshotBytes:Buffer.byteLength(json),legacySerializationOnly:percentiles(serialization),
    incrementalCommits:after.commits-before.commits,rowsWritten:after.rowsWritten-before.rowsWritten,serializedBytes:after.bytesSerialized-before.bytesSerialized,
    sqliteCommitSamples:after,localHttp:{requests:240,concurrency:24,initialLiveLetters:5000,routes,statuses,...percentiles(durations)}};
  await server.close();server=undefined;
  console.log(JSON.stringify(result,null,2));
  if(process.argv[2]){
    const output=resolve(process.argv[2]);
    if(!output.endsWith('.json'))throw Error('Benchmark output must be a new JSON report');
    writeFileSync(output,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  }
}finally{
  if(server)await server.close();db?.close();
  if(!resolve(dir).startsWith(resolve(tmpdir())+sep+'bottle-synthetic-'))throw Error('Unexpected temporary directory');
  rmSync(dir,{recursive:true,force:true});
}
