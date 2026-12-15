import type {LetterRow} from './records.ts';
import {successorId} from './original.ts';

/** Open intervals only accrue while floating. A legacy return without a start cannot be timed. */
export function effectiveWait(letter:LetterRow,at:number):number {
  const since=letter.floatingSince ?? (letter.waitingMs===undefined && !letter.deliveredCount && !letter.throws ? letter.createdAt : undefined);
  const open=letter.state==='floating' && since!==undefined ? Math.max(0,at-since) : 0;
  return (letter.waitingMs??0)+open;
}

export function finishDrift(letter:LetterRow,at:number):void {
  letter.waitingMs=effectiveWait(letter,at);
  delete letter.floatingSince;
}

export function encountered(letter:LetterRow):true|'unknown'|undefined {
  return letter.deliveredCount>0 || letter.throws>0 || letter.caughtAt!==null ? true : letter.priorEncounter;
}

/** C1 and P2 use the same clock; ties are uniform among the longest waiters only. */
export function firstEncounterPick(draw:LetterRow,pool:LetterRow[],at:number,random:()=>number):LetterRow {
  const eligible=(row:LetterRow)=>!encountered(row) && effectiveWait(row,at)>=72*3_600_000;
  if(!eligible(draw))return draw;
  const others=pool.filter(row=>row!==draw && eligible(row));
  if(others.length<2 || random()>=0.5)return draw;
  const first=others.splice(Math.floor(random()*others.length),1)[0]!;
  const second=others[Math.floor(random()*others.length)]!;
  const order=[draw,first,second].sort((a,b)=>effectiveWait(b,at)-effectiveWait(a,at));
  const tied=order.filter(row=>effectiveWait(row,at)===effectiveWait(order[0]!,at));
  return tied.length===1 ? tied[0]! : tied[Math.floor(random()*tied.length)]!;
}

/** Older paid reposts also used deterministic successors, but reset their own catch counter. */
export function priorEncounters(letters:LetterRow[]):Map<string,true|'unknown'> {
  const previous=new Map<string,LetterRow>();
  for(const letter of letters)if(letter.archivedReason==='tsunami')previous.set(successorId(letter.id),letter);
  const result=new Map<string,true|'unknown'>();
  for(const letter of letters){
    if(letter.repostKind || encountered(letter)===true)continue;
    let current=letter;
    const seen=new Set<string>();
    while(!seen.has(current.id)){
      seen.add(current.id);
      const parent=previous.get(current.id);
      if(!parent || parent.authorHash!==letter.authorHash){
        if(/^l_[a-f0-9]{32}$/.test(current.id) && !current.originalKey)result.set(letter.id,'unknown');
        break;
      }
      const met=encountered(parent);
      if(met){result.set(letter.id,met);break;}
      current=parent;
    }
  }
  return result;
}
