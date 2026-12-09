import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import { Bridge } from '../src/bridge.js';

test('negotiated monotonic deadlines tolerate unrelated clock origins', async()=>{
  const bridge=new Bridge();
  const origin=8_000_000;
  const peer=Object.assign(new EventEmitter(),{
    readyState:WebSocket.OPEN,
    terminate(){this.emit('close');},
    ping(){this.emit('pong');},
    send(raw:string, callback:(error?:Error)=>void){
      const request=JSON.parse(raw);
      callback();
      queueMicrotask(()=>{
        const now=Math.floor(performance.now()+origin);
        if(request.operation==='clock-sync'){
          this.emit('message',Buffer.from(JSON.stringify({id:request.id,result:{monotonicMs:now}})),false);
        }else{
          this.emit('message',Buffer.from(JSON.stringify({id:request.id,result:{remaining:request.monotonicDeadline-now}})),false);
        }
      });
    }
  });
  try {
    bridge.attach(peer as unknown as WebSocket,true);
    const result=await bridge.call('players') as {remaining:number};
    assert.ok(result.remaining>40_000&&result.remaining<=45_000);
    const mutation=await bridge.call('mutate') as {remaining:number};
    assert.ok(mutation.remaining>10_000&&mutation.remaining<=15_000);
  } finally { bridge.close(); }
});
