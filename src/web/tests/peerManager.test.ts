import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPeers, configure } from '../src/peerManager.ts';
const servers = [{ urls: ['stun:s','turn:t','turns:u'] }];
test('strict policies filter individual URLs in mixed configurations',()=>{
  assert.deepEqual(configure(servers,'direct').iceServers,[{urls:['stun:s']}]);
  assert.deepEqual(configure(servers,'relay'),{iceServers:[{urls:['turn:t','turns:u']}],iceTransportPolicy:'relay'});
});
function fixture(t: import('node:test').TestContext, policy: 'auto'|'direct'='auto') {
  t.mock.timers.enable({apis:['setTimeout']});
  let now=1;
  t.mock.method(performance,'now',()=>now);
  const pcs: Peer[]=[], played: number[]=[], messages: string[]=[], errors: string[]=[];
  class Peer {
    connectionState='new'; route='host'; count=0; frozen=false;
    ontrack!: (e:unknown)=>void; onconnectionstatechange!: ()=>void;
    constructor(){pcs.push(this);}
    close(){this.connectionState='closed';}
    async connect(route='host'){
      this.route=route;this.ontrack({streams:[{}]});this.connectionState='connected';this.onconnectionstatechange();await flush();
    }
    async getStats(){
      if(!this.frozen)this.count+=25;
      return new Map<string,unknown>([['p',{type:'candidate-pair',nominated:true,state:'succeeded',localCandidateId:'a',remoteCandidateId:'b'}],['a',{candidateType:this.route}],['b',{candidateType:'host'}],['r',{type:'inbound-rtp',kind:'audio',packetsReceived:this.count}]]);
    }
  }
  Object.assign(globalThis,{RTCPeerConnection:Peer});
  const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
  const tick=async(ms:number)=>{now+=ms;t.mock.timers.tick(ms);await flush();};
  const m=createPeers(servers,policy,{send:(type,_,id)=>messages.push(`${type}:${id}`),visible:()=>true,use:pc=>played.push(pcs.indexOf(pc as unknown as Peer)),interrupted:()=>{},fail:r=>errors.push(r)});
  t.after(()=>{m.close();Reflect.deleteProperty(globalThis,'RTCPeerConnection');});
  return {pcs,played,messages,errors,tick,m};
}
test('early relay waits for direct and losing events cannot replace it',async t=>{
  const {pcs,played,tick,m}=fixture(t);
  await tick(800);await pcs[1].connect('relay');assert.deepEqual(played,[]);
  await pcs[0].connect();await tick(3000);await m.signal('attempt_failed',{},2);
  assert.deepEqual(played,[0]);assert.equal(pcs[1].connectionState,'closed');
});
test('direct-only timeout never creates a fallback',async t=>{
  const {pcs,errors,tick}=fixture(t,'direct');await tick(12000);
  assert.equal(pcs.length,1);assert.match(errors[0],/直连/);
});
for(const rollback of [true,false])test(`verified upgrade with rollback=${rollback}`,async t=>{
  const {pcs,played,tick}=fixture(t);await tick(800);await pcs[1].connect('relay');await tick(2200);
  assert.deepEqual(played,[1]);await tick(10000);await pcs[2].connect();
  for(let i=0;i<4;i++)await tick(500);
  assert.deepEqual(played,[1,2]);pcs[2].frozen=rollback;await tick(3000);
  assert.deepEqual(played,rollback?[1,2,1]:[1,2]);assert.equal(pcs[rollback?2:1].connectionState,'closed');
});
