import type { Store } from "./store";

const RETENTION_MS=72*3600000;
export class HookReceiptStore {
  private lastPrune=0;
  constructor(private store:Store) {
    store.db.exec("CREATE TABLE IF NOT EXISTS hook_entry_receipts (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, ack_at INTEGER, last_attempt_at INTEGER); CREATE INDEX IF NOT EXISTS hook_entry_receipts_pending ON hook_entry_receipts(ack_at,received_at);");
  }
  receive(ids:readonly string[], now=Date.now()) {
    const insert=this.store.db.prepare("INSERT OR IGNORE INTO hook_entry_receipts(id,received_at) VALUES (?,?)");
    this.store.transaction(()=>{
      for(const id of ids) insert.run(id,now);
    });
  }
  pending(now=Date.now()):string[] {
    if(now-this.lastPrune>=3600000){
      this.store.db.prepare("DELETE FROM hook_entry_receipts WHERE received_at<?").run(now-RETENTION_MS);
      this.lastPrune=now;
    }
    return (this.store.db.prepare("SELECT id FROM hook_entry_receipts WHERE ack_at IS NULL AND received_at>=? ORDER BY COALESCE(last_attempt_at,0),received_at,id LIMIT 128").all(now-RETENTION_MS) as {id:string}[]).map(r=>r.id);
  }
  attempted(ids:readonly string[],now=Date.now()){
    const update=this.store.db.prepare("UPDATE hook_entry_receipts SET last_attempt_at=? WHERE id=?");
    this.store.transaction(()=>{for(const id of ids)update.run(now,id);});
  }
  acknowledge(ids:readonly string[],now=Date.now()){
    const update=this.store.db.prepare("UPDATE hook_entry_receipts SET ack_at=COALESCE(ack_at,?) WHERE id=?");
    this.store.transaction(()=>{for(const id of ids)update.run(now,id);});
  }
  stats(now=Date.now()){
    const row=this.store.db.prepare("SELECT COUNT(*) AS received,COUNT(ack_at) AS acknowledged,MAX(received_at) AS lastReceivedAt,MAX(ack_at) AS lastAckAt FROM hook_entry_receipts WHERE received_at>=?").get(now-RETENTION_MS) as {received:number;acknowledged:number;lastReceivedAt:number|null;lastAckAt:number|null};
    return {...row,pending:row.received-row.acknowledged,retentionHours:72};
  }
}
