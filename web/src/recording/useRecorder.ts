import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type Options = {
  roomId: string;
  getVoiceStream: () => MediaStream | null;
};

type ChunkSink = {
  targetPath: string;
  write: (blob: Blob) => void;
  close: (durationMs: number) => Promise<{ ok: boolean; message: string }>;
  abort: () => void;
};

type RecordingResources = {
  recorder: MediaRecorder;
  ownedStreams: MediaStream[];
  mixedTrack: MediaStreamTrack | null;
  sources: MediaStreamAudioSourceNode[];
  audioContext: AudioContext | null;
};

type SaveFileWritable = {
  write: (data: Blob) => Promise<void>;
  close: () => Promise<void>;
  abort?: () => Promise<void>;
};

type SaveFileHandle = {
  name: string;
  createWritable: () => Promise<SaveFileWritable>;
};

type SaveFilePicker = (options: {
  suggestedName?: string;
  types?: Array<{ description?: string; accept: Record<string, string[]> }>;
}) => Promise<SaveFileHandle>;

const MIME_CANDIDATES = [
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm;codecs=h264,opus",
  "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
  "video/mp4",
  "video/webm",
];

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error ?? "未知错误");
}

function pickMimeType(): string {
  if (typeof MediaRecorder === "undefined") return "";
  for (const candidate of MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return "";
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function getSaveFilePicker(): SaveFilePicker | null {
  const picker = (
    window as unknown as { showSaveFilePicker?: SaveFilePicker }
  ).showSaveFilePicker;
  return typeof picker === "function" ? picker.bind(window) : null;
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

function formatStamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export type RecorderController = {
  supported: boolean;
  recording: boolean;
  /** 停止录制后的收尾：等待分块写入完成并转码保存 */
  processing: boolean;
  /** 转码进度百分比；未转码时为 null */
  transcodeProgress: number | null;
  elapsedMs: number;
  error: string;
  /** 最近一次录制的保存结果文案（成功或失败路径） */
  result: string;
  /** 桌面端实时写入中的文件路径，或网页端选择的文件名 */
  targetPath: string;
  start: () => Promise<void>;
  stop: () => void;
};

function createMemorySink(
  filename: string,
  mimeType: string,
): ChunkSink {
  const chunks: Blob[] = [];
  return {
    targetPath: "",
    write(blob) {
      chunks.push(blob);
    },
    async close() {
      if (!chunks.length) {
        return { ok: false, message: "未录到有效内容" };
      }
      try {
        downloadBlob(new Blob(chunks, { type: mimeType }), filename);
      } catch {
        return { ok: false, message: "保存录制文件失败" };
      }
      chunks.length = 0;
      return { ok: true, message: `已下载 ${filename}` };
    },
    abort() {
      chunks.length = 0;
    },
  };
}

function createWebSink(
  handle: SaveFileHandle,
  writable: SaveFileWritable,
): ChunkSink {
  let chain: Promise<void> = Promise.resolve();
  let writeError = "";
  return {
    targetPath: handle.name,
    write(blob) {
      chain = chain
        .then(async () => {
          if (writeError) return;
          await writable.write(blob);
        })
        .catch((error) => {
          writeError = errorMessage(error);
        });
    },
    async close() {
      await chain;
      try {
        if (writeError) {
          const aborted = writable.abort?.();
          if (aborted) await aborted.catch(() => {});
        } else {
          await writable.close();
        }
      } catch (error) {
        writeError = writeError || errorMessage(error);
      }
      if (writeError) {
        return { ok: false, message: `写入录制文件失败：${writeError}` };
      }
      return { ok: true, message: `已保存：${handle.name}` };
    },
    abort() {
      const aborted = writable.abort?.();
      if (aborted) void aborted.catch(() => {});
    },
  };
}

function createDesktopSink(
  desktop: NonNullable<
    NonNullable<Window["cueboardDesktop"]>["recording"]
  >,
  begin: { id: string; path?: string },
  mimeType: string,
  hooks: {
    onProgress: (percent: number | null) => void;
  },
): ChunkSink {
  let chain: Promise<void> = Promise.resolve();
  let writeError = "";
  return {
    targetPath: begin.path || "",
    write(blob) {
      chain = chain
        .then(async () => {
          if (writeError) return;
          const buffer = await blob.arrayBuffer();
          desktop.chunk?.(begin.id, buffer);
        })
        .catch((error) => {
          writeError = errorMessage(error);
        });
    },
    async close(durationMs) {
      await chain;
      let finished;
      try {
        finished = await desktop.finish?.(begin.id);
      } catch (error) {
        return {
          ok: false,
          message: `写入录制文件失败：${errorMessage(error)}`,
        };
      }
      if (!finished?.ok || !finished.path) {
        return {
          ok: false,
          message: `写入录制文件失败：${
            finished?.error || writeError || "未知错误"
          }${finished?.path ? `（${finished.path}）` : ""}`,
        };
      }
      if (mimeType.includes("mp4")) {
        return { ok: true, message: `已保存 MP4：${finished.path}` };
      }
      hooks.onProgress(null);
      const off = desktop.onTranscodeProgress?.((info) => {
        if (info?.id === begin.id && typeof info.percent === "number") {
          hooks.onProgress(info.percent);
        }
      });
      try {
        const transcoded = await desktop.transcode?.(begin.id, durationMs);
        if (transcoded?.ok && transcoded.path) {
          return { ok: true, message: `已保存 MP4：${transcoded.path}` };
        }
        return {
          ok: false,
          message: `已保存 WebM（MP4 转码失败：${
            transcoded?.error || "未知错误"
          }）：${finished.path}`,
        };
      } catch (error) {
        return {
          ok: false,
          message: `已保存 WebM（MP4 转码失败：${errorMessage(
            error,
          )}）：${finished.path}`,
        };
      } finally {
        off?.();
      }
    },
    abort() {
      void desktop.abort?.(begin.id)?.catch(() => {});
    },
  };
}

export function useRecorder({ roomId, getVoiceStream }: Options): RecorderController {
  const [recording, setRecording] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [transcodeProgress, setTranscodeProgress] = useState<number | null>(
    null,
  );
  const [elapsedMs, setElapsedMs] = useState(0);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");
  const [targetPath, setTargetPath] = useState("");
  const resourcesRef = useRef<RecordingResources | null>(null);
  const timerRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const supported = useMemo(
    () =>
      typeof navigator !== "undefined" &&
      !!navigator.mediaDevices &&
      !!pickMimeType(),
    [],
  );

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const releaseResources = useCallback(
    (resources: RecordingResources | null) => {
      if (!resources) return;
      for (const source of resources.sources) {
        try {
          source.disconnect();
        } catch {
          // 已断开
        }
      }
      if (resources.mixedTrack) {
        try {
          resources.mixedTrack.stop();
        } catch {
          // 已停止
        }
      }
      const stopped = new Set<MediaStreamTrack>();
      for (const stream of resources.ownedStreams) {
        for (const track of stream.getTracks()) {
          if (stopped.has(track)) continue;
          stopped.add(track);
          try {
            track.stop();
          } catch {
            // 已停止
          }
        }
      }
      if (resources.audioContext && resources.audioContext.state !== "closed") {
        void resources.audioContext.close().catch(() => {});
      }
    },
    [],
  );

  const acquireCapture = useCallback(async () => {
    let videoStream: MediaStream | null = null;
    let loopbackStream: MediaStream | null = null;
    const desktopRecording = window.cueboardDesktop?.recording;
    if (desktopRecording?.getWindowSource) {
      try {
        const info = await desktopRecording.getWindowSource();
        if (info?.ok && info.sourceId) {
          videoStream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: {
              mandatory: {
                chromeMediaSource: "desktop",
                chromeMediaSourceId: info.sourceId,
                maxFrameRate: 30,
                minWidth: 1280,
                maxWidth: 1920,
              },
            },
          } as unknown as MediaStreamConstraints);
        }
      } catch {
        videoStream = null;
      }
      if (videoStream) {
        try {
          const audioOnly = await navigator.mediaDevices.getDisplayMedia({
            video: false,
            audio: true,
          });
          for (const track of audioOnly.getVideoTracks()) track.stop();
          if (audioOnly.getAudioTracks().length) {
            loopbackStream = audioOnly;
          } else {
            audioOnly.getTracks().forEach((track) => track.stop());
          }
        } catch {
          loopbackStream = null;
        }
      }
    }
    if (!videoStream) {
      // 网页端或桌面窗口捕获失败：一次选择画面与系统音频
      const display = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30 } as MediaTrackConstraints,
        audio: true,
      });
      videoStream = display;
      loopbackStream = display;
    }
    return { videoStream, loopbackStream };
  }, []);

  const start = useCallback(async () => {
    if (recording || processing || resourcesRef.current) return;
    if (!supported) {
      setError("当前环境不支持视频录制");
      return;
    }
    const chosenMime = pickMimeType();
    if (!chosenMime) {
      setError("当前浏览器不支持录制编码");
      return;
    }
    setError("");
    setResult("");
    setTranscodeProgress(null);
    setTargetPath("");
    const ext = chosenMime.includes("mp4") ? "mp4" : "webm";
    const filename = `cueboard-${roomId || "room"}-${formatStamp(new Date())}.${ext}`;
    const desktop = window.cueboardDesktop?.recording;
    const desktopWrite =
      typeof desktop?.begin === "function" &&
      typeof desktop?.chunk === "function" &&
      typeof desktop?.finish === "function";
    // 网页端在用户手势内先选择落盘文件，后续分块直接追加写入
    let webHandle: SaveFileHandle | null = null;
    let webWritable: SaveFileWritable | null = null;
    if (!desktopWrite) {
      const picker = getSaveFilePicker();
      if (picker) {
        try {
          webHandle = await picker({
            suggestedName: filename,
            types: [
              {
                description: "视频文件",
                accept: { "video/webm": [".webm"], "video/mp4": [".mp4"] },
              },
            ],
          });
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") return;
          webHandle = null;
        }
      }
      if (webHandle) {
        try {
          webWritable = await webHandle.createWritable();
        } catch {
          webWritable = null;
          webHandle = null;
        }
      }
    }

    let videoStream: MediaStream | null = null;
    let loopbackStream: MediaStream | null = null;
    let audioContext: AudioContext | null = null;
    let activeSink: ChunkSink | null = null;
    try {
      const capture = await acquireCapture();
      videoStream = capture.videoStream;
      loopbackStream = capture.loopbackStream;
      const videoTracks = videoStream.getVideoTracks();
      if (!videoTracks.length) throw new Error("未获取到录制画面");

      // 音频链路混音：语音发送链路（麦克风+系统/窗口分享）+ 系统回环（BGM/远端语音/页面音效）
      let ctx: AudioContext;
      try {
        ctx = new AudioContext({ sampleRate: 48000 });
      } catch {
        ctx = new AudioContext();
      }
      audioContext = ctx;
      void ctx.resume().catch(() => {});
      const mixDest = ctx.createMediaStreamDestination();
      const sources: MediaStreamAudioSourceNode[] = [];
      const inputs: MediaStream[] = [];
      const voiceStream = getVoiceStream();
      if (voiceStream) inputs.push(voiceStream);
      if (loopbackStream && loopbackStream !== voiceStream) {
        inputs.push(loopbackStream);
      }
      for (const stream of inputs) {
        const liveTracks = stream
          .getAudioTracks()
          .filter((track) => track.readyState === "live");
        if (!liveTracks.length) continue;
        try {
          const source = ctx.createMediaStreamSource(
            new MediaStream(liveTracks),
          );
          source.connect(mixDest);
          sources.push(source);
        } catch {
          // 忽略不可用音源
        }
      }
      const mixedTrack = mixDest.stream.getAudioTracks()[0] ?? null;
      const tracks: MediaStreamTrack[] = [
        ...videoTracks,
        ...(mixedTrack ? [mixedTrack] : []),
      ];

      if (desktopWrite && desktop) {
        const begin = await desktop.begin?.({ roomId, ext });
        if (!begin?.ok || !begin.id) {
          throw new Error(begin?.error || "无法创建录制文件");
        }
        activeSink = createDesktopSink(
          desktop,
          { id: begin.id, path: begin.path },
          chosenMime,
          { onProgress: setTranscodeProgress },
        );
      } else if (webHandle && webWritable) {
        activeSink = createWebSink(webHandle, webWritable);
      } else {
        activeSink = createMemorySink(filename, chosenMime);
      }
      setTargetPath(activeSink.targetPath);

      const recorder = new MediaRecorder(new MediaStream(tracks), {
        mimeType: chosenMime,
        videoBitsPerSecond: 2_500_000,
        audioBitsPerSecond: 128_000,
      });
      const ownedStreams = [videoStream];
      if (loopbackStream && loopbackStream !== videoStream) {
        ownedStreams.push(loopbackStream);
      }
      const resources: RecordingResources = {
        recorder,
        ownedStreams,
        mixedTrack,
        sources,
        audioContext: ctx,
      };
      resourcesRef.current = resources;
      const sink = activeSink;
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          sink.write(event.data);
        }
      };
      recorder.onerror = () => {
        setError("录制过程出错");
      };
      recorder.onstop = () => {
        const durationMs = Math.max(0, performance.now() - startedAtRef.current);
        clearTimer();
        setElapsedMs(durationMs);
        setRecording(false);
        if (resourcesRef.current === resources) {
          resourcesRef.current = null;
        }
        // 先释放采集设备与音频节点，再做落盘收尾与 MP4 转码
        releaseResources(resources);
        setProcessing(true);
        setTranscodeProgress(null);
        void sink
          .close(durationMs)
          .then((outcome) => {
            setResult(outcome.message);
            setError(outcome.ok ? "" : outcome.message);
          })
          .catch((closeError) => {
            const message = `保存录制文件失败：${errorMessage(closeError)}`;
            setResult(message);
            setError(message);
          })
          .finally(() => {
            setProcessing(false);
            setTranscodeProgress(null);
            setTargetPath("");
          });
      };
      startedAtRef.current = performance.now();
      recorder.start(1000);
      setElapsedMs(0);
      setRecording(true);
      clearTimer();
      timerRef.current = window.setInterval(() => {
        setElapsedMs(Math.max(0, performance.now() - startedAtRef.current));
      }, 250);
    } catch (e) {
      activeSink?.abort();
      if (!activeSink && webWritable) {
        const aborted = webWritable.abort?.();
        if (aborted) void aborted.catch(() => {});
      }
      if (videoStream) {
        for (const track of videoStream.getTracks()) track.stop();
      }
      if (loopbackStream && loopbackStream !== videoStream) {
        for (const track of loopbackStream.getTracks()) track.stop();
      }
      if (audioContext && audioContext.state !== "closed") {
        void audioContext.close().catch(() => {});
      }
      resourcesRef.current = null;
      setTargetPath("");
      setRecording(false);
      setError(e instanceof Error ? e.message : "开始录制失败");
    }
  }, [
    acquireCapture,
    clearTimer,
    getVoiceStream,
    processing,
    recording,
    releaseResources,
    roomId,
    supported,
  ]);

  const stop = useCallback(() => {
    const resources = resourcesRef.current;
    if (!resources) return;
    try {
      if (resources.recorder.state !== "inactive") {
        resources.recorder.stop();
      } else {
        clearTimer();
        releaseResources(resources);
        resourcesRef.current = null;
        setRecording(false);
      }
    } catch {
      clearTimer();
      releaseResources(resources);
      resourcesRef.current = null;
      setRecording(false);
    }
  }, [clearTimer, releaseResources]);

  useEffect(() => {
    return () => {
      clearTimer();
      const resources = resourcesRef.current;
      resourcesRef.current = null;
      if (!resources) return;
      if (resources.recorder.state !== "inactive") {
        try {
          // onstop 会完成分块写入与释放，避免直接中断导致文件未收尾
          resources.recorder.stop();
          return;
        } catch {
          // 忽略
        }
      }
      releaseResources(resources);
    };
  }, [clearTimer, releaseResources]);

  return {
    supported,
    recording,
    processing,
    transcodeProgress,
    elapsedMs,
    error,
    result,
    targetPath,
    start,
    stop,
  };
}
