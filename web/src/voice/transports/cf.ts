import type { ServerMessage, VoicePath, VoiceSignalData } from "../../room/types";
import type { VoiceTransport, VoiceTransportContext } from "./types";

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  {
    urls: ["stun:stun.cloudflare.com:3478", "stun:stun.cloudflare.com:443"],
  },
];
const ICE_TIMEOUT_MS = 5000;
const PATH_INTERVAL_MS = 3000;

type PeerRecord = {
  pid: string;
  pc: RTCPeerConnection;
  pending: RTCIceCandidateInit[];
  remoteSet: boolean;
  path: VoicePath;
  closed: boolean;
};

// 诊断用：链接带 relay=1 时强制只走 TURN，便于验证中转链路
function isForceRelay(): boolean {
  try {
    return new URLSearchParams(window.location.search).get("relay") === "1";
  } catch {
    return false;
  }
}

// 语音专用 Opus 参数：64kbps 单声道 + 带内 FEC + 关闭 DTX，避免默认码率过低导致语音发闷
function tuneOpusSdp(sdp: string): string {
  const lines = sdp.split(/\r\n/);
  let opusPt = "";
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+) opus\/48000/i.exec(line);
    if (match) {
      opusPt = match[1];
      break;
    }
  }
  if (!opusPt) return sdp;
  const fmtpPrefix = `a=fmtp:${opusPt} `;
  const tunedParts = [
    "maxaveragebitrate=64000",
    "useinbandfec=1",
    "usedtx=0",
    "stereo=0",
    "minptime=10",
    "ptime=20",
  ];
  const replaced = /^(maxaveragebitrate|useinbandfec|usedtx|stereo|minptime|ptime)=/i;
  let found = false;
  const out = lines.map((line) => {
    if (!line.startsWith(fmtpPrefix)) return line;
    found = true;
    const existing = line
      .slice(fmtpPrefix.length)
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part && !replaced.test(part));
    return `${fmtpPrefix}${[...existing, ...tunedParts].join(";")}`;
  });
  if (!found) {
    const index = out.findIndex((line) =>
      line.startsWith(`a=rtpmap:${opusPt} `),
    );
    if (index >= 0) {
      out.splice(index + 1, 0, `${fmtpPrefix}${tunedParts.join(";")}`);
    }
  }
  return out.join("\r\n");
}

function isPeerConnected(pc: RTCPeerConnection): boolean {
  if (pc.connectionState === "connected") return true;
  return (
    pc.iceConnectionState === "connected" ||
    pc.iceConnectionState === "completed"
  );
}

// 从选中候选对判断这条连接是打洞还是 TURN 中转
async function detectPath(pc: RTCPeerConnection): Promise<VoicePath> {
  try {
    const stats = await pc.getStats();
    const pairs: Array<Record<string, unknown>> = [];
    const candidates = new Map<string, Record<string, unknown>>();
    let selectedPairId = "";
    stats.forEach((report) => {
      const item = report as unknown as Record<string, unknown>;
      if (item.type === "transport" && typeof item.selectedCandidatePairId === "string") {
        selectedPairId = item.selectedCandidatePairId;
      } else if (item.type === "candidate-pair") {
        pairs.push(item);
      } else if (
        item.type === "local-candidate" ||
        item.type === "remote-candidate"
      ) {
        candidates.set(String(item.id), item);
      }
    });
    const pair =
      (selectedPairId
        ? pairs.find((item) => item.id === selectedPairId)
        : undefined) ??
      pairs.find((item) => item.nominated === true && item.state === "succeeded") ??
      pairs.find((item) => item.state === "succeeded") ??
      pairs.find((item) => item.selected === true);
    if (!pair) return null;
    const local = candidates.get(String(pair.localCandidateId));
    const remote = candidates.get(String(pair.remoteCandidateId));
    if (
      local?.candidateType === "relay" ||
      remote?.candidateType === "relay"
    ) {
      return "relay";
    }
    return "p2p";
  } catch {
    return null;
  }
}

export function createCfTransport(): VoiceTransport {
  let ctx: VoiceTransportContext | null = null;
  let joined = false;
  let iceServers: RTCIceServer[] = DEFAULT_ICE_SERVERS;
  const iceWaiters: Array<(servers: RTCIceServer[]) => void> = [];
  const peers = new Map<string, PeerRecord>();
  let pathTimer: number | null = null;

  function requestIceServers(): Promise<RTCIceServer[]> {
    return new Promise((resolve) => {
      const activeCtx = ctx;
      if (!activeCtx) {
        resolve(DEFAULT_ICE_SERVERS);
        return;
      }
      const waiter = (servers: RTCIceServer[]) => {
        window.clearTimeout(timer);
        resolve(servers.length ? servers : DEFAULT_ICE_SERVERS);
      };
      const timer = window.setTimeout(() => {
        const index = iceWaiters.indexOf(waiter);
        if (index >= 0) iceWaiters.splice(index, 1);
        resolve(DEFAULT_ICE_SERVERS);
      }, ICE_TIMEOUT_MS);
      iceWaiters.push(waiter);
      activeCtx.send({ t: "voice:ice" });
    });
  }

  async function refreshPaths() {
    if (!joined || !ctx) return;
    const activeCtx = ctx;
    const entries = [...peers.values()];
    let active = 0;
    let relay = false;
    for (const peer of entries) {
      if (peer.closed || !isPeerConnected(peer.pc)) continue;
      active += 1;
      const path = await detectPath(peer.pc);
      if (peer.closed) continue;
      peer.path = path;
      if (path === "relay") relay = true;
    }
    if (!joined || ctx !== activeCtx) return;
    activeCtx.onPathChange(active === 0 ? null : relay ? "relay" : "p2p");
  }

  function closePeer(pid: string) {
    const peer = peers.get(pid);
    if (!peer) return;
    peers.delete(pid);
    peer.closed = true;
    try {
      peer.pc.onicecandidate = null;
      peer.pc.ontrack = null;
      peer.pc.onconnectionstatechange = null;
      peer.pc.oniceconnectionstatechange = null;
      peer.pc.close();
    } catch {
      // 已关闭
    }
    ctx?.onRemoteStream(pid, null);
    ctx?.onPeerCountChange(peers.size);
    void refreshPaths();
  }

  async function negotiate(peer: PeerRecord, pid: string) {
    const activeCtx = ctx;
    if (!activeCtx) return;
    try {
      const offer = await peer.pc.createOffer();
      if (peer.closed) return;
      await peer.pc.setLocalDescription({
        type: offer.type,
        sdp: tuneOpusSdp(offer.sdp ?? ""),
      });
      if (peer.closed) return;
      activeCtx.send({
        t: "voice:signal",
        to: pid,
        data: { type: "offer", sdp: peer.pc.localDescription ?? undefined },
      });
    } catch (error) {
      console.warn(
        `[voice] 向 ${pid} 发起协商失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  function ensurePeer(pid: string): PeerRecord | null {
    const activeCtx = ctx;
    if (!activeCtx) return null;
    const existing = peers.get(pid);
    if (existing && !existing.closed) return existing;
    if (existing?.closed) peers.delete(pid);
    const track = activeCtx.getLocalTrack();
    if (!track) return null;
    const pc = new RTCPeerConnection({
      iceServers,
      ...(isForceRelay() ? { iceTransportPolicy: "relay" as const } : {}),
    });
    const record: PeerRecord = {
      pid,
      pc,
      pending: [],
      remoteSet: false,
      path: null,
      closed: false,
    };
    peers.set(pid, record);
    activeCtx.onPeerCountChange(peers.size);
    pc.addTrack(track, new MediaStream([track]));
    pc.onicecandidate = (event) => {
      if (!event.candidate) return;
      activeCtx.send({
        t: "voice:signal",
        to: pid,
        data: { type: "candidate", candidate: event.candidate.toJSON() },
      });
    };
    pc.ontrack = (event) => {
      if (record.closed) return;
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      activeCtx.onRemoteStream(pid, stream);
    };
    pc.onconnectionstatechange = () => {
      if (record.closed) return;
      if (pc.connectionState === "connected") {
        console.info(`[voice] 已连接对端 ${pid}`);
        void refreshPaths();
      } else if (pc.connectionState === "failed") {
        console.warn(`[voice] 连接对端 ${pid} 失败，准备重试`);
        activeCtx.onPeerFailed();
        closePeer(pid);
        window.setTimeout(() => {
          if (joined && ctx) syncPeers(ctx.getPlayers());
        }, 1500);
      }
    };
    pc.oniceconnectionstatechange = () => {
      if (!record.closed) void refreshPaths();
    };
    // 由 pid 字典序较小的一端发起 offer，避免双方同时协商
    if (activeCtx.selfId && activeCtx.selfId < pid) {
      void negotiate(record, pid);
    }
    return record;
  }

  function syncPeers(list: Parameters<VoiceTransport["syncPeers"]>[0]) {
    const activeCtx = ctx;
    if (!joined || !activeCtx) return;
    const active = new Set<string>();
    for (const player of list) {
      if (player.id && player.id !== activeCtx.selfId && player.voice) {
        active.add(player.id);
      }
    }
    for (const pid of [...peers.keys()]) {
      if (!active.has(pid)) closePeer(pid);
    }
    for (const pid of active) ensurePeer(pid);
    void refreshPaths();
  }

  async function flushCandidates(peer: PeerRecord) {
    const list = peer.pending.splice(0);
    for (const candidate of list) {
      try {
        await peer.pc.addIceCandidate(candidate);
      } catch {
        // 忽略过期候选
      }
    }
  }

  async function handleSignal(from: string, data: VoiceSignalData) {
    const activeCtx = ctx;
    if (!joined || !activeCtx || !from || from === activeCtx.selfId) return;
    const peer = ensurePeer(from);
    if (!peer || peer.closed || !data) return;
    try {
      if (data.type === "offer") {
        if (!data.sdp) return;
        await peer.pc.setRemoteDescription(data.sdp);
        peer.remoteSet = true;
        await flushCandidates(peer);
        if (peer.closed) return;
        const answer = await peer.pc.createAnswer();
        if (peer.closed) return;
        await peer.pc.setLocalDescription(answer);
        activeCtx.send({
          t: "voice:signal",
          to: from,
          data: { type: "answer", sdp: peer.pc.localDescription ?? undefined },
        });
      } else if (data.type === "answer") {
        if (!data.sdp || peer.pc.signalingState !== "have-local-offer") return;
        await peer.pc.setRemoteDescription(data.sdp);
        peer.remoteSet = true;
        await flushCandidates(peer);
      } else if (data.type === "candidate" && data.candidate) {
        if (peer.remoteSet) {
          await peer.pc.addIceCandidate(data.candidate).catch(() => {});
        } else {
          peer.pending.push(data.candidate);
        }
      }
    } catch (error) {
      console.warn(
        `[voice] 处理来自 ${from} 的信令失败: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    id: "cf",
    nativeMic: false,
    async join(context) {
      ctx = context;
      iceServers = await requestIceServers();
      if (!ctx) return;
      joined = true;
      pathTimer = window.setInterval(() => {
        void refreshPaths();
      }, PATH_INTERVAL_MS);
    },
    leave() {
      joined = false;
      if (pathTimer !== null) {
        window.clearInterval(pathTimer);
        pathTimer = null;
      }
      iceWaiters.length = 0;
      for (const pid of [...peers.keys()]) closePeer(pid);
      peers.clear();
      ctx?.onPeerCountChange(0);
      ctx?.onPathChange(null);
      ctx = null;
    },
    syncPeers,
    handleServerMessage(message: ServerMessage) {
      if (!ctx) return;
      if (message.t === "voice:ice") {
        const waiters = iceWaiters.splice(0);
        const servers = Array.isArray(message.iceServers)
          ? message.iceServers
          : [];
        for (const resolve of waiters) resolve(servers);
        return;
      }
      if (message.t === "voice:signal") {
        void handleSignal(message.from, message.data);
      }
    },
  };
}
