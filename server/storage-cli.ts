/** Offline migration and privacy-filtered backups; never calls the sea's startup routine on a source. */
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Db, parseSnapshot, diskRow, type DbFile, type Snapshot } from './db.ts';

function syncParent(file:string):void {
  if(process.platform==='win32')return;
  const fd=openSync(dirname(file),'r');try{fsyncSync(fd);}finally{closeSync(fd);}
}

export function snapshotForBackup(db:Snapshot):DbFile {
  return {version:3,bots:db.bots.map(b=>diskRow('bots',b)) as any,
    letters:db.letters.map(l=>({...diskRow('letters',l),body:''})) as any,
    replies:db.replies.map(r=>({...diskRow('replies',r),body:''})) as any,
    seedsUsed:db.seedUses.map(s=>diskRow('seedsUsed',s)) as any,notes:[],
    noteReceipts:db.noteReceipts.map(n=>diskRow('noteReceipts',n)) as any,tsunami:db.tsunami};
}

export function backupDatabase(source:string,target:string):void {
  source=resolve(source);target=resolve(target);
  if(source===target)throw Error('Backup must not replace the source');
  const db=Db.readRaw(source);
  const safe=snapshotForBackup(db);
  parseSnapshot(safe);
  mkdirSync(dirname(target),{recursive:true,mode:0o700});
  const tmp=target+'.tmp-'+randomUUID();
  try {
    writeFileSync(tmp,JSON.stringify(safe,null,2)+'\n',{mode:0o600,flag:'wx',flush:true});
    parseSnapshot(JSON.parse(readFileSync(tmp,'utf8')));
    renameSync(tmp,target);
    syncParent(target);
  } finally {if(existsSync(tmp))unlinkSync(tmp);}
}

export function migrateDatabase(source:string,target:string):{bots:number;letters:number;replies:number;notes:number} {
  source=resolve(source);target=resolve(target);
  if(source===target||existsSync(target))throw Error('Migration needs a different, nonexistent target');
  // Validation happens before a destination database or directory is created.
  const snapshot=parseSnapshot(JSON.parse(readFileSync(source,'utf8')));
  const at=Date.now();
  snapshot.notes=snapshot.notes.filter(n=>n.expiresAt>at);
  snapshot.noteReceipts=snapshot.noteReceipts.filter(n=>n.expiresAt>at);
  mkdirSync(dirname(target),{recursive:true,mode:0o700});
  const tmp=target+'.migrate-'+randomUUID();
  let db:Db|undefined;
  try {
    db=Db.open(tmp);db.importSnapshot(snapshot);db.close();db=undefined;
    const verified=Db.readRaw(tmp,true);
    if(JSON.stringify(snapshotForBackup(verified))!==JSON.stringify(snapshotForBackup(snapshot)) ||
        JSON.stringify(verified.notes)!==JSON.stringify(snapshot.notes))throw Error('Migration verification failed');
    // link is an atomic no-overwrite publication, unlike rename on Unix.
    linkSync(tmp,target);unlinkSync(tmp);
    syncParent(target);
    return {bots:verified.bots.length,letters:verified.letters.length,replies:verified.replies.length,notes:verified.notes.length};
  } finally {
    db?.close();
    for(const path of [tmp,tmp+'-wal',tmp+'-shm'])if(existsSync(path))unlinkSync(path);
  }
}

function main():void {
  const [command,...args]=process.argv.slice(2);
  const argument=(name:string)=>{const i=args.indexOf(name);if(i<0||!args[i+1])throw Error('Missing '+name);return args[i+1];};
  if(args.some((arg,i)=>i%2===0&&!['--from','--to'].includes(arg)))throw Error('Unknown argument');
  if(command==='migrate')console.log(JSON.stringify({ok:true,...migrateDatabase(argument('--from'),argument('--to'))}));
  else if(command==='backup'){backupDatabase(argument('--from'),argument('--to'));console.log(JSON.stringify({ok:true}));}
  else throw Error('Usage: storage-cli.ts migrate|backup --from SOURCE --to TARGET');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{main();}catch{console.error('存储操作失败；请检查格式、目标路径、Node/SQLite 版本及目录权限。源库未被覆盖。');process.exitCode=1;}
}
