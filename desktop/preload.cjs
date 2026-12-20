const { contextBridge, ipcRenderer } = require("electron");

// 告知网页当前运行在支持系统声音回环采集与转写分流的主持人桌面端
contextBridge.exposeInMainWorld("cueboardDesktop", {
  systemAudio: true,
  assetPolicy: ipcRenderer.sendSync("cueboard:asset-policy"),
  voiceStream: {
    send(payload) {
      ipcRenderer.send("cueboard:voice-audio", payload);
    },
    end(id) {
      ipcRenderer.send("cueboard:voice-end", { id });
    },
  },
  // 本机海豹插件桥：网页把海豹事件交给主进程排队，等待插件回传结果
  seal: {
    exec(event) {
      return ipcRenderer.invoke("cueboard:seal-exec", event);
    },
    status() {
      return ipcRenderer.invoke("cueboard:seal-status");
    },
  },
  logs: {
    write(level, message) {
      ipcRenderer.send("cueboard:log", { level, message });
    },
    export() {
      return ipcRenderer.invoke("cueboard:logs-export");
    },
  },
  // 按窗口进程采集音频，避免把主持人端 BGM 一起混入系统声音回传
  windowAudio: {
    list() {
      return ipcRenderer.invoke("cueboard:window-audio-list");
    },
    start(pid) {
      return ipcRenderer.invoke("cueboard:window-audio-start", { pid });
    },
    stop() {
      return ipcRenderer.invoke("cueboard:window-audio-stop");
    },
    onData(callback) {
      const listener = (_event, chunk) => {
        if (!chunk) return;
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        // 复制成独立 ArrayBuffer，便于页面侧转移到 AudioWorklet
        const buffer = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        );
        callback(buffer);
      };
      ipcRenderer.on("cueboard:window-audio-data", listener);
      return () => {
        ipcRenderer.removeListener("cueboard:window-audio-data", listener);
      };
    },
    onEnd(callback) {
      const listener = (_event, info) => callback(info || {});
      ipcRenderer.on("cueboard:window-audio-end", listener);
      return () => {
        ipcRenderer.removeListener("cueboard:window-audio-end", listener);
      };
    },
  },
  // 主持人端自研 AEC 参考音频：回环采集 gm_hub 进程实际播放的 BGM
  bgmReference: {
    start() {
      return ipcRenderer.invoke("cueboard:bgm-ref-start");
    },
    stop() {
      return ipcRenderer.invoke("cueboard:bgm-ref-stop");
    },
    onData(callback) {
      const listener = (_event, chunk) => {
        if (!chunk) return;
        const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        const buffer = bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        );
        callback(buffer);
      };
      ipcRenderer.on("cueboard:bgm-ref-data", listener);
      return () => {
        ipcRenderer.removeListener("cueboard:bgm-ref-data", listener);
      };
    },
    onEnd(callback) {
      const listener = (_event, info) => callback(info || {});
      ipcRenderer.on("cueboard:bgm-ref-end", listener);
      return () => {
        ipcRenderer.removeListener("cueboard:bgm-ref-end", listener);
      };
    },
  },
  recording: {
    getWindowSource() {
      return ipcRenderer.invoke("cueboard:recording-window-source");
    },
    begin(options) {
      return ipcRenderer.invoke("cueboard:recording-begin", options || {});
    },
    chunk(id, data) {
      ipcRenderer.send("cueboard:recording-chunk", { id, data });
    },
    finish(id) {
      return ipcRenderer.invoke("cueboard:recording-finish", { id });
    },
    abort(id) {
      return ipcRenderer.invoke("cueboard:recording-abort", { id });
    },
    transcode(id, durationMs) {
      return ipcRenderer.invoke("cueboard:recording-transcode", {
        id,
        durationMs,
      });
    },
    onTranscodeProgress(callback) {
      const listener = (_event, info) => callback(info || {});
      ipcRenderer.on("cueboard:recording-transcode-progress", listener);
      return () => {
        ipcRenderer.removeListener(
          "cueboard:recording-transcode-progress",
          listener,
        );
      };
    },
  },
});
