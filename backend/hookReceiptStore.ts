import type { Store } from "./store";

const RETENTION_MS=72*3600000;
export class HookReceiptStore {
  private lastPrune=0;
  constructor(private store:Store) {
    store.db.exec("CREATE TABLE IF NOT EXISTS hook_entry_receipts (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, ack_at INTEGER, last_attempt_at INTEGER); CREATE INDEX IF NOT EXISTS hook_entry_receipts_pending ON hook_entry_receipts(ack_at,received_at); CREATE TABLE IF NOT EXISTS hook_entry_decisions (event_id TEXT NOT NULL, mode TEXT NOT NULL, symbol TEXT NOT NULL, timeframe TEXT NOT NULL, decided_at INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL, attempts INTEGER NOT NULL, PRIMARY KEY(event_id,mode)); CREATE INDEX IF NOT EXISTS hook_entry_decisions_time ON hook_entry_decisions(decided_at);");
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
      this.store.db.prepare("DELETE FROM hook_entry_decisions WHERE decided_at<?").run(now-RETENTION_MS);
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
  decision(eventId:string,mode:"paper"|"live",symbol:string,timeframe:string,state:"opened"|"pending"|"skipped",reason:string,now=Date.now()){
    this.store.db.prepare(`INSERT INTO hook_entry_decisions(event_id,mode,symbol,timeframe,decided_at,state,reason,attempts)
      VALUES(?,?,?,?,?,?,?,1) ON CONFLICT(event_id,mode) DO UPDATE SET decided_at=excluded.decided_at,
      state=excluded.state,reason=excluded.reason,attempts=hook_entry_decisions.attempts+1`)
      .run(eventId,mode,symbol,timeframe,now,state,reason.slice(0,180));
  }
  decisionStats(now=Date.now()){
    const totals=this.store.db.prepare("SELECT mode,state,COUNT(*) AS signals,SUM(attempts) AS attempts FROM hook_entry_decisions WHERE decided_at>=? GROUP BY mode,state").all(now-RETENTION_MS);
    const recent=this.store.db.prepare("SELECT event_id AS eventId,mode,symbol,timeframe,decided_at AS decidedAt,state,reason,attempts FROM hook_entry_decisions WHERE decided_at>=? ORDER BY decided_at DESC LIMIT 100").all(now-RETENTION_MS);
    return {totals,recent};
  }
  stats(now=Date.now()){
    const row=this.store.db.prepare("SELECT COUNT(*) AS received,COUNT(ack_at) AS acknowledged,MAX(received_at) AS lastReceivedAt,MAX(ack_at) AS lastAckAt FROM hook_entry_receipts WHERE received_at>=?").get(now-RETENTION_MS) as {received:number;acknowledged:number;lastReceivedAt:number|null;lastAckAt:number|null};
    return {...row,pending:row.received-row.acknowledged,retentionHours:72};
  }
}
