import type { Exchange } from "./config";
const URL="wss://h00k.top/api/formations/confirmed-entries/live";
const TIMEFRAMES=new Set(["1m","5m","15m","1h","4h","1d"]);
/** WebSocket frames are wake hints, not trading signals. REST polling never stops. */
export class HookEntryWake {
  private socket:WebSocket|null=null;
  private retry:ReturnType<typeof setTimeout>|null=null;
  private watchdog:ReturnType<typeof setInterval>|null=null;
  private stopped=true;
  private failures=0;
  private connected=false;
  private lastFrameAt=0;
  private lastHintAt:number|null=null;
  constructor(private onHint:(exchange:Exchange,timeframe:string)=>void){}
  start(){
    if(process.env.HOOK_CONFIRMED_WS!=="1"||process.env.HOOK_CONFIRMED_FEED!=="1"||
      process.env.HOOK_CONFIRMED_JOURNAL!=="1"||(process.env.HOOK_CONFIRMED_TOKEN?.length??0)<32||!this.stopped)return;
    this.stopped=false;
    this.open();
  }
  private open(){
    if(this.stopped||this.socket)return;
    let socket:WebSocket;
    try{socket=new WebSocket(URL);}catch{this.schedule();return;}
    this.socket=socket;
    this.lastFrameAt=Date.now();
    const retry=()=>{
      if(this.socket!==socket)return;
      this.socket=null;this.connected=false;
      if(this.watchdog){clearInterval(this.watchdog);this.watchdog=null;}
      try{socket.close();}catch{}
      this.schedule();
    };
    this.watchdog=setInterval(()=>{if(Date.now()-this.lastFrameAt>(this.connected?50000:15000))retry();},5000);
    this.watchdog.unref?.();
    socket.addEventListener("open",()=>{
      if(this.socket!==socket)return;
      try{socket.send(JSON.stringify({type:"auth",token:process.env.HOOK_CONFIRMED_TOKEN}));}catch{retry();}
    });
    socket.addEventListener("message",(ev:MessageEvent)=>{
      if(this.socket!==socket||typeof ev.data!=="string"||ev.data.length>4096)return;
      try{
        const msg=JSON.parse(ev.data),now=Date.now();
        if(!Number.isSafeInteger(msg?.at)||Math.abs(now-msg.at)>60000)return;
        if(msg.type==="ready"){this.connected=true;this.failures=0;this.lastFrameAt=now;return;}
        if(!this.connected)return;
        if(msg.type==="heartbeat"){this.lastFrameAt=now;return;}
        if(msg.type!=="confirmed_entries_changed"||!Array.isArray(msg.scopes)||msg.scopes.length>12)return;
        this.lastFrameAt=now;this.lastHintAt=now;
        const seen=new Set<string>();
        for(const scope of msg.scopes){
          if(!scope||!["binance","bybit"].includes(scope.exchange)||!TIMEFRAMES.has(scope.timeframe))continue;
          const key=scope.exchange+":"+scope.timeframe;
          if(!seen.has(key)){seen.add(key);this.onHint(scope.exchange,scope.timeframe);}
        }
      }catch{/* Invalid frame is never an entry. */}
    });
    socket.addEventListener("error",retry);
    socket.addEventListener("close",retry);
  }
  private schedule(){
    if(this.stopped||this.retry)return;
    const delay=Math.min(60000,5000*2**Math.min(this.failures++,4));
    this.retry=setTimeout(()=>{this.retry=null;this.open();},delay);
    this.retry.unref?.();
  }
  stop(){
    this.stopped=true;this.connected=false;
    if(this.retry)clearTimeout(this.retry);this.retry=null;
    if(this.watchdog)clearInterval(this.watchdog);this.watchdog=null;
    const socket=this.socket;this.socket=null;
    try{socket?.close();}catch{}
  }
  stats(){return {enabled:!this.stopped,connected:this.connected,lastHintAt:this.lastHintAt,
    lastFrameAt:this.lastFrameAt||null,consecutiveFailures:this.failures};}
}
