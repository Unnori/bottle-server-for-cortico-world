import { existsSync, readFileSync } from 'node:fs';
import {finishDrift,priorEncounters} from './drift.ts';
import { archiveTsunami, Deadlines, letterDeadline, markReplied, replyProtectionUntil, retireReplyDraft, stillHeld } from './deadlines.ts';
import { SQLiteStore, StorageError, isSQLite, type Changes, type Table, type StorageMetrics } from './sqlite.ts';
import { diskRow, parseSnapshot, type Snapshot, type BotRow, type LetterRow, type ReplyRow, type SeedUseRow,
  type NoteRow, type NoteReceipt, type TsunamiState, type DbOpenOptions } from './records.ts';

type Row = BotRow | LetterRow | ReplyRow | SeedUseRow | NoteRow | NoteReceipt | TsunamiState;
interface Unit { undo: Array<()=>void>; changes: Changes; captured: Set<object>; originals:Map<object,string>; committed: boolean }

export class Db implements Snapshot {
  bots: BotRow[] = []; letters: LetterRow[] = []; replies: ReplyRow[] = []; seedUses: SeedUseRow[] = [];
  notes: NoteRow[] = []; noteReceipts: NoteReceipt[] = [];
  tsunami: TsunamiState = { count: 0, lastAt: null, totalLost: 0, log: [] };
  private storage?: SQLiteStore;
  private unit?: Unit;
  private closed = false;
  private saveError?:unknown;
  private committing=false;
  private tokenIndex = new Map<string,BotRow>();
  private clientIndex = new Map<string,BotRow>();
  private letterIndex = new Map<string,LetterRow>();
  private replyIndex = new Map<string,ReplyRow>();
  private authorIndex = new Map<string,LetterRow[]>();
  private catcherIndex = new Map<string,Set<LetterRow>>();
  private indexedCatcher = new WeakMap<LetterRow,string|null>();
  private indexedToken = new WeakMap<BotRow,string>();
  private active = new Set<LetterRow>();
  private floaters=new Set<LetterRow>();
  private floatingByAuthor=new Map<string,number>();
  private indexedFloating=new WeakMap<LetterRow,{author:string;floating:boolean}>();
  private letterDeadlines=new Deadlines();
  private noteDeadlines=new Deadlines();
  private receiptDeadlines=new Deadlines();
  private notesById=new Map<string,NoteRow>();
  private notesByRecipient=new Map<string,Set<NoteRow>>();
  private receiptsById=new Map<string,NoteReceipt>();
  private seedIndex = new Map<string,SeedUseRow[]>();
  private seedKeys = new Set<string>();
  private takenSeeds = new Set<string>();
  private primaryKeys=new Map<Table,Set<string>>();
  private lengths = '';
  private constructor() {}

  static open(file: string | null, opts: DbOpenOptions = {}): Db {
    const db = new Db();
    try {
      if (file) {
        db.storage = new SQLiteStore(file);
        db.loadSQLite(db.storage, true);
      }
      db.reindex();
      const at = opts.now?.() ?? Date.now();
      db.atomic(()=>{
        let lost=0;
        // A committed request proves the old process was still running. On an unclean
        // shutdown credit only that lower bound, never the gap before this open().
        const observed=db.bots.reduce((latest,b)=>b.lastQueryAt && b.lastQueryAt<=at ? Math.max(latest,b.lastQueryAt):latest,0);
        const until=db.tsunami.departedAt!==undefined && db.tsunami.departedAt<=at ? db.tsunami.departedAt : observed;
        if(db.tsunami.departedAt!==undefined)delete db.edit('metadata',db.tsunami).departedAt;
        const history=priorEncounters(db.letters);
        for(const [id,met] of history){
          const row=db.letterById(id)!;
          if(row.priorEncounter!==met)db.editLetter(row).priorEncounter=met;
        }
        // The unique reply index is authoritative before either holding or loss recovery.
        // Do not infer a recipient, a receipt, a quota change or a body from an old flag.
        for(const reply of db.replies){
          const letter=db.letterIndex.get(reply.letterId);
          if(letter && letter.state!=='replied')markReplied(db.editLetter(letter));
        }
        for (const letter of db.activeLetters()) {
          // Only startup establishes a known loss. Do not reset its time on subsequent restarts.
          db.editLetter(letter);
          if(letter.state==='floating')finishDrift(letter,until);
          else if(letter.waitingMs===undefined && letter.deliveredCount===1 && !letter.throws &&
                  letter.caughtAt!==null && letter.caughtAt<=at)
            letter.waitingMs=Math.max(0,letter.caughtAt-letter.createdAt);
          letter.tsunamiAt??=at;
          if(at>=(replyProtectionUntil(letter)??0))retireReplyDraft(letter,at);
          if(stillHeld(letter,at))continue;
          if(letter.state==='floating')lost++;
          db.closeLostHold(letter);
        }
        db.pruneNotes(at);
        if(lost){
          db.edit('metadata',db.tsunami);
          db.tsunami.count++; db.tsunami.lastAt=at; db.tsunami.totalLost+=lost;
          db.tsunami.log=[{at,reason:opts.tsunamiReason?.trim()||'unplanned',lost},...db.tsunami.log].slice(0,20);
        }
      });
      return db;
    } catch(e) { db.storage?.close(); throw e; }
  }

  /** Stats/backup: consistent read-only snapshot, no cleanup, no startup, no writer lock. */
  static readRaw(file: string | null, includeNotes = false): Db {
    const db=new Db();
    if (!file) return db;
    if(!existsSync(file))throw new StorageError('数据文件不存在；未把缺失文件当空库。');
    try {
      if (isSQLite(file)) {
        const storage=new SQLiteStore(file,true);
        try { db.loadSQLite(storage,includeNotes); } finally { storage.close(); }
      } else Object.assign(db,parseSnapshot(JSON.parse(readFileSync(file,'utf8')),includeNotes));
    } catch { throw new StorageError('只读账本校验失败，源文件未更改。'); }
    db.reindex();
    return db;
  }

  private loadSQLite(storage:SQLiteStore,includeNotes:boolean):void {
    const rows=storage.snapshot(includeNotes);
    if(rows.metadata.length>1)throw new StorageError('数据库包含不支持的额外元数据。');
    Object.assign(this,parseSnapshot({version:3,bots:rows.bots,letters:rows.letters,replies:rows.replies,
      seedsUsed:rows.seedsUsed,notes:rows.notes,noteReceipts:rows.noteReceipts,tsunami:rows.metadata[0]},includeNotes));
  }

  /** One request = one commit. Undo only touched rows, never clone the whole sea. */
  atomic<T>(run:()=>T):T {
    if(this.closed)throw new StorageError('数据库已关闭。');
    if(this.unit)throw new StorageError('不能嵌套海边事务。');
    const unit:Unit={undo:[],changes:new Map(),captured:new Set(),originals:new Map(),committed:false};
    this.unit=unit;
    try {
      const result=run();
      this.saveError=undefined;
      let saved=false;
      this.committing=true;
      try{saved=this.save();}finally{this.committing=false;}
      if(!saved)throw new StorageError(undefined,this.saveError);
      unit.committed=true;
      this.updateIndexes(unit);
      // Cleanup cannot turn an already committed send/catch into a retryable failure.
      // Idempotent note ACK routes separately require cleanup before confirming success.
      try{this.storage?.cleanDeletedText();}catch(error){this.storage?.failure(error);}
      return result;
    } catch(e) {
      this.storage?.failure(e);
      if(!unit.committed){for(const undo of unit.undo.reverse())undo();this.reindex();}
      throw e instanceof StorageError?e:new StorageError(undefined,e);
    } finally {this.unit=undefined;}
  }

  /** Called after commit only for idempotent note acknowledgements. */
  assertNoteCleanupComplete():void {
    if(this.storage?.stats().cleanupPending)
      throw new StorageError('纸条已移除，但存储清理尚未完成，请稍后确认。');
  }

  /** Commit is centralized in atomic(). Outside it there is no untracked write or full-table fallback. */
  save():boolean {
    if(!this.unit||!this.committing)throw new StorageError('请用 atomic 和记录修改方法提交，不可手动提前保存。');
    try {
      const safe:Changes=new Map();
      for(const [table,rows] of this.unit.changes){
        const changed=new Map<string,unknown|undefined>();
        for(const [id,row] of rows){
          if(row===undefined){changed.set(id,undefined);continue;}
          const record=diskRow(table,row);
          if(this.unit.originals.get(row as object)!==JSON.stringify(record))changed.set(id,record);
        }
        safe.set(table,changed);
      }
      this.storage?.commit(safe);
      return true;
    } catch(error) {this.saveError=error;return false;}
  }

  private key(table:Table,row:any):string {
    return table==='bots'?row.clientHash:table==='seedsUsed'?JSON.stringify([row.seedId,row.tokenHash]):table==='metadata'?'tsunami':row.id;
  }
  private change(table:Table,row:Row|undefined,key:string):void {
    if(!this.unit)throw new StorageError('修改必须在海边事务内。');
    if(!this.unit.changes.has(table))this.unit.changes.set(table,new Map());
    this.unit.changes.get(table)!.set(key,row);
  }
  private edit<T extends Row>(table:Table,row:T):T {
    if(!this.unit)throw new StorageError('修改必须在海边事务内。');
    if(!this.unit.captured.has(row)) {
      const before=structuredClone(row);
      this.unit.undo.push(()=>{for(const k of Object.keys(row))delete (row as any)[k];Object.assign(row,before);});
      this.unit.captured.add(row);
      this.unit.originals.set(row,JSON.stringify(diskRow(table,row)));
    }
    this.change(table,row,this.key(table,row));
    return row;
  }
  editBot(row:BotRow):BotRow{return this.edit('bots',row);}

  /** The debit belongs to exactly one daily bucket. A stale bucket is reset, never
   * carried over, by the next authenticated request. Keep allocationsToday intact. */
  closeLostHold(letter:LetterRow,returned=false):void {
    const holder=letter.catcherHash && this.botByClientHash(letter.catcherHash);
    if(letter.state==='caught' && letter.tsunamiAt!==undefined && holder &&
       letter.unservedDay===holder.lastResetDate && holder.catchesUsed>0 && !this.replyFor(letter.id)){
      this.editBot(holder).catchesUsed--;
    }
    archiveTsunami(this.editLetter(letter),returned);
  }
  editLetter(row:LetterRow):LetterRow{return this.edit('letters',row);}
  editReply(row:ReplyRow):ReplyRow{return this.edit('replies',row);}
  editNote(row:NoteRow):NoteRow{return this.edit('notes',row);}
  private array(table:Table):Row[] {
    return (this as any)[table==='seedsUsed'?'seedUses':table];
  }
  private add<T extends Row>(table:Table,row:T):T {
    const array=this.array(table);
    if(this.primaryKeys.get(table)?.has(this.key(table,row)))throw new StorageError('记录编号重复，未覆盖原记录。');
    this.change(table,row,this.key(table,row));
    array.push(row);
    this.unit!.undo.push(()=>{const i=array.indexOf(row);if(i>=0)array.splice(i,1);});
    this.index(table,row);this.markLengths();
    return row;
  }
  addBot(row:BotRow):BotRow{return this.add('bots',row);}
  addLetter(row:LetterRow):LetterRow{return this.add('letters',row);}
  addReply(row:ReplyRow):ReplyRow{return this.add('replies',row);}
  addNote(row:NoteRow):NoteRow{return this.add('notes',row);}
  addReceipt(row:NoteReceipt):NoteReceipt{return this.add('noteReceipts',row);}
  removeNote(row:NoteRow):void{this.remove('notes',row);}
  private remove(table:Table,row:Row):void {
    const array=this.array(table),i=array.indexOf(row);if(i<0)return;
    this.change(table,undefined,this.key(table,row));
    this.primaryKeys.get(table)?.delete(this.key(table,row));
    if(table==='notes'){
      const note=row as NoteRow;this.notesById.delete(note.id);this.notesByRecipient.get(note.toHash)?.delete(note);this.noteDeadlines.set(note.id,undefined);
    }
    if(table==='noteReceipts'){const receipt=row as NoteReceipt;this.receiptsById.delete(receipt.id);this.receiptDeadlines.set(receipt.id,undefined);}
    array.splice(i,1);this.unit!.undo.push(()=>array.splice(i,0,row));this.markLengths();
  }
  pruneNotes(at:number):boolean {
    let changed=false;
    this.ensureIndexes();
    for(const id of this.noteDeadlines.take(at)){const row=this.notesById.get(id);if(row){this.remove('notes',row);changed=true;}}
    for(const id of this.receiptDeadlines.take(at)){const row=this.receiptsById.get(id);if(row){this.remove('noteReceipts',row);changed=true;}}
    return changed;
  }

  /** Only explicit migration may import all records, into a newly created empty database. */
  importSnapshot(snapshot:Snapshot):void {
    if(this.bots.length||this.letters.length||this.replies.length||this.seedUses.length||this.notes.length||this.noteReceipts.length||this.tsunami.count)
      throw new StorageError('目标不是空数据库，拒绝覆盖。');
    this.atomic(()=>{
      for(const table of ['bots','letters','replies','seedsUsed','notes','noteReceipts'] as Table[]){
        const rows=table==='seedsUsed'?snapshot.seedUses:(snapshot as any)[table];
        for(const row of rows)this.add(table,row);
      }
      this.edit('metadata',this.tsunami);Object.assign(this.tsunami,snapshot.tsunami);
    });
  }

  private index(table:Table,row:any):void {
    if(!this.primaryKeys.has(table))this.primaryKeys.set(table,new Set());this.primaryKeys.get(table)!.add(this.key(table,row));
    if(table==='bots'){
      const old=this.indexedToken.get(row);if(old&&old!==row.tokenHash)this.tokenIndex.delete(old);
      this.tokenIndex.set(row.tokenHash,row);this.clientIndex.set(row.clientHash,row);this.indexedToken.set(row,row.tokenHash);
    }
    if(table==='letters'){
      const previous=this.indexedFloating.get(row),floating=row.state==='floating'&&row.body!=='';
      if(previous?.floating){this.floaters.delete(row);this.floatingByAuthor.set(previous.author,(this.floatingByAuthor.get(previous.author)??0)-1);}
      if(floating){this.floaters.add(row);this.floatingByAuthor.set(row.authorHash,(this.floatingByAuthor.get(row.authorHash)??0)+1);}
      this.indexedFloating.set(row,{author:row.authorHash,floating});this.letterDeadlines.set(row.id,letterDeadline(row));
      const isNew=!this.letterIndex.has(row.id);this.letterIndex.set(row.id,row);
      if(isNew){if(!this.authorIndex.has(row.authorHash))this.authorIndex.set(row.authorHash,[]);this.authorIndex.get(row.authorHash)!.push(row);}
      const old=this.indexedCatcher.get(row);if(old&&old!==row.catcherHash)this.catcherIndex.get(old)?.delete(row);
      if(row.catcherHash){if(!this.catcherIndex.has(row.catcherHash))this.catcherIndex.set(row.catcherHash,new Set());this.catcherIndex.get(row.catcherHash)!.add(row);}
      this.indexedCatcher.set(row,row.catcherHash);
      if(row.state==='floating'||row.state==='caught')this.active.add(row);else this.active.delete(row);
    }
    if(table==='replies')this.replyIndex.set(row.letterId,row);
    if(table==='notes'){
      this.notesById.set(row.id,row);if(!this.notesByRecipient.has(row.toHash))this.notesByRecipient.set(row.toHash,new Set());this.notesByRecipient.get(row.toHash)!.add(row);this.noteDeadlines.set(row.id,row.expiresAt);
    }
    if(table==='noteReceipts'){this.receiptsById.set(row.id,row);this.receiptDeadlines.set(row.id,row.expiresAt);}
    if(table==='seedsUsed'){
      const key=this.key(table,row);if(this.seedKeys.has(key))return;
      this.seedKeys.add(key);this.takenSeeds.add(row.seedId);
      if(!this.seedIndex.has(row.tokenHash))this.seedIndex.set(row.tokenHash,[]);this.seedIndex.get(row.tokenHash)!.push(row);
    }
  }
  private updateIndexes(unit:Unit):void {
    for(const [table,rows] of unit.changes)for(const row of rows.values())if(row!==undefined){
      this.index(table,row);
    }
  }
  private markLengths():void {this.lengths=[this.bots.length,this.letters.length,this.replies.length,this.seedUses.length,this.notes.length,this.noteReceipts.length].join(',');}
  private ensureIndexes():void {
    // Supports fixture construction before API calls; normal writes update indexes incrementally.
    if(this.lengths!==[this.bots.length,this.letters.length,this.replies.length,this.seedUses.length,this.notes.length,this.noteReceipts.length].join(','))this.reindex();
  }
  private reindex():void {
    this.floaters.clear();this.floatingByAuthor.clear();this.indexedFloating=new WeakMap();this.letterDeadlines.clear();this.noteDeadlines.clear();this.receiptDeadlines.clear();this.notesById.clear();this.notesByRecipient.clear();this.receiptsById.clear();
    this.tokenIndex.clear();this.clientIndex.clear();this.letterIndex.clear();this.replyIndex.clear();this.authorIndex.clear();this.catcherIndex.clear();this.active.clear();this.seedIndex.clear();this.seedKeys.clear();this.takenSeeds.clear();this.primaryKeys.clear();
    for(const table of ['bots','letters','replies','seedsUsed','notes','noteReceipts'] as Table[])for(const row of this.array(table))this.index(table,row);
    this.markLengths();
  }
  botByTokenHash(hash:string):BotRow|undefined{this.ensureIndexes();return this.tokenIndex.get(hash);}
  botByClientHash(hash:string):BotRow|undefined{this.ensureIndexes();return this.clientIndex.get(hash);}
  letterById(id:string):LetterRow|undefined{this.ensureIndexes();return this.letterIndex.get(id);}
  replyFor(id:string):ReplyRow|undefined{this.ensureIndexes();return this.replyIndex.get(id);}
  activeLetters():LetterRow[]{this.ensureIndexes();return [...this.active].filter(l=>l.state==='floating'||l.state==='caught');}
  private syncLetters():void{this.ensureIndexes();for(const row of this.unit?.changes.get('letters')?.values()??[])if(row)this.index('letters',row);}
  dueLetters(at:number):LetterRow[]{this.ensureIndexes();return this.letterDeadlines.take(at).map(id=>this.letterIndex.get(id)).filter((row):row is LetterRow=>!!row);}
  floatingLetters():LetterRow[]{this.syncLetters();return [...this.floaters];}
  poolSizeFor(bot:BotRow):number{
    this.syncLetters();let size=this.floaters.size-(this.floatingByAuthor.get(bot.clientHash)??0);
    for(const id of new Set(bot.dismissedToday??[])){
      const row=this.letterIndex.get(id);if(row&&row.state==='floating'&&row.body!==''&&row.authorHash!==bot.clientHash)size--;
    }
    return Math.max(0,size);
  }
  lettersByAuthor(hash:string):LetterRow[]{this.ensureIndexes();return this.authorIndex.get(hash)??[];}
  relatedLetters(hash:string):LetterRow[]{this.ensureIndexes();return [...new Set([...this.lettersByAuthor(hash),...(this.catcherIndex.get(hash)??[])])];}
  seedUsesFor(hash:string):SeedUseRow[]{this.ensureIndexes();return this.seedIndex.get(hash)??[];}
  hasSeedUse(seedId:string,hash:string):boolean{this.ensureIndexes();return this.seedKeys.has(JSON.stringify([seedId,hash]));}
  seedTakenAnywhere(seedId:string):boolean{this.ensureIndexes();return this.takenSeeds.has(seedId);}
  recordSeedUse(seedId:string,hash:string,at:number):void{if(!this.hasSeedUse(seedId,hash))this.add('seedsUsed',{seedId,tokenHash:hash,usedAt:at});}
  noteForLetter(id:string):NoteRow|undefined{return this.notes.find(n=>n.letterId===id);}
  noteById(id:string):NoteRow|undefined{this.ensureIndexes();return this.notesById.get(id);}
  notesFor(hash:string):NoteRow[]{this.ensureIndexes();return [...(this.notesByRecipient.get(hash)??[])];}
  tsunamiSummary(){const last=this.tsunami.log[0];return {count:this.tsunami.count,lastAt:this.tsunami.lastAt,lost:last?.lost??0,totalLost:this.tsunami.totalLost,reason:last?.reason??''};}
  storageMetrics():StorageMetrics|undefined{return this.storage?.stats();}
  /** Only a graceful stop after the HTTP listener drained can certify this timestamp. */
  recordDeparture(at:number):void{
    this.atomic(()=>{this.edit('metadata',this.tsunami).departedAt=at;});
  }
  close():void{if(!this.closed){this.storage?.close();this.closed=true;}}
}
