import { WebSocket } from 'ws';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { Failure, type User } from './common.js';
import { BatchReceiver } from './batches.js';
import { gamePermissionsFor } from './permissions.js';
interface Pending { resolve:(value:unknown)=>void; reject:(error:Error)=>void; timer:NodeJS.Timeout; operation:string; sentAt:number; deadline:number }
export class Bridge {
  private peer?: WebSocket;
  private batches=new BatchReceiver();
  private watches = new Map<string,{fields:Record<string,unknown>;listeners:Set<(data:unknown,error?:string)=>void>;last?:unknown}>();
  private statusListeners = new Set<(connected:boolean)=>void>();
  onStatus(listener:(connected:boolean)=>void) { this.statusListeners.add(listener); return ()=>{this.statusListeners.delete(listener);}; }
  watch(key:string,fields:Record<string,unknown>,listener:(data:unknown,error?:string)=>void) {
    let watch=this.watches.get(key);
    if(!watch){
      if(this.watches.size>=32)throw new Failure(503,'Live subscription capacity reached');
      watch={fields,listeners:new Set()};this.watches.set(key,watch);
      const created=watch;
      if(this.connected)void this.call('watch',{watchId:key,...fields}).catch(()=>{
        if(this.watches.get(key)===created)for(const notify of created.listeners)notify(undefined,'Live subscription unavailable');
      });
    }
    const subscribed=watch;
    watch.listeners.add(listener);if(watch.last!==undefined)listener(watch.last);
    return ()=>{
      const current=this.watches.get(key);if(current!==subscribed)return;
      current.listeners.delete(listener);
      if(!current.listeners.size){this.watches.delete(key);if(this.connected)void this.call('unwatch',{watchId:key}).catch(()=>{});}
    };
  }
  private pending = new Map<string,Pending>();
  private timer: NodeJS.Timeout;
  private alive = false;
  private monotonic = false;
  private clock?: { offset:number; at:number };
  private calibrating?: Promise<void>;
  private calibrate(peer:WebSocket):Promise<void> {
    if(this.calibrating)return this.calibrating;
    const run=async()=>{
      let best:{offset:number;at:number;rtt:number}|undefined;
      for(let i=0;i<5;i++){
        if(this.peer!==peer)throw new Failure(503,'Minecraft bridge disconnected');
        const start=performance.now();
        const sample=await this.call('clock-sync') as {monotonicMs?:number};
        const end=performance.now(),rtt=end-start;
        if(typeof sample.monotonicMs!=='number'||!Number.isSafeInteger(sample.monotonicMs))throw new Failure(503,'Invalid Minecraft clock sample');
        // Lower bound on remote clock offset: never extend a deadline by network delay.
        if(rtt<=2000&&(!best||rtt<best.rtt))best={offset:sample.monotonicMs-end-100,at:end,rtt};
      }
      if(!best||this.peer!==peer)throw new Failure(503,'Minecraft clock calibration unavailable');
      this.clock=best;
      console.info('[bridge] monotonic clock calibrated',{roundTripMs:best.rtt});
    };
    const pending=run().finally(()=>{if(this.calibrating===pending)this.calibrating=undefined;});
    this.calibrating=pending;return pending;
  }
  private cached?: { value:unknown; at:number; peer:WebSocket };
  private refreshing?: Promise<unknown>;
  constructor(private timeout = 20_000) {
    this.timer = setInterval(()=>{
      if (!this.peer) return;
      try{this.batches.checkTimeout();}catch{this.peer.terminate();return;}
      if (!this.alive) { this.peer.terminate(); return; }
      this.alive = false; this.peer.ping();
      if(this.monotonic)void this.calibrate(this.peer).catch(error=>console.warn('[bridge] clock calibration failed',error.message));
    },20_000); this.timer.unref();
  }
  get connected() { return this.peer?.readyState === WebSocket.OPEN; }
  attach(peer: WebSocket, monotonic=false) {
    if (this.peer) { peer.close(1008,'A Minecraft server is already connected'); return; }
    this.batches.reset();
    this.peer = peer; this.alive = true; this.cached = undefined; this.monotonic=monotonic; this.clock=undefined; this.calibrating=undefined;
    peer.on('pong',()=>{ if (this.peer===peer) this.alive=true; });
    peer.on('message',(data,binary)=>{
      if (this.peer !== peer) return;
      try {
        if (binary) throw new Error('Text required');
        const message = this.batches.accept(data.toString());if(!message)return;
        if(message.event==='snapshot') {
          const watch=this.watches.get(String(message.watchId));if(!watch)return;
          if('data' in message){watch.last=message.data;if(watch.fields.target==='players')this.cached={value:message.data,at:Date.now(),peer};for(const listener of watch.listeners)listener(message.data);}
          else if(typeof message.error==='string'){delete watch.last;if(watch.fields.target==='players')this.cached=undefined;for(const listener of watch.listeners)listener(undefined,message.error);}
          return;
        }
        if (typeof message.id !== 'string') throw new Error('Missing request ID');
        const pending = this.pending.get(message.id); if (!pending) return;
        clearTimeout(pending.timer); this.pending.delete(message.id);
        if (typeof message.error === 'string') {
          const receivedAt=Date.now();
          console.warn('[bridge] game request failed', {
            operation:pending.operation, status:message.status, error:message.error,
            roundTripMs:receivedAt-pending.sentAt,
            deadlineRemainingMs:pending.deadline-receivedAt
          });
        }
        if (typeof message.error === 'string') pending.reject(new Failure(Number.isInteger(message.status) && Number(message.status)>=400 && Number(message.status)<=599 ? Number(message.status) : 502,message.error.slice(0,2000)));
        else if ('result' in message) pending.resolve(message.result);
        else pending.reject(new Failure(502,'Malformed game response'));
      } catch { peer.close(1007,'Invalid bridge response'); }
    });
    peer.on('error',()=>peer.terminate());
    peer.on('close',()=>{ if (this.peer!==peer) return; this.peer=undefined; this.batches.reset(); this.cached=undefined; this.failAll();for(const watch of this.watches.values())delete watch.last;for(const listener of this.statusListeners)listener(false); });
    for(const listener of this.statusListeners)listener(true);
    for(const [key,watch] of this.watches)void this.call('watch',{watchId:key,...watch.fields}).catch(()=>{for(const listener of watch.listeners)listener(undefined,'Live subscription unavailable');});
  }
  private offline() { return new Failure(503,'Minecraft server disconnected. A submitted command may have executed; inspect player history and audit before retrying.'); }
  private failAll() { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(this.offline()); } this.pending.clear(); }
  call(operation:string, fields:Record<string,unknown> = {}): Promise<unknown> {
    if (!this.connected) return Promise.reject(this.offline());
    if(this.monotonic&&operation!=='clock-sync'&&(!this.clock||performance.now()-this.clock.at>45_000)){
      const peer=this.peer!;
      if(operation==='mutate'||operation==='tsa-list-update'||operation==='tsa-setting-update'){
        void this.calibrate(peer).catch(()=>{});
        return Promise.reject(new Failure(503,'Minecraft clock calibration pending; retry the action'));
      }
      return this.calibrate(peer).then(()=>{if(this.peer!==peer)throw this.offline();return this.call(operation,fields);});
    }
    if (this.pending.size>=32) return Promise.reject(new Failure(503,'Minecraft bridge busy'));
    const id=randomUUID(), peer=this.peer!;
    // Keep mutation deadlines unchanged: never allow moderation actions to execute unexpectedly late.
    const timeoutMs=operation==='clock-sync'?3000:operation==='mutate'?this.timeout:60_000;
    const sentAt=Date.now(), deadline=sentAt+(operation==='mutate'?Math.min(this.timeout,15_000):45_000);
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{ this.pending.delete(id); console.warn('[bridge] request timed out', {operation,elapsedMs:Date.now()-sentAt,deadlineRemainingMs:deadline-Date.now()}); reject(new Failure(504,'Minecraft request timed out. Execution may have started; inspect player history and audit before retrying.')); },timeoutMs);
      this.pending.set(id,{resolve,reject,timer,operation,sentAt,deadline});
      const actor=fields.actor as User|undefined;
      const gameFields=actor?{...fields,actor:{
        name:actor.name,uuid:actor.uuid,rank:actor.rank,
        permissions:gamePermissionsFor(operation,actor.permissions??[])
      }}:fields;
      const monotonicDeadline=this.monotonic&&operation!=='clock-sync'&&this.clock
        ?Math.floor(performance.now()+this.clock.offset+(operation==='mutate'?Math.min(this.timeout,15_000):45_000)):undefined;
      const message=JSON.stringify({version:1,id,deadline,operation,...gameFields,monotonicDeadline});
      if (Buffer.byteLength(message)>65_536) { clearTimeout(timer); this.pending.delete(id); reject(new Failure(413,'Bridge request too large')); return; }
      peer.send(message,error=>{ if (error) { peer.terminate(); this.failAll(); } });
    });
  }
  async players() {
    if (!this.connected) throw this.offline();
    if (this.cached && this.cached.peer===this.peer && Date.now()-this.cached.at<2000) return this.cached.value;
    if (!this.refreshing) {
      const peer=this.peer!;
      this.refreshing=this.call('players').then(value=>{ if(this.peer===peer) this.cached={value,at:Date.now(),peer}; return value; }).finally(()=>{this.refreshing=undefined;});
    }
    return this.refreshing;
  }
  player(player:string, actor:User) { return this.call('player',{player,actor}); }
  mutate(player:string, actor:User, action:string, body:unknown) { this.cached=undefined; return this.call('mutate',{player,actor,action,body}); }
  close() { this.batches.reset(); clearInterval(this.timer); this.failAll(); this.peer?.terminate(); this.peer=undefined; }
}
