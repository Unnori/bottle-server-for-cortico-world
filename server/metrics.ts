/** Private, bounded operational metrics. No IDs, tokens, letters or per-user data. */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { mkdir, rename, writeFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Db } from './db.ts';

export class Metrics {
  private loop=monitorEventLoopDelay({resolution:20});
  private elapsed=performance.now();
  private requests=0;
  private errors=0;
  private samples:number[]=[];
  private timer?:ReturnType<typeof setInterval>;
  private writing:Promise<void>=Promise.resolve();
  private writeFailures=0;
  private file:string|null;
  private db:Db;
  constructor(db:Db,file:string|null){
    this.db=db;this.file=file;
    if(file){this.loop.enable();this.timer=setInterval(()=>{void this.flush();},60_000);this.timer.unref();}
  }
  request(ms:number,status:number):void{
    this.requests++;if(status>=500)this.errors++;
    this.samples.push(ms);if(this.samples.length>1024)this.samples.shift();
  }
  snapshot(){
    const sorted=[...this.samples].sort((a,b)=>a-b),p=(q:number)=>sorted.length?sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*q)-1)]:0;
    const ns=(v:number)=>Number.isFinite(v)?v/1e6:0;
    return {schemaVersion:1,at:new Date().toISOString(),uptimeMs:performance.now()-this.elapsed,
      requests:{total:this.requests,serverErrors:this.errors,sampleCount:sorted.length,p50Ms:p(.5),p95Ms:p(.95),p99Ms:p(.99)},
      eventLoop:{p95Ms:ns(this.loop.percentile(95)),p99Ms:ns(this.loop.percentile(99)),maxMs:ns(this.loop.max)},
      memory:process.memoryUsage(),storage:this.db.storageMetrics(),metricsWriteFailures:this.writeFailures};
  }
  flush():Promise<void>{
    if(!this.file)return Promise.resolve();
    const file=this.file,bytes=JSON.stringify(this.snapshot())+'\n';
    this.writing=this.writing.then(async()=>{
      const tmp=file+'.tmp-'+process.pid;
      try{await mkdir(dirname(file),{recursive:true,mode:0o700});await writeFile(tmp,bytes,{mode:0o600});await rename(tmp,file);}
      catch{this.writeFailures++;try{await unlink(tmp);}catch{/* no temporary file */}}
    });
    return this.writing;
  }
  async close():Promise<void>{if(this.timer)clearInterval(this.timer);this.loop.disable();await this.flush();}
}
