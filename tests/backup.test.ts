import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { backupDatabase } from '../server/storage-cli.ts';
import { spawnSync } from 'node:child_process';

function fixture(run:(input:string,output:string,dir:string)=>void){
  const dir=mkdtempSync(join(tmpdir(),'bottle-backup-'));
  try{run(join(dir,'db.json'),join(dir,'backup.json'),dir);}finally{rmSync(dir,{recursive:true,force:true});}
}
it('legacy backups strip text, SVG and notes while retaining identity/quota and receipts',()=>fixture((input,output)=>{
  const doc={version:3,bots:[{clientHash:'test',tokenHash:'token',pseudonym:'visitor',createdAt:1,lastResetDate:'2026-11-14',bottlesUsed:2,catchesUsed:0,repliesMade:0}],
    letters:[{id:'l',authorHash:'test',createdAt:1,state:'floating',catcherHash:null,caughtAt:null,replyWindowUntil:null,deliveredCount:0,throws:0,body:'PRIVATE LETTER',topic:'PRIVATE TITLE',stationery:{v:1,customSvg:'PRIVATE SVG'}}],
    replies:[{id:'r',letterId:'l',createdAt:2,body:'PRIVATE REPLY',stationery:{v:1,customSvg:'PRIVATE SVG'}}],notes:[{body:'PRIVATE PAPER'}],noteReceipts:[{id:'n',letterId:'l',fromHash:'test',expiresAt:123}]};
  writeFileSync(input,JSON.stringify(doc));backupDatabase(input,output);
  const text=readFileSync(output,'utf8'),saved=JSON.parse(text);expect(text).not.toContain('PRIVATE');expect(text).not.toContain('stationery');
  expect(saved.notes).toEqual([]);expect(saved.bots[0].bottlesUsed).toBe(2);expect(saved.noteReceipts).toEqual(doc.noteReceipts);expect(JSON.parse(readFileSync(input,'utf8'))).toEqual(doc);
}));
it('invalid source never replaces a prior valid backup',()=>fixture((input,output,dir)=>{
  writeFileSync(input,'{bad');writeFileSync(output,'{"valid":true}');expect(()=>backupDatabase(input,output)).toThrow();expect(readFileSync(output,'utf8')).toBe('{"valid":true}');expect(readdirSync(dir).some(n=>n.includes('.tmp-'))).toBe(false);
}));
it('a destination failure cleans its temporary file without changing the source or existing directory',()=>fixture((input,output,dir)=>{
  const text=JSON.stringify({version:3,bots:[],letters:[],replies:[]});writeFileSync(input,text);mkdirSync(output);writeFileSync(join(output,'prior'),'keep');
  expect(()=>backupDatabase(input,output)).toThrow();expect(readFileSync(input,'utf8')).toBe(text);expect(readFileSync(join(output,'prior'),'utf8')).toBe('keep');expect(readdirSync(dir).some(n=>n.includes('.tmp-'))).toBe(false);
}));
it('a partial file write failure keeps the previous valid backup and removes incomplete output',()=>fixture((input,output,dir)=>{
  writeFileSync(input,JSON.stringify({version:3,bots:[],letters:[],replies:[]}));writeFileSync(output,'{"valid":true}');
  const code=`import{createRequire,syncBuiltinESMExports}from'node:module';const require=createRequire(import.meta.url);const fs=require('node:fs'),write=fs.writeFileSync;
    fs.writeFileSync=(path,...args)=>{if(String(path).includes('.tmp-')){write(path,'{',args[1]);throw Error('injected disk full');}return write(path,...args);};syncBuiltinESMExports();
    const {backupDatabase}=await import(${JSON.stringify(new URL('../server/storage-cli.ts',import.meta.url).href)});try{backupDatabase(process.argv[1],process.argv[2]);}catch{process.exitCode=23;}`;
  const child=spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',code,input,output],{encoding:'utf8'});
  expect(child.status,child.stderr).toBe(23);expect(readFileSync(output,'utf8')).toBe('{"valid":true}');expect(readdirSync(dir).some(n=>n.includes('.tmp-'))).toBe(false);
}));
