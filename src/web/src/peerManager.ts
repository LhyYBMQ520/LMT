import { selectedPair } from './icePath.ts';

type Mode = 'direct' | 'relay' | 'all';
type Attempt = {
  id: number; pc: RTCPeerConnection; mode: Mode; pending: RTCIceCandidateInit[];
  stream?: MediaStream; route?: string; started: number; ready?: number;
};
type Hooks = {
  send(type: string, payload: unknown, connectionId: number): void;
  use(pc: RTCPeerConnection, stream: MediaStream): void;
  fail(reason: string): void;
  interrupted(): void;
  visible(): boolean;
};
export function configure(servers: RTCIceServer[], mode: Mode): RTCConfiguration {
  const iceServers = servers.flatMap(server => {
    const urls = [server.urls].flat().filter(url => mode === 'all' ||
      (mode === 'direct' ? /^stuns?:/i : /^turns?:/i).test(url));
    return urls.length ? [{ ...server, urls }] : [];
  });
  return { iceServers, iceTransportPolicy: mode === 'relay' ? 'relay' : 'all' };
}

export function createPeers(servers: RTCIceServer[], policy: 'auto' | 'direct' | 'relay' | undefined, hooks: Hooks) {
  const attempts = new Map<number, Attempt>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const started = performance.now();
  const canRelay = !!configure(servers, 'relay').iceServers?.length;
  let next = 0, stopped = false, fallback = false, expired = false;
  let active: Attempt | undefined, previous: Attempt | undefined;
  const history: string[] = [];
  let relayTime = 0, relayStart: number | undefined;
  function diagnostics() {
    const now = performance.now();
    const duration = relayTime + (relayStart == null ? 0 : now-relayStart);
    return history.join('\n') + (duration ? '\n选中中继约 ' + Math.round(duration/1000) + ' 秒' : '');
  }
  function log(a: Attempt, label: string) {
    history.push(`#${a.id} ${a.mode} +${Math.round(performance.now()-started)} ms ${label}`);
    if (history.length > 10) history.shift();
  }
  function delay(ms: number, action: () => void) {
    const timer = setTimeout(() => { timers.delete(timer); if (!stopped) action(); }, ms);
    timers.add(timer);
  }
  function release(a: Attempt) {
    if (!attempts.delete(a.id)) return;
    if (a === previous) previous = undefined;
    a.pc.close();
    if (policy && !stopped) hooks.send('release', {}, a.id);
  }
  function close() {
    stopped = true;
    timers.forEach(clearTimeout); timers.clear();
    attempts.forEach(release);
  }
  function fail(reason: string) { attempts.forEach(release); close(); hooks.fail(reason); }
  function activate(a: Attempt) {
    if (!a.stream || !attempts.has(a.id) || a.pc.connectionState !== 'connected') return;
    if (relayStart != null) relayTime += performance.now()-relayStart;
    relayStart = a.route === 'relay' ? performance.now() : undefined;
    active = a;
    log(a, '播放');
    hooks.use(a.pc, a.stream);
  }
  function select(a: Attempt) {
    if (active || !a.ready || !a.stream || a.pc.connectionState !== 'connected') return;
    if (policy === 'auto' && a.mode === 'all' && a.route !== 'direct' && !expired && attempts.size > 1) return;
    activate(a);
    attempts.forEach(other => { if (other !== a) release(other); });
    if (policy === 'auto' && a.mode === 'all' && a.route !== 'direct') {
      for (const ms of [10000, 30000, 120000]) delay(ms, () => {
        if (active === a && attempts.size === 1 && hooks.visible() && a.pc.connectionState === 'connected') start('direct');
      });
    }
  }
  function backup() {
    if (active || fallback || policy !== 'auto' || !canRelay) return;
    fallback = true; start('all');
  }
  function broken(a: Attempt) {
    if (!attempts.has(a.id)) return;
    log(a,'失败');
    if (active === a) {
      if (previous?.pc.connectionState === 'connected') {
        const old = previous; previous = undefined; release(a); activate(old); return;
      }
      fail('音频连接中断，请重新连接。'); return;
    }
    release(a);
    if (active) return;
    backup();
    attempts.forEach(select);
    if (!attempts.size) fail(policy === 'direct' ? '直连失败，房主已禁用 TURN。' : '音频协商失败，请检查网络及 TURN 配置。');
  }
  // A replacement must deliver packets over a sustained interval before touching the player.
  async function verify(a: Attempt, first = 0, last = 0, lost = 0) {
    const old = active;
    if (!old || old === a || !attempts.has(a.id)) return;
    try {
      const stats = await a.pc.getStats();
      if (active !== old || !attempts.has(a.id)) return;
      const pair = selectedPair(stats);
      let packets = 0, loss = 0, jitter = 0;
      stats.forEach(r => { if (r.type === 'inbound-rtp' && (r.kind ?? r.mediaType) === 'audio') {
        packets = r.packetsReceived; loss = r.packetsLost ?? 0; jitter = r.jitter ?? 0;
      }});
      if (!hooks.visible() || pair?.route !== 'direct' || a.pc.connectionState !== 'connected' ||
          !a.stream || (last && packets <= last) || jitter > .1 || (pair.rtt ?? 0) > 1 ||
          (last && loss-lost > (packets-last)*.1)) { broken(a); return; }
      const since = first || (packets ? performance.now() : 0);
      if (!since || performance.now()-since < 2000) {
        delay(500, () => void verify(a, since, packets, loss)); return;
      }
      previous = old; activate(a);
      delay(3000, () => {
        if (active !== a || previous !== old) return;
        void a.pc.getStats().then(report => {
          if (active !== a || previous !== old) return;
          let flowing = false;
          report.forEach(r => { if (r.type === 'inbound-rtp' && r.packetsReceived > packets) flowing = true; });
          if (!flowing || a.pc.connectionState !== 'connected') broken(a); else release(old);
        }).catch(() => { if (previous === old) broken(a); });
      });
    } catch { broken(a); }
  }
  async function ready(a: Attempt) {
    if (!a.stream || a.pc.connectionState !== 'connected' || !attempts.has(a.id)) return;
    if (active === a) { hooks.use(a.pc, a.stream); return; }
    if (a.ready || a === previous) return;
    const stats = await a.pc.getStats().catch(() => undefined);
    if (!attempts.has(a.id) || a.ready || a.pc.connectionState !== 'connected') return;
    a.route = stats && selectedPair(stats)?.route;
    if ((a.mode === 'direct' && a.route === 'relay') || (a.mode === 'relay' && a.route === 'direct')) { broken(a); return; }
    a.ready = performance.now() || 1;
    log(a, `${a.route ?? '未知'} 建连 ${Math.round(a.ready-a.started)} ms`);
    if (active) void verify(a); else select(a);
  }
  function start(mode: Mode) {
    if (stopped || attempts.size >= 2) return;
    const id = policy ? ++next : 0;
    let pc: RTCPeerConnection;
    try { pc = new RTCPeerConnection(configure(servers, mode)); }
    catch { if (!attempts.size) fail('浏览器无法创建音频连接，请检查 ICE 配置。'); return; }
    const a: Attempt = { id, pc, mode, pending: [], started: performance.now() };
    attempts.set(id,a); log(a,'开始');
    pc.onicecandidate = e => { if (e.candidate && attempts.has(id)) hooks.send('ice',e.candidate.toJSON(),id); };
    pc.ontrack = e => { a.stream = e.streams[0] ?? new MediaStream([e.track]); void ready(a); };
    pc.onconnectionstatechange = () => {
      if (!attempts.has(id)) return;
      if (pc.connectionState === 'connected') void ready(a);
      else if (pc.connectionState === 'failed') broken(a);
      else if (pc.connectionState === 'disconnected') {
        if (a === active && previous?.pc.connectionState === 'connected') { broken(a); return; }
        if (a === active) hooks.interrupted();
        delay(5000, () => { if (pc.connectionState === 'disconnected') broken(a); });
      }
    };
    if (active) delay(12000, () => { if (active !== a) release(a); });
    if (policy) hooks.send('attempt',mode,id);
  }
  async function signal(type: string, payload: unknown, id = 0) {
    const a = attempts.get(id); if (!a) return;
    const pc = a.pc;
    try {
      if (type === 'attempt_failed') { broken(a); return; }
      if (type === 'ice') {
        if (pc.remoteDescription) await pc.addIceCandidate(payload as RTCIceCandidateInit);
        else if (a.pending.length < 256) a.pending.push(payload as RTCIceCandidateInit);
        return;
      }
      await pc.setRemoteDescription(payload as RTCSessionDescriptionInit);
      for (const candidate of a.pending.splice(0)) await pc.addIceCandidate(candidate);
      const answer = await pc.createAnswer(); await pc.setLocalDescription(answer);
      if (attempts.has(id)) hooks.send('answer',answer,id);
    } catch { if (type !== 'ice') broken(a); else log(a, '候选未被接受'); }
  }
  if (policy === 'relay' && !canRelay) fail('仅中继模式需要服务端配置 TURN。');
  else {
    start(!policy ? 'all' : policy === 'relay' ? 'relay' : 'direct');
    delay(800,backup);
    delay(3000, () => { expired=true; attempts.forEach(select); });
    delay(policy ? 12000 : 30000, () => { if (!active) fail(policy === 'direct' ? '直连超时，房主已禁用 TURN。' : '音频连接超时，请重连或检查 TURN 配置。'); });
  }
  return { close, signal, diagnostics };
}
