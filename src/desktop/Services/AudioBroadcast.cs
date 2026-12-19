using Concentus;
using Concentus.Enums;
using SIPSorcery.Net;
using SIPSorceryMedia.Abstractions;
using System.Text.Json;
using System.Threading.Channels;

namespace desktop.Services;

public sealed class AudioBroadcast : IAsyncDisposable
{
    private readonly RoomConnection room;
    private readonly object gate=new();
    private readonly SemaphoreSlim negotiation=new(1,1);
    private readonly CancellationTokenSource cancel=new();
    private readonly Channel<short[]> frames=Channel.CreateBounded<short[]>(new BoundedChannelOptions(5){FullMode=BoundedChannelFullMode.DropOldest,SingleReader=false});
    private readonly short[] assembling=new short[1920];
    private int used;
    private volatile bool capturing;
    private sealed class Attempt(RTCPeerConnection pc, string mode)
    {
        public readonly RTCPeerConnection Peer = pc;
        public readonly string Mode = mode;
        public readonly List<RTCIceCandidateInit> Pending = [];
        public readonly long Started = Environment.TickCount64;
        public bool Answered;
        public volatile bool Closed;
        public bool SendFailed;
        public int Host, Reflexive, Relay, V6;
    }
    private readonly Dictionary<uint, Attempt> attempts = [];
    private readonly string policy;
    private bool modern;
    public event Action<string>? Diagnostic;
    private string? guestId;
    private List<RTCIceServer> iceServers=[];
    private readonly Task audioTask;
    private readonly Task pathTask;
    private IceConnectionPath lastPath = IceConnectionPath.Waiting("等待访客连接");
    public event Action<string>? Status;
    public event Action<IceConnectionPath>? PathChanged;
    public event Action<string>? Failed;
    public event Action<double>? Level;
    public AudioBroadcast(RoomConnection room,string policy="auto"){this.policy=policy;this.room=room;room.Message+=HandleMessageAsync;audioTask=Task.Run(AudioLoopAsync);pathTask=Task.Run(PathLoopAsync);}
    private void UpdatePath()
    {
        lock(gate)
        {
            IceConnectionPath path;
            var peer=attempts.Values.FirstOrDefault(a=>a.Peer.connectionState==RTCPeerConnectionState.connected)?.Peer ?? attempts.Values.FirstOrDefault()?.Peer;
            try { path = peer == null ? IceConnectionPath.Waiting("等待访客连接") : IceConnectionPath.Read(peer); }
            catch { path = IceConnectionPath.Waiting("ICE 路径信息暂不可用"); }
            if(path == lastPath)return;
            lastPath=path;PathChanged?.Invoke(path);
        }
    }
    private async Task PathLoopAsync()
    {
        try
        {
            using var timer=new PeriodicTimer(TimeSpan.FromSeconds(2));
            while(await timer.WaitForNextTickAsync(cancel.Token))UpdatePath();
        }
        catch(OperationCanceledException) { }
    }
    public void SetCapturing(bool active,string error="")
    {
        lock(gate){capturing=active;used=0;while(frames.Reader.TryRead(out _)){};}
        if(room.Connected)room.Send("capture_state",new{active,error});
    }
    public void Push(short[] samples)
    {
        lock(gate){if(!capturing)return;
            int offset=0;double peak=0;
            while(offset<samples.Length){int count=Math.Min(assembling.Length-used,samples.Length-offset);Array.Copy(samples,offset,assembling,used,count);for(int i=offset;i<offset+count;i++)peak=Math.Max(peak,Math.Abs((double)samples[i])/32768);used+=count;offset+=count;if(used==assembling.Length){frames.Writer.TryWrite((short[])assembling.Clone());used=0;}}
            Level?.Invoke(peak);
        }
    }
    private async Task AudioLoopAsync()
    {
        try{
            OpusCodecFactory.AttemptToUseNativeLibrary=false;
            using var encoder=OpusCodecFactory.CreateEncoder(48000,2,OpusApplication.OPUS_APPLICATION_AUDIO);
            encoder.Bitrate=128000;encoder.Complexity=5;encoder.UseInbandFEC=true;encoder.PacketLossPercent=5;encoder.UseDTX=false;
            var silence=new short[1920];var packet=new byte[4000];using var timer=new PeriodicTimer(TimeSpan.FromMilliseconds(20));
            while(await timer.WaitForNextTickAsync(cancel.Token)){
                short[] pcm=frames.Reader.TryRead(out var frame)?frame:silence;
                lock(gate){
                    if(!capturing)continue;
                    byte[]? encoded=null;
                    foreach(var a in attempts.Values){
                        if(a.Peer.connectionState!=RTCPeerConnectionState.connected)continue;
                        var pair=a.Peer.GetRtpChannel().NominatedEntry;
                        if(a.Mode=="direct" && (pair==null || pair.LocalCandidate.type==RTCIceCandidateType.relay || pair.RemoteCandidate.type==RTCIceCandidateType.relay))continue;
                        if(a.Mode=="relay" && pair?.LocalCandidate.type!=RTCIceCandidateType.relay)continue;
                        encoded ??= packet.AsSpan(0,encoder.Encode(pcm.AsSpan(),960,packet.AsSpan(),packet.Length)).ToArray();
                        try{a.Peer.SendAudio(960,encoded);a.SendFailed=false;}
                        catch(Exception){if(!a.SendFailed){a.SendFailed=true;Failed?.Invoke("音频发送中断，请检查网络。");}}
                    }
                }
            }
        }catch(OperationCanceledException){}catch(Exception ex){Failed?.Invoke("Opus 音频传输失败："+ex.Message);}
    }
    private async Task HandleMessageAsync(JsonElement message)
    {
        await negotiation.WaitAsync(cancel.Token);
        try{
            string type=message.GetProperty("type").GetString()??"";
            var payload=message.TryGetProperty("payload",out var value)?value:default;
            string? id=message.TryGetProperty("peerId",out var p)?p.GetString():null;
            switch(type){
                case "ready":
                    iceServers=[];
                    if(payload.GetProperty("iceServers").ValueKind==JsonValueKind.Array)
                    foreach(var server in payload.GetProperty("iceServers").EnumerateArray())foreach(var url in server.GetProperty("urls").EnumerateArray())iceServers.Add(new RTCIceServer{urls=url.GetString(),username=server.TryGetProperty("username",out var u)?u.GetString():null,credential=server.TryGetProperty("credential",out var c)?c.GetString():null});
                    Status?.Invoke("房间已创建，等待访客");break;
                case "guest_joined":
                    ClosePeer(); guestId=id;
                    modern=payload.ValueKind==JsonValueKind.Object && payload.TryGetProperty("policy",out var mode) && mode.GetString()==policy;
                    if(!modern && policy!="auto")throw new InvalidOperationException("请更新网页和服务端后重试。");
                    Status?.Invoke("访客已加入，正在建立音频连接");
                    if(!modern)await StartAsync(0,"all",id!);
                    break;
                case "guest_left":
                    if(id==guestId){ClosePeer();Status?.Invoke("访客已离开，等待下一位访客");}
                    break;
                case "attempt":case "release":case "answer":case "ice":
                    if(id==null || id!=guestId)break;
                    uint key=message.TryGetProperty("connectionId",out var k)?k.GetUInt32():0;
                    if(modern!=(key!=0))break;
                    try{
                        if(type=="attempt" && modern){
                            string requested=payload.GetString()??"";
                            if(attempts.Count>=2 || attempts.ContainsKey(key) ||
                               (policy=="auto" ? requested is not ("direct" or "all") : requested!=policy))break;
                            await StartAsync(key,requested,id);
                        }else if(attempts.TryGetValue(key,out var a)){
                            if(type=="release")Remove(key);
                            else if(type=="answer"){
                                var result=a.Peer.setRemoteDescription(new RTCSessionDescriptionInit{type=RTCSdpType.answer,sdp=payload.GetProperty("sdp").GetString()});
                                if(result!=SetDescriptionResultEnum.OK)throw new InvalidOperationException();
                                a.Answered=true;
                                foreach(var candidate in a.Pending)a.Peer.addIceCandidate(candidate);
                                a.Pending.Clear();
                            }else if(type=="ice"){
                                var ice=new RTCIceCandidateInit{
                                    candidate=payload.GetProperty("candidate").GetString(),
                                    sdpMid=payload.TryGetProperty("sdpMid",out var mid)?mid.GetString():"0",
                                    sdpMLineIndex=payload.TryGetProperty("sdpMLineIndex",out var index)&&index.ValueKind==JsonValueKind.Number?index.GetUInt16():(ushort)0};
                                if(a.Answered)a.Peer.addIceCandidate(ice);
                                else if(a.Pending.Count<256)a.Pending.Add(ice);
                            }
                        }
                    }catch(Exception){
                        Remove(key);
                        if(modern)room.Send("attempt_failed",new{},id,key);
                        Failed?.Invoke($"连接 #{key} 协商失败，请检查 ICE 配置和网络。");
                    }
                    break;
            }
        }catch(Exception ex){Failed?.Invoke("WebRTC 信令失败："+ex.Message);}finally{negotiation.Release();}
    }
    private async Task StartAsync(uint key,string mode,string id)
    {
        var servers=iceServers.Where(s=>mode switch {
            "direct"=>s.urls.StartsWith("stun:",StringComparison.OrdinalIgnoreCase),
            "relay"=>s.urls.StartsWith("turn",StringComparison.OrdinalIgnoreCase),_=>true}).ToList();
        var pc=new RTCPeerConnection(new RTCConfiguration{iceServers=servers,
            iceTransportPolicy=mode=="relay"?RTCIceTransportPolicy.relay:RTCIceTransportPolicy.all});
        var a=new Attempt(pc,mode);
        lock(gate)attempts.Add(key,a);
        Diagnostic?.Invoke($"ICE #{key} 开始协商 · {mode}");
        pc.addTrack(new MediaStreamTrack(new AudioFormat(111,"opus",48000,2,"minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1"),MediaStreamStatusEnum.SendOnly));
        pc.onicecandidate+=candidate=>{
            if(candidate==null || !room.Connected || a.Closed)return;
            if(candidate.type==RTCIceCandidateType.host)Interlocked.Increment(ref a.Host);
            if(candidate.type==RTCIceCandidateType.srflx)Interlocked.Increment(ref a.Reflexive);
            if(candidate.type==RTCIceCandidateType.relay)Interlocked.Increment(ref a.Relay);
            if(candidate.address?.Contains(':')==true)Interlocked.Increment(ref a.V6);
            try{using var json=JsonDocument.Parse(candidate.toJSON());room.Send("ice",json.RootElement.Clone(),id,key);}
            catch(Exception){Failed?.Invoke("发送 ICE 候选失败。");}
        };
        pc.onconnectionstatechange+=state=>{
            if(a.Closed)return;
            Diagnostic?.Invoke($"ICE #{key} {state} · {Environment.TickCount64-a.Started} ms · host {a.Host} / srflx {a.Reflexive} / relay {a.Relay} · IPv6 {a.V6}");
            UpdatePath();
            if(state==RTCPeerConnectionState.connected)Status?.Invoke("访客已连接 · Opus 48 kHz");
            else if(state is RTCPeerConnectionState.failed or RTCPeerConnectionState.disconnected){
                lock(gate)if(!attempts.Values.Any(x=>x.Peer.connectionState==RTCPeerConnectionState.connected))Status?.Invoke("音频连接中断，等待恢复");
            }
        };
        var offer=pc.createOffer(null);
        await pc.setLocalDescription(offer);
        room.Send("offer",new{type="offer",sdp=offer.sdp},id,key);
    }
    private void Remove(uint key)
    {
        Attempt? a;
        lock(gate){if(!attempts.Remove(key,out a))return;a.Closed=true;}
        Diagnostic?.Invoke($"ICE #{key} 已释放 · {Environment.TickCount64-a.Started} ms");
        a.Peer.Close("released");a.Peer.Dispose();UpdatePath();
        if(attempts.Count==0 && guestId!=null)Status?.Invoke("等待访客重新连接");
    }
    private void ClosePeer(){guestId=null;foreach(var key in attempts.Keys.ToArray())Remove(key);}
    public async ValueTask DisposeAsync(){room.Message-=HandleMessageAsync;cancel.Cancel();try{await Task.WhenAll(audioTask,pathTask);}catch{}await negotiation.WaitAsync();try{ClosePeer();}finally{negotiation.Release();}cancel.Dispose();negotiation.Dispose();}
}
