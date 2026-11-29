import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {Store} from "../backend/store";
import {HookReceiptStore} from "../backend/hookReceiptStore";
const now=1800000000000;
test("durable receipts survive restart, deduplicate and do not acknowledge missing IDs",()=>{
  const dir=mkdtempSync(path.join(tmpdir(),"hook-receipt-"));
  let store:Store|undefined;
  try{
    store=new Store(dir);
    let receipts=new HookReceiptStore(store);
    receipts.receive(["a","a","b"],now);
    receipts.attempted(["a"],now+1);
    assert.deepEqual(receipts.pending(now+2),["b","a"]);
    receipts.acknowledge(["a","unknown"],now+2);
    store.close();store=undefined;
    store=new Store(dir);receipts=new HookReceiptStore(store);
    receipts.receive(["a"],now+3);
    assert.deepEqual(receipts.pending(now+3),["b"]);
    assert.equal(receipts.stats(now+3).received,2);
    assert.equal(receipts.stats(now+3).acknowledged,1);
    receipts.decision("a","paper","BTCUSDT","1m","skipped","Price moved",now+4);
    receipts.decision("a","paper","BTCUSDT","1m","opened","Opened",now+5);
    receipts.decision("a","live","BTCUSDT","1m","pending","Pending",now+5);
    const recent=receipts.decisionStats(now+5).recent;
    assert.equal(recent.length,2);
    assert.equal(recent.find(r=>r.mode==="paper")?.attempts,2);
    assert.equal(recent.find(r=>r.mode==="paper")?.state,"opened");
    assert.deepEqual(receipts.pending(now+73*3600000),[]);
    assert.equal(receipts.stats(now+73*3600000).received,0);
    assert.equal(receipts.decisionStats(now+73*3600000).recent.length,0);
  }finally{store?.close();rmSync(dir,{recursive:true,force:true});}
});
