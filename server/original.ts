import {createHash,createPublicKey,generateKeyPairSync,sign,verify} from 'node:crypto';
import {originalMessage,type OriginalDelivery,type OriginalLookup,type OriginalProof,type OriginalSync} from '../shared/contract.ts';
import type {Db,LetterRow} from './db.ts';

const hash=(input:string)=>createHash('sha256').update(input).digest('hex');
export const successorId=(id:string)=>'l_'+hash('repost:'+id).slice(0,32);
// The primary key is the operation index. Never store a client-supplied operation verbatim.
export const throwId=(owner:string,operation:string)=>'l_'+hash('original:'+owner+':'+operation).slice(0,32);
export const validOperation=(value:unknown):value is string=>typeof value==='string' && /^[\w-]{24,80}$/.test(value);
export const operationHash=(operation:string)=>hash('repost-operation:'+operation);
export const validId=(id:unknown):id is string=>typeof id==='string' && !!id.trim() && id.length<=256;

export function validLookup(value:unknown,owner:string):value is OriginalLookup {
  const request=value as Partial<OriginalLookup>|null;
  return !!request && request.owner===owner && Object.keys(request).every(k=>['owner','operation','pending','recover'].includes(k)) &&
    (request.operation===undefined || validOperation(request.operation)) &&
    (request.pending===undefined || validId(request.pending?.letterId) && validOperation(request.pending.operation) && Object.keys(request.pending).length===2) &&
    (request.recover===undefined || Array.isArray(request.recover) && request.recover.length<=32 && request.recover.every(validId));
}

/** Sign only an accepted in-memory row. Each process can discard its private key on exit:
 * historical public keys stay pinned to their issuer rows, including after a second loss. */
export class OriginalReceipts {
  private readonly pair=generateKeyPairSync('ed25519');
  readonly key=this.pair.publicKey.export({format:'jwk'}).x!;
  private readonly db:Db;
  constructor(db:Db){this.db=db;}

  delivery(row:LetterRow,owner:string,operation?:string):OriginalDelivery {
    const delivery:OriginalDelivery={letterId:row.id,at:row.createdAt};
    if(operation && (row.repostOperation===operationHash(operation) || row.id===throwId(owner,operation)))
      delivery.operation=operation;
    if(row.body && row.originalVersion===1 && row.originalKey===this.key && row.originalWriter && row.originalRoot &&
      (row.originalWriter==='parent')===!!row.privateReply){
      const header={v:1 as const,root:row.originalRoot,issuer:row.id,key:this.key,writer:row.originalWriter};
      const message=Buffer.from(originalMessage(owner,header,row));
      delivery.proof={...header,signature:sign(null,message,this.pair.privateKey).toString('base64url')};
    }
    return delivery;
  }

  matches(old:LetterRow,owner:string,proof:OriginalProof|undefined,content:Pick<LetterRow,'body'|'topic'|'stationery'>):boolean {
    if(!proof || proof.v!==1 || proof.v!==old.originalVersion || !validId(proof.issuer) || !old.originalRoot || old.originalRoot!==proof.root ||
      old.originalWriter!==proof.writer || (proof.writer==='parent')!==!!old.privateReply ||
      typeof proof.signature!=='string' || !/^[\w-]{86}$/.test(proof.signature))return false;
    const issuer=this.db.letterById(proof.issuer);
    if(!issuer?.originalKey || issuer.originalVersion!==proof.v || issuer.authorHash!==old.authorHash || issuer.originalKey!==proof.key ||
       issuer.originalRoot!==old.originalRoot || issuer.originalWriter!==old.originalWriter)return false;
    const key=createPublicKey({key:{kty:'OKP',crv:'Ed25519',x:issuer.originalKey},format:'jwk'});
    const signature=Buffer.from(proof.signature,'base64url');
    return signature.toString('base64url')===proof.signature && verify(null,Buffer.from(originalMessage(owner,proof,content)),key,signature);
  }

  /** No arbitrary text comparison or delivery to the catcher. No recent-history cutoff. */
  lookup(author:string,input:OriginalLookup):OriginalSync {
    const {owner,operation,pending}=input;
    const result:OriginalSync={owner,losses:[],recovered:[]};
    if(operation){
      const row=this.db.letterById(throwId(owner,operation));
      if(row?.authorHash===author && row.originalKey)result.delivery=this.delivery(row,owner,operation);
    }
    const recover=new Set(input.recover);
    for(const row of this.db.lettersByAuthor(author)){
      if(row.authorHash!==author)continue;
      if(row.originalKey && row.body && recover.has(row.id))result.recovered.push(this.delivery(row,owner));
      if(row.state!=='archived' || row.archivedReason!=='tsunami' || this.db.replyFor(row.id))continue;
      const next=this.db.letterById(successorId(row.id));
      if(next && next.authorHash!==author)continue;
      const successor=next && (pending?.letterId===row.id ? this.delivery(next,owner,pending.operation)
        : {letterId:next.id,at:next.createdAt});
      result.losses.push({letterId:row.id,free:row.tsunamiAt!==undefined,signed:!!row.originalKey,...(successor?{successor}:{})});
    }
    return result;
  }
}
