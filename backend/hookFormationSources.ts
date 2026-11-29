import { FORMATION_ANALYSIS_VERSION, tfMs, type Exchange, type Settings, type Signal } from "./config";
import { formationIsVisible, signalAllowsEntry } from "./formationState";
import { createHash } from "node:crypto";
import type { HookReceiptStore } from "./hookReceiptStore";
import { HookEntryWake } from "./hookEntryWake";

export const HOOK_FORMATION_TIMEFRAMES = ["1m", "5m", "15m", "1h", "4h", "1d"] as const;
const MAX_AGE = 120_000;
const REFRESH_MS = 45_000;
const POLL_MS = 30_000;
const MIN_REST_AFTER_RESPONSE_MS=15_000;
export const confirmedRestOnly=()=>process.env.HOOK_CONFIRMED_REST_ONLY==="1";
export const CONFIRMED_REST_POLL_MS=3000;
type Source = "regular" | "early";
type Key = { exchange: Exchange; symbol: string; timeframe: string };
type Row = { symbol: string; until: number; signal: Signal; blocked: boolean; blockReasons: string[] };
type Rejections = Record<string, number>;
class HookHttpError extends Error {
  constructor(readonly status:number,readonly retryAt:number|null) { super("h00k HTTP "+status); }
}
function retryAfter(value:string|null,now:number):number|null {
  if(!value) return null;
  const at=/^\d+$/.test(value.trim()) ? now+Number(value.trim())*1000 : Date.parse(value);
  return Number.isFinite(at) && at>now ? Math.min(at,now+300_000) : null;
}
type Connection = { lastAttemptAt: number; lastSuccessAt: number | null; consecutiveFailures: number; lastResponseMs: number | null };
type FirstCheckCoverage={windowMs:number;windowElapsed:boolean;observed:number;checkedWithinWindow:number;checkedAfterWindow:number;notYetChecked:number;missedWindow:number|null;p50Ms:number|null;p95Ms:number|null;maxMs:number|null};
type RotationCoverage={firstCheckCoverage?:FirstCheckCoverage;universe:number;checkedLatestClose:number;attemptedSinceClose:number;neverChecked:number;
  latestCloseAt:number;catalogAt:number;lastAttemptAt:number|null;lastCompletedAt:number|null;freshRows:number;batchBudget:number};
type UpstreamSummary={rotationCoverage?:RotationCoverage;scannedCoins:number;scannedPatterns:number;confirmedCount:number;candidateLimit:number;diagnostics?:{passed:number;confirmed:number;breakoutConfirmed:number;statuses:Rejections;rejectionCounts:Rejections}};
type Snapshot = { generatedAt?:number; upstream?:UpstreamSummary; rejected: Rejections; rows: Map<string, Row>; startedAt: number; checkedAt: number; receivedCoins: number; receivedPatterns: number; responseMs: number };
const TYPES: Record<string,string> = {
  double_top:"Double Top", double_bottom:"Double Bottom", asc_triangle:"Ascending Triangle",
  desc_triangle:"Descending Triangle", bull_flag:"Bull Flag", bear_flag:"Bear Flag",
  hammer:"Hammer / Bullish Pinbar", shooting_star:"Shooting Star", bull_engulfing:"Bullish Engulfing",
  bear_engulfing:"Bearish Engulfing", level_breakout:"Level Breakout", volatility_squeeze:"Volatility Squeeze",
};
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const score = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
const sameSignal = (a: Signal,b: Signal) =>
  a.id === b.id && a.source === b.source && a.sourceFormationId === b.sourceFormationId &&
  a.sourceStatus === b.sourceStatus && a.exchange === b.exchange && a.symbol === b.symbol &&
  a.timeframe === b.timeframe && a.formation === b.formation && a.direction === b.direction &&
  a.status === b.status && a.confidence === b.confidence && a.entryPrice === b.entryPrice &&
  a.stopLoss === b.stopLoss && a.takeProfit === b.takeProfit && a.candleAt === b.candleAt;
const scope = (exchange: Exchange, timeframe: string, source: Source, minVolumeUsd: number) => [exchange, timeframe, source, minVolumeUsd].join(":");
const enabled = (settings: Settings, source: Source) => source === "regular" ? settings.hookRegularFormations !== false : !confirmedRestOnly() && settings.hookEarlyFormations === true;
const fresh = (at: unknown, now: number): at is number => typeof at === "number" && Number.isFinite(at) && at <= now + 2000 && now - at <= MAX_AGE;

/** Do not infer eligibility from a ticker, a spot pair, or an unformed result. */
export function readHookCandidates(data: unknown, exchange: Exchange, timeframe: string, source: Source, now = Date.now(), minVolumeUsd = 0, rejected: Rejections = {}): Row[] {
  if (!Array.isArray(data)) throw new Error("Некоректний список формацій h00k");
  const rows: Row[] = [];
  const reject = (reason: string, count = 1) => { if (count > 0) rejected[reason] = (rejected[reason] ?? 0) + count; };
  for (const coin of data) {
    const patterns = source === "regular" ? coin?.formations : coin?.earlyFormations;
    const count = Array.isArray(patterns) ? patterns.length : 0;
    if (!coin || coin.exchange !== exchange || coin.marketType !== "futures" || coin.timeframe !== timeframe ||
        coin.quoteAsset !== "USDT" || typeof coin.symbol !== "string" || !/^[A-Z0-9]{1,30}USDT$/.test(coin.symbol) ||
        !Number.isFinite(coin.currentPrice) || coin.currentPrice <= 0 ||
        (minVolumeUsd > 0 && (!Number.isFinite(coin.volume24hUsd) || coin.volume24hUsd < minVolumeUsd))) { reject("Невірний ринок, інструмент, ціна або обсяг", count); continue; }
    if (!fresh(coin.lastUpdated, now)) { reject("Застарілі дані монети", count); continue; }
    const proof = coin.formationData;
    const interval = tfMs(timeframe);
    if (!interval || proof?.contiguous !== true || !fresh(proof.collectedAt, now) ||
        proof.collectedAt > coin.lastUpdated || !Number.isSafeInteger(proof.lastClosedAt) ||
        proof.lastClosedAt <= 0 || proof.lastClosedAt > proof.collectedAt ||
        proof.lastClosedAt % interval !== 0 || now - proof.lastClosedAt > interval + 90_000) { reject("Застарілі або неповні дані свічок", count); continue; }
    if (!Array.isArray(patterns)) continue;
    for (const pattern of patterns) {
      if (!pattern || typeof pattern.id !== "string" || !pattern.id || pattern.id.length > 300 ||
          pattern.source === "screener_24h_preview" ||
          !Object.hasOwn(TYPES,pattern.patternKey) ||
          (pattern.bias !== "bullish" && pattern.bias !== "bearish")) { reject("Непідтримуваний тип або джерело формації"); continue; }
      const early = source === "early";
      const v = pattern.validation;
      const direction = pattern.bias === "bullish" ? "LONG" : "SHORT";
      const sourceStatus = early ? pattern.stage : pattern.status;
      if (early ? !["forming","potential"].includes(sourceStatus) :
        !["forming","ready_to_break","breakout","retest"].includes(sourceStatus) ||
        v?.enoughData !== true || v?.finiteData !== true || v?.closedCandleOnly !== true || v?.lookAheadSafe !== true) { reject("Не пройдено перевірку структури або свічок"); continue; }
      // Match the site's displayed "Вхід підтверджено" (validation.passed), not just a breakout label.
      const confirmed = !early && ["breakout","retest"].includes(sourceStatus) &&
        v.passed === true && v.confirmed === true && v.breakoutConfirmed === true &&
        v.entryMode === (sourceStatus === "retest" ? "RETEST" : "BREAKOUT");
      const entryPrice = early ? pattern.breakoutEntry : pattern.levels?.entryPrice;
      const stopLoss = early ? pattern.breakoutStopLoss : pattern.levels?.stopLossPrice;
      const takeProfit = early ? pattern.target : pattern.levels?.targetPrice;
      if (!positive(entryPrice) || !positive(stopLoss) || !positive(takeProfit) ||
          (direction === "LONG" ? !(stopLoss < entryPrice && entryPrice < takeProfit) : !(takeProfit < entryPrice && entryPrice < stopLoss))) { reject("Некоректні рівні входу, TP або SL"); continue; }
      const rawScore = v?.confluence?.total ?? pattern.confidence;
      if (!early && !score(rawScore)) { reject("Некоректна оцінка формації"); continue; }
      const rawDetectedAt = early ? pattern.observedAt : pattern.detectedAt;
      // Early candidate observedAt comes from Kline.time (epoch seconds); regular IDs use milliseconds.
      if (!positive(rawDetectedAt)) { reject("Відсутній час виявлення"); continue; }
      const detectedAt = early && rawDetectedAt < 10_000_000_000 ? rawDetectedAt*1000 : rawDetectedAt;
      if (!Number.isSafeInteger(detectedAt) || detectedAt > now + 2000) { reject("Некоректний час виявлення"); continue; }
      const decisionAt = confirmed ? (sourceStatus === "retest" ? v.regularPlan?.retestClosedAt : v.regularPlan?.breakoutClosedAt) : proof.lastClosedAt;
      if (!positive(decisionAt) || decisionAt > proof.lastClosedAt || decisionAt % interval !== 0) { reject("Некоректний час підтвердження"); continue; }
      const signal: Signal = {
        id: JSON.stringify([source, exchange, coin.symbol, timeframe, pattern.id]),
        source: early ? "hook_early" : "hook_regular", sourceFormationId: pattern.id, sourceStatus,
        exchange, symbol:coin.symbol, timeframe, formation:TYPES[pattern.patternKey], direction,
        entryPrice, stopLoss, takeProfit, currentPrice:coin.currentPrice,
        confidence: early ? 0 : rawScore, analysisVersion:FORMATION_ANALYSIS_VERSION,
        status: confirmed ? "confirmed" : "watching", candleAt:decisionAt, detectedAt,
        description: String(early ? pattern.explanation ?? "" : pattern.description ?? "").slice(0,1000),
      };
      // Turning off confirmed-only is not permission to revive invalidated plans.
      const plan = v?.regularPlan;
      const invalidated = Array.isArray(plan?.afterEntry) && plan.afterEntry.some((bar: unknown) =>
        !Array.isArray(bar) || bar.length !== 2 || !positive(bar[0]) || !positive(bar[1]) || bar[0] < bar[1] ||
        (direction === "LONG" ? bar[1] <= stopLoss || bar[0] >= takeProfit : bar[0] >= stopLoss || bar[1] <= takeProfit));
      const blockReasons:string[]=[];
      if(early) blockReasons.push("Рання формація — лише спостереження");
      if(invalidated) blockReasons.push("Після сигналу досягнуто стоп або ціль, чи дані свічок некоректні");
      if(plan?.entryExpired===true) blockReasons.push("Торговий план h00k прострочено");
      if(v?.breakoutConfirmed===true && plan?.structureActive===false) blockReasons.push("Пробитий рівень втрачено");
      if(v?.entryMode==="WAIT_RETEST") blockReasons.push("Очікування ретесту h00k");
      if(v?.confluence?.flow?.entryBlockedByFlow===true) blockReasons.push("Потік угод блокує вхід");
      if(!isInsideHookPlan(signal,coin.currentPrice)) blockReasons.push("Поточна ціна поза планом h00k");
      const blocked=blockReasons.length>0;
      rows.push({symbol:coin.symbol,signal,blocked,blockReasons,until:Math.min(coin.lastUpdated+MAX_AGE,proof.collectedAt+MAX_AGE,proof.lastClosedAt+interval+90_000)});
    }
  }
  return rows;
}

export function isInsideHookPlan(signal: Signal, price: number) {
  return positive(price) && (signal.direction === "LONG"
    ? price > signal.stopLoss && price < signal.takeProfit
    : price < signal.stopLoss && price > signal.takeProfit);
}

export class HookFormationSources {
  private wake?:HookEntryWake;
  startWake(settings:()=>Settings){
    if(confirmedRestOnly()||this.wake)return;
    this.wake=new HookEntryWake((exchange,timeframe)=>{
      const s=settings();
      if(s.exchange===exchange&&s.timeframes.includes(timeframe)&&enabled(s,"regular"))
        void this.refreshScope(exchange,timeframe,"regular",s.hookMinVolumeUsd??0,true);
    });
    this.wake.start();
  }
  stopWake(){this.wake?.stop();this.wake=undefined;}
  private receipts?: HookReceiptStore;
  private receiptBusy=false;
  private receiptError:string|null=null;
  private nextReceiptAt=0;
  private decisionAuditError:string|null=null;
  attachReceiptStore(store:HookReceiptStore){this.receipts=store;}
  receiptDiagnostics(){
    try{return {enabled:!!this.receipts,busy:this.receiptBusy,error:this.receiptError,decisionAuditError:this.decisionAuditError,
      ...this.receipts?.stats(),decisions:this.receipts?.decisionStats(),transport:confirmedRestOnly()?"rest-only":"legacy",pollMs:confirmedRestOnly()?CONFIRMED_REST_POLL_MS:POLL_MS,wake:this.wake?.stats()??(confirmedRestOnly()?{enabled:false,connected:false}:undefined)};}
    catch{return {enabled:!!this.receipts,error:"Не вдалося прочитати локальний журнал h00k"};}
  }
  recordEntryDecision(signal:Signal,mode:"paper"|"live",state:"opened"|"pending"|"skipped",reason:string){
    if(!this.receipts||signal.source!=="hook_regular"||signal.status!=="confirmed")return;
    try{
      const eventId=createHash("sha256").update(JSON.stringify([signal.exchange,signal.symbol,signal.timeframe,
        signal.sourceFormationId,signal.sourceStatus,signal.candleAt])).digest("hex");
      this.receipts.decision(eventId,mode,signal.symbol,signal.timeframe,state,reason,this.now());
      this.decisionAuditError=null;
    }catch{this.decisionAuditError="Не вдалося записати рішення щодо входу";}
  }
  private receiptHeader():Record<string,string>{
    const token=process.env.HOOK_CONFIRMED_TOKEN;
    return token&&token.length>=32?{Authorization:"Bearer "+token}:{};
  }
  private async flushReceipts(){
    if(!this.receipts||this.receiptBusy||this.now()<this.nextReceiptAt)return;
    this.receiptBusy=true;
    this.nextReceiptAt=this.now()+15000;
    try{
      const ids=this.receipts.pending(this.now());
      if(!ids.length)return;
      this.receipts.attempted(ids,this.now());
      const result=await this.request("/api/formations/confirmed-entries/ack",{
        method:"POST",headers:{"Content-Type":"application/json",...this.receiptHeader()},body:JSON.stringify({ids}),
      },8000);
      const ack=result.acknowledged;
      if(!Array.isArray(ack)||new Set(ack).size!==ack.length||ack.some((id:unknown)=>typeof id!=="string"||!ids.includes(id)))throw new Error("Invalid receipt");
      this.receipts.acknowledge(ack,this.now());
      this.receiptError=ack.length===ids.length?null:"Не всі квитанції підтверджено h00k";
    }catch{this.receiptError="Не вдалося підтвердити доставку h00k";}
    finally{this.receiptBusy=false;}
  }
  private snapshots = new Map<string, Snapshot>();
  private jobs = new Map<string, Promise<void>>();
  private errors = new Map<string, string>();
  private connections = new Map<string, Connection>();
  private generation = 0;
  private generationController=new AbortController();
  private retryAt = new Map<string, number>();
  private earlyJobs = new Map<string,string>();
  invalidate() {
    this.generation++;
    this.generationController.abort();
    this.generationController=new AbortController();
    this.snapshots.clear();
    this.jobs.clear();
    this.errors.clear();
    this.connections.clear();
    this.retryAt.clear();
    this.earlyJobs.clear();
  }
  constructor(private fetcher: typeof fetch = fetch, private now: () => number = Date.now) {}
  private async request(path: string, init: RequestInit = {}, timeoutMs=45_000) {
    const response = await this.fetcher(new URL(path, "https://h00k.top"), {
      ...init, redirect: "error", cache: "no-store", signal: AbortSignal.any([this.generationController.signal,AbortSignal.timeout(timeoutMs)]),
    });
    if (!response.ok) throw new HookHttpError(response.status,retryAfter(response.headers.get("Retry-After"),this.now()));
    const body = await response.json().catch(error=>{
      if(error instanceof SyntaxError) throw new Error("API h00k повернув некоректний JSON");
      throw error;
    });
    if (body?.success !== true) throw new Error("Некоректна відповідь h00k");
    return body;
  }
  private refreshScope(exchange: Exchange, timeframe: string, source: Source, minVolumeUsd:number,wake=false) {
    const key = scope(exchange, timeframe, source, minVolumeUsd);
    const existing = this.jobs.get(key);
    if (existing) return existing;
    if (this.now() < (this.retryAt.get(key) ?? 0)) return Promise.resolve();
    const cached = this.snapshots.get(key);
    const restOnly=confirmedRestOnly()&&source==="regular";
    if(cached&&this.now()>=cached.checkedAt){
      // Only a proven rotating endpoint is cheap/cache-only. Legacy scans keep
      // the original throttling. Do not bypass error backoff or concurrent jobs.
      const fast=!!cached.upstream?.rotationCoverage&&(wake||!this.snapshotActive(cached,timeframe,this.now()));
      const poll=restOnly?CONFIRMED_REST_POLL_MS:fast?5000:POLL_MS,rest=restOnly?1000:fast?5000:MIN_REST_AFTER_RESPONSE_MS;
      if(this.now()<Math.max(cached.startedAt+poll,cached.checkedAt+rest))return Promise.resolve();
    }
    const generation = this.generation;
    const started = this.now();
    const previous = this.connections.get(key);
    const connection: Connection = {lastAttemptAt: started, lastSuccessAt: previous?.lastSuccessAt ?? null, consecutiveFailures: previous?.consecutiveFailures ?? 0, lastResponseMs: null};
    this.connections.set(key, connection);
    while (this.connections.size > 24) this.connections.delete(this.connections.keys().next().value!);
    const job = (async () => {
      try {
        let data: unknown;
        let receivedEventIds:string[]=[];
        let upstream:UpstreamSummary|undefined;
        let generatedAt:number|undefined;
        if (source === "regular") {
          const query = new URLSearchParams({exchange, timeframe, marketType:"futures", minVolume:String(minVolumeUsd)});
          // Opt-in until the matching h00k server endpoint is deployed and verified.
          // Never fall back silently on a version/scope mismatch.
          const confirmedFeed = process.env.HOOK_CONFIRMED_FEED === "1";
          if(restOnly&&!confirmedFeed)throw new Error("REST-only: канал підтверджених входів h00k вимкнено");
          if(restOnly)query.set("cacheOnly","1");
          const body=await this.request((confirmedFeed ? "/api/formations/confirmed-entries?" : "/api/screener/scan?") + query,confirmedFeed?{headers:this.receiptHeader()}: {},restOnly?8000:45000);
          if (confirmedFeed) {
            const s=body.scope, at=this.now();
            if(body.version!==1 || s?.exchange!==exchange || s?.timeframe!==timeframe ||
              s?.marketType!=="futures" || s?.minVolumeUsd!==minVolumeUsd ||
              !Number.isSafeInteger(body.generatedAt) || body.generatedAt>at+2000 || at-body.generatedAt>MAX_AGE ||
              !Array.isArray(body.data) || !Number.isSafeInteger(body.confirmedCount) ||
              body.confirmedCount!==body.data.reduce((n:number,c:any)=>n+(Array.isArray(c?.formations)?c.formations.length:0),0))
              throw new Error("Некоректна версія, область або час каналу підтверджених входів");
            generatedAt=body.generatedAt;
            if(restOnly&&(at-body.generatedAt>=12000||Math.floor(at/tfMs(timeframe))!==Math.floor(body.generatedAt/tfMs(timeframe))))
              throw new Error("REST-only: знімок формацій застарів до отримання");
            const counts=[body.scannedCoins,body.scannedPatterns,body.confirmedCount,body.candidateLimit];
            if(counts.some(n=>!Number.isSafeInteger(n)||n<0)||body.scannedCoins>body.candidateLimit||
              body.data.length>body.scannedCoins||body.confirmedCount>body.scannedPatterns)
              throw new Error("Некоректні лічильники покриття h00k");
            upstream={scannedCoins:body.scannedCoins,scannedPatterns:body.scannedPatterns,confirmedCount:body.confirmedCount,candidateLimit:body.candidateLimit};
            const rotation=body.rotationCoverage;
            if(restOnly&&(body.cacheOnly!==true||!rotation))throw new Error("h00k не підтвердив спільний кеш формацій");
            if(rotation!==undefined){
              const count=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0&&n<=body.candidateLimit;
              const timestamp=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0&&n<=at+2000;
              if(!rotation||rotation.universe!==body.candidateLimit||rotation.freshRows!==body.scannedCoins||
                !count(rotation.checkedLatestClose)||!count(rotation.attemptedSinceClose)||!count(rotation.neverChecked)||
                rotation.freshRows>rotation.checkedLatestClose||
                !timestamp(rotation.latestCloseAt)||rotation.latestCloseAt!==Math.floor(body.generatedAt/tfMs(timeframe))*tfMs(timeframe)||
                !timestamp(rotation.catalogAt)||at-rotation.catalogAt>MAX_AGE||
                (rotation.lastAttemptAt!==null&&!timestamp(rotation.lastAttemptAt))||
                (rotation.lastCompletedAt!==null&&!timestamp(rotation.lastCompletedAt))||
                !Number.isSafeInteger(rotation.batchBudget)||rotation.batchBudget<1||rotation.batchBudget>75)
                throw new Error("Некоректне покриття ротації h00k");
              upstream.rotationCoverage={universe:rotation.universe,checkedLatestClose:rotation.checkedLatestClose,
                attemptedSinceClose:rotation.attemptedSinceClose,neverChecked:rotation.neverChecked,
                latestCloseAt:rotation.latestCloseAt,catalogAt:rotation.catalogAt,lastAttemptAt:rotation.lastAttemptAt,
                lastCompletedAt:rotation.lastCompletedAt,freshRows:rotation.freshRows,batchBudget:rotation.batchBudget};
              // Optional measurement only: malformed telemetry is discarded, not
              // interpreted as permission to enter or a reason to alter risk.
              const f=rotation.firstCheckCoverage;
              if(f&&f.windowMs===180000&&typeof f.windowElapsed==="boolean"&&
                [f.observed,f.checkedWithinWindow,f.checkedAfterWindow,f.notYetChecked].every(count)&&
                f.observed===f.checkedWithinWindow+f.checkedAfterWindow&&f.observed+f.notYetChecked===rotation.universe&&
                f.missedWindow===(f.windowElapsed?rotation.universe-f.checkedWithinWindow:null)&&
                (f.observed===0?[f.p50Ms,f.p95Ms,f.maxMs].every(v=>v===null):
                  [f.p50Ms,f.p95Ms,f.maxMs].every(v=>Number.isSafeInteger(v)&&v>=0&&v<=Math.max(0,body.generatedAt-rotation.latestCloseAt))&&
                  f.p50Ms<=f.p95Ms&&f.p95Ms<=f.maxMs)){
                upstream.rotationCoverage.firstCheckCoverage={windowMs:f.windowMs,windowElapsed:f.windowElapsed,
                  observed:f.observed,checkedWithinWindow:f.checkedWithinWindow,checkedAfterWindow:f.checkedAfterWindow,
                  notYetChecked:f.notYetChecked,missedWindow:f.missedWindow,p50Ms:f.p50Ms,p95Ms:f.p95Ms,maxMs:f.maxMs};
              }
            }
            const d=body.scanDiagnostics;
            if(d!==undefined){
              const validCount=(n:unknown)=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0&&n<=body.scannedPatterns;
              const validMap=(m:unknown):m is Rejections=>!!m&&typeof m==="object"&&!Array.isArray(m)&&
                Object.entries(m).length<=30&&Object.entries(m).every(([k,v])=>k.length<=180&&validCount(v));
              if(!validCount(d?.passed)||!validCount(d?.confirmed)||!validCount(d?.breakoutConfirmed)||
                !validMap(d?.statuses)||!validMap(d?.rejectionCounts))throw new Error("Некоректна діагностика h00k");
              upstream.diagnostics={passed:d.passed,confirmed:d.confirmed,breakoutConfirmed:d.breakoutConfirmed,
                statuses:d.statuses,rejectionCounts:d.rejectionCounts};
            }
            if(body.journalEnabled===true){
              if(!this.receipts)throw new Error("Не налаштовано журнал отримання входів h00k");
              const expected=new Set<string>();
              for(const coin of body.data){
                if(!coin||coin.exchange!==exchange||coin.timeframe!==timeframe||!Array.isArray(coin.formations))
                  throw new Error("Некоректна область квитанції h00k");
                for(const f of coin.formations){
                  const v=f?.validation, p=v?.regularPlan;
                  const at=f?.status==="retest"?p?.retestClosedAt:p?.breakoutClosedAt;
                  if(!["breakout","retest"].includes(f?.status)||v?.passed!==true||v?.confirmed!==true||
                    typeof f?.id!=="string"||typeof coin.symbol!=="string"||!Number.isSafeInteger(at))
                    throw new Error("Некоректна подія підтвердженого входу");
                  expected.add(createHash("sha256").update(JSON.stringify([exchange,coin.symbol,timeframe,f.id,f.status,at])).digest("hex"));
                }
              }
              if(!Array.isArray(body.eventIds)||body.eventIds.length!==expected.size||
                new Set(body.eventIds).size!==expected.size||body.eventIds.some((id:unknown)=>typeof id!=="string"||!expected.has(id)))
                throw new Error("Некоректні ID підтверджених входів h00k");
              receivedEventIds=body.eventIds;
            }else if(this.receipts)throw new Error("Журнал підтверджених входів h00k вимкнено");
          }
          data=body.data;
          if (body.count!==undefined && (!Array.isArray(data) || body.count!==data.length))
            throw new Error("Неповна відповідь звичайних формацій h00k");
        } else {
          const params = { exchange, marketType:"futures", timeframe, minVolumeUsd };
          const known=this.earlyJobs.get(key);
          const {scan}=known
            ? await this.request("/api/screener/early/status?"+new URLSearchParams({id:known}))
            : await this.request("/api/screener/early/start", {
                method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(params),
              });
          if (generation!==this.generation) return;
          if (!scan || scan.params?.exchange !== exchange || scan.params?.marketType !== "futures" ||
              scan.params?.timeframe !== timeframe ||
              (scan.params.minVolumeUsd!==undefined && scan.params.minVolumeUsd!==minVolumeUsd) ||
              (known && scan.id!==known) || !["running","completed"].includes(scan.status)) {
            this.earlyJobs.delete(key);
            throw new Error("Некоректне або завершене із помилкою завдання раннього пошуку");
          }
          if (scan.status==="running" && typeof scan.id==="string" && /^[a-f0-9-]{36}$/i.test(scan.id))
            this.earlyJobs.set(key,scan.id);
          else this.earlyJobs.delete(key);
          // Keep a verified running job ID even while its data is incomplete. Poll it rather than restarting it.
          if (!Array.isArray(scan.missingSources) || scan.missingSources.length || scan.failed > 0)
            throw new Error("Ранній пошук ще не готовий або неповний");
          data = scan.data;
        }
        if (generation !== this.generation) return;
        const now = this.now();
        const rejected: Rejections = {};
        const candidates=readHookCandidates(data,exchange,timeframe,source,now,minVolumeUsd,rejected);
        const rows=new Map<string,Row>(), conflicting=new Set<string>();
        for(const row of candidates) {
          const id=row.signal.id, previous=rows.get(id);
          if (previous && (!sameSignal(previous.signal,row.signal) || previous.blocked!==row.blocked)) {
            conflicting.add(id); rows.delete(id);
          } else if (!conflicting.has(id)) {
            rows.set(id,previous ? {...row,until:Math.min(previous.until,row.until)} : row);
          }
        }
        if (conflicting.size) throw new Error("Суперечливі дублікати формацій h00k");
        const list=data as any[];
        const receivedPatterns=list.reduce((sum,coin)=>{
          const patterns=source==="regular"?coin?.formations:coin?.earlyFormations;
          return sum+(Array.isArray(patterns)?patterns.length:0);
        },0);
        // Durable receipt records prove transport, not eligibility or order execution.
        if(receivedEventIds.length)this.receipts!.receive(receivedEventIds,now);
        this.snapshots.set(key, {generatedAt,upstream,rejected,rows,startedAt:started,checkedAt:now,receivedCoins:list.length,receivedPatterns,responseMs:Math.max(0,now-started)});
        // Bound the number of snapshots even when callers change filters without invalidating.
        while (this.snapshots.size>24) this.snapshots.delete(this.snapshots.keys().next().value!);
        this.connections.set(key, {...connection,lastSuccessAt:now,consecutiveFailures:0,lastResponseMs:Math.max(0,now-started)});
        this.errors.delete(key);
        this.retryAt.delete(key);
      } catch (error) {
        // Never keep a last-good allowlist after a failed refresh.
        if (generation !== this.generation) return;
        this.snapshots.delete(key);
        // Transient errors must not discard a verified running job. An expired ID must be restarted.
        if (source==="early" && error instanceof HookHttpError && [400,404,410].includes(error.status)) this.earlyJobs.delete(key);
        const failedAt = this.now();
        const failures = connection.consecutiveFailures + 1;
        this.connections.set(key, {...connection,consecutiveFailures:failures,lastResponseMs:Math.max(0,failedAt-started)});
        // Retry independently by scope, with bounded backoff; never reuse a failed allowlist.
        this.retryAt.set(key,Math.max(failedAt+(restOnly?3000:15000)*2**Math.min(2,failures-1),error instanceof HookHttpError ? error.retryAt??0 : 0));
        this.errors.set(key, error instanceof Error ? (error.name==="TimeoutError" || error.name==="AbortError" ? "Час очікування API h00k вичерпано" : error.message.slice(0,200)) : "Джерело недоступне");
        while (this.errors.size>24) this.errors.delete(this.errors.keys().next().value!);
        while (this.retryAt.size>24) this.retryAt.delete(this.retryAt.keys().next().value!);
      }
    })().finally(()=>{ if (generation === this.generation) this.jobs.delete(key); });
    this.jobs.set(key,job);
    return job;
  }
  async refresh(settings: Settings) {
    const tasks: Promise<void>[] = [];
    for (const tf of settings.timeframes) {
      if (!(HOOK_FORMATION_TIMEFRAMES as readonly string[]).includes(tf)) continue;
      for (const source of ["regular","early"] as const) if (enabled(settings,source))
        tasks.push(this.refreshScope(settings.exchange,tf,source,settings.hookMinVolumeUsd ?? 0));
    }
    await Promise.all(tasks);
    void this.flushReceipts();
  }
  private snapshotActive(snapshot:Snapshot|undefined,timeframe:string,now:number):snapshot is Snapshot{
    if(!snapshot||now<snapshot.checkedAt||now-snapshot.checkedAt>=(confirmedRestOnly()?12000:REFRESH_MS))return false;
    if(confirmedRestOnly()&&(snapshot.generatedAt===undefined||now-snapshot.generatedAt>=12000))return false;
    const rotation=snapshot.upstream?.rotationCoverage;
    if(rotation){
      const interval=tfMs(timeframe);
      if(!interval||rotation.latestCloseAt!==Math.floor(now/interval)*interval)return false;
    }
    return true;
  }
  private activeRows(settings: Settings, source: Source): Row[] {
    if (!enabled(settings,source)) return [];
    const now=this.now();
    return settings.timeframes.flatMap(tf=>{
      const snapshot=this.snapshots.get(scope(settings.exchange,tf,source,settings.hookMinVolumeUsd ?? 0));
      if (!this.snapshotActive(snapshot,tf,now)) return [];
      return [...snapshot.rows.values()].filter(row=>row.until>now);
    });
  }
  has(key: Key, settings: Settings, source: Source) {
    return this.activeRows(settings,source).some(r=>r.signal.exchange===key.exchange && r.symbol===key.symbol && r.signal.timeframe===key.timeframe);
  }
  allows(key: Key, settings: Settings) { return this.has(key,settings,"regular") || this.has(key,settings,"early"); }
  signals(settings: Settings) {
    return (["regular","early"] as const).flatMap(source=>this.activeRows(settings,source).map(row=>row.signal))
      .filter(signal=>formationIsVisible(signal,settings,this.now()));
  }
  private exactRegularRow(signal:Signal,settings:Settings):Row|undefined {
    if(signal.source!=="hook_regular" || !enabled(settings,"regular") ||
      signal.exchange!==settings.exchange || !settings.timeframes.includes(signal.timeframe)) return;
    const now=this.now();
    const snapshot=this.snapshots.get(scope(settings.exchange,signal.timeframe,"regular",settings.hookMinVolumeUsd??0));
    if(!this.snapshotActive(snapshot,signal.timeframe,now)) return;
    const row=snapshot.rows.get(signal.id);
    return row && row.until>now && sameSignal(signal,row.signal)?row:undefined;
  }
  eligibleSignals(settings:Settings) {
    const now=this.now();
    return this.activeRows(settings,"regular").filter(row=>!row.blocked && signalAllowsEntry(row.signal,settings,now)).map(row=>row.signal);
  }
  allowsEntry(signal: Signal, settings: Settings) {
    // Early candidates have no confirmed entry or calibrated score on h00k. Never manufacture either.
    if (!signalAllowsEntry(signal,settings,this.now())) return false;
    const row=this.exactRegularRow(signal,settings);
    return !!row && !row.blocked;
  }
  entryReasons(signal:Signal,settings:Settings):string[] {
    if(signal.source==="hook_early") return ["Рання формація — лише спостереження"];
    if(signal.source!=="hook_regular") return ["Невідоме джерело формації"];
    const row=this.exactRegularRow(signal,settings);
    if(!row) return ["Формація h00k більше не актуальна"];
    const reasons=[...row.blockReasons];
    if(signal.status!=="confirmed") reasons.push("Вхід h00k ще не підтверджено");
    if(this.now()-signal.candleAt>settings.maxSignalAgeSeconds*1000) reasons.push("Перевищено максимальний вік сигналу");
    if(!signalAllowsEntry(signal,settings,this.now()) && !reasons.length) reasons.push("Не відповідає фільтрам входу");
    return reasons;
  }
  diagnostics(settings?:Settings) { if(!settings) return Object.fromEntries(this.errors); const keys=new Set(settings.timeframes.flatMap(tf=>(["regular","early"] as const).filter(source=>enabled(settings,source)).map(source=>scope(settings.exchange,tf,source,settings.hookMinVolumeUsd??0)))); return Object.fromEntries([...this.errors].filter(([key])=>keys.has(key))); }
  coverage(settings:Settings) {
    const now=this.now();
    return settings.timeframes.flatMap(timeframe=>(["regular","early"] as const).filter(source=>enabled(settings,source)).map(source=>{
      const key=scope(settings.exchange,timeframe,source,settings.hookMinVolumeUsd ?? 0), snapshot=this.snapshots.get(key);
      const supported=(HOOK_FORMATION_TIMEFRAMES as readonly string[]).includes(timeframe);
      const active=this.snapshotActive(snapshot,timeframe,now);
      const rows=active?[...snapshot!.rows.values()].filter(row=>row.until>now):[];
      const connection=this.connections.get(key);
      const rejectionCounts: Rejections = {...(active ? snapshot?.rejected : {})};
      const add=(reason:string)=>{rejectionCounts[reason]=(rejectionCounts[reason]??0)+1;};
      if(active) for(const row of snapshot!.rows.values()) {
        if(row.until<=now) {add("Термін актуальності даних минув"); continue;}
        if(!formationIsVisible(row.signal,settings,now)) {
          if(settings.confirmedOnly && row.signal.status!=="confirmed") add("Вхід ще не підтверджено");
          else if(row.signal.source!=="hook_early" && row.signal.confidence<settings.minScore) add("Оцінка нижче порогу");
          else if(!settings.formationTypes.includes(row.signal.formation)) add("Тип формації вимкнено");
          else if(now-row.signal.candleAt>Math.max(tfMs(row.signal.timeframe),settings.maxSignalAgeSeconds*1000)) add("Перевищено максимальний вік сигналу");
          else add("Не відповідає фільтрам видимості");
        } else if(row.blocked) add(row.blockReasons[0]??"Торговий план заблоковано");
        else if(row.signal.status!=="confirmed") add("Вхід h00k ще не підтверджено");
        else if(!signalAllowsEntry(row.signal,settings,now)) add("Перевищено максимальний вік сигналу або рання формація");
      }
      return {lastAttemptAt:connection?.lastAttemptAt??null,lastSuccessAt:connection?.lastSuccessAt??null,consecutiveFailures:connection?.consecutiveFailures??0,lastResponseMs:connection?.lastResponseMs??null,nextRetryAt:this.retryAt.get(key)??null,rejectionCounts,key,timeframe,source,supported,checkedAt:snapshot?.checkedAt??null,responseMs:snapshot?.responseMs??null,
        upstream:active?snapshot?.upstream??null:null,refreshing:this.jobs.has(key),fresh:active,receivedCoins:snapshot?.receivedCoins??null,
        receivedPatterns:snapshot?.receivedPatterns??null,validPatterns:rows.length,
        visiblePatterns:rows.filter(row=>formationIsVisible(row.signal,settings,now)).length,
        eligiblePatterns:rows.filter(row=>!row.blocked && signalAllowsEntry(row.signal,settings,now)).length,
        error:supported?this.errors.get(key)??null:"Таймфрейм не підтримується джерелом h00k"};
    }));
  }
  counts(settings: Settings) {
    return Object.fromEntries((["regular","early"] as const).map(source=>[source,new Set(this.activeRows(settings,source).map(r=>r.symbol)).size]));
  }
}
