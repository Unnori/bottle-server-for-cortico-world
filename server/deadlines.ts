import type { LetterRow } from './records.ts';
import { REPLY_DRAFT_RETRY_GRACE_MS } from '../shared/contract.ts';

/** Keyed minimum heap. Polls inspect only the next deadline; changed records invalidate old entries. */
export class Deadlines {
  private live=new Map<string,number>();
  private heap:Array<{id:string;at:number}>=[];
  clear():void{this.live.clear();this.heap=[];}
  set(id:string,at:number|undefined):void{
    if(at===undefined||!Number.isFinite(at))this.live.delete(id);
    else if(this.live.get(id)!==at){
      this.live.set(id,at);const entry={id,at};let i=this.heap.push(entry)-1;
      while(i){const p=(i-1)>>1;if(this.heap[p].at<=at)break;this.heap[i]=this.heap[p];i=p;}this.heap[i]=entry;
    }
    if(this.heap.length>Math.max(64,this.live.size*3))this.heap=[...this.live].map(([id,at])=>({id,at})).sort((a,b)=>a.at-b.at);
  }
  take(at:number):string[]{
    const result:string[]=[];
    while(this.heap.length&&this.heap[0].at<=at){
      const first=this.heap[0],last=this.heap.pop()!;
      if(this.heap.length){
        let i=0;
        while(i*2+1<this.heap.length){let c=i*2+1;if(c+1<this.heap.length&&this.heap[c+1].at<this.heap[c].at)c++;if(this.heap[c].at>=last.at)break;this.heap[i]=this.heap[c];i=c;}
        this.heap[i]=last;
      }
      if(this.live.get(first.id)!==first.at)continue;
      this.live.delete(first.id);result.push(first.id);
    }
    return result;
  }
}

export function replyProtectionUntil(letter:LetterRow):number|undefined{
  return letter.state==='caught'&&typeof letter.replyDraftKey==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(letter.replyDraftKey)&&
    typeof letter.replyDraftDueAt==='number'&&Number.isSafeInteger(letter.replyDraftDueAt)&&letter.replyDraftDueAt>0
    ?letter.replyDraftDueAt+REPLY_DRAFT_RETRY_GRACE_MS:undefined;
}
export function letterDeadline(letter:LetterRow):number|undefined{
  if(letter.state!=='caught'&&letter.state!=='floating')return;
  if(letter.replyDraftKey!==undefined||letter.replyDraftDueAt!==undefined)return replyProtectionUntil(letter)??0;
  return letter.state==='caught'&&letter.replyWindowUntil!==null&&Number.isFinite(letter.replyWindowUntil)?letter.replyWindowUntil:undefined;
}
