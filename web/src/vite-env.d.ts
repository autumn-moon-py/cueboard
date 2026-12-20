/// <reference types="vite/client" />

interface ImportMetaEnv {
  // 房间服务地址；留空时使用当前站点（开发环境由 Vite 代理）
  readonly VITE_ROOM_SERVER?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  // 主持人桌面端通过 preload 注入，用于启用系统声音回环采集与按说话人导出音频
  cueboardDesktop?: {
    systemAudio?: boolean;
    assetPolicy?: "lazy" | "eager";
    voiceStream?: {
      send?: (payload: {
        id: string;
        name: string;
        role: "gm" | "player";
        pcm: string;
      }) => void;
      end?: (id: string) => void;
    };
    seal?: {
      exec: (event: Record<string, unknown>) => Promise<{
        ok?: boolean;
        error?: string;
        result?: unknown;
      }>;
      status: () => Promise<{ online?: boolean; port?: number }>;
    };
    logs?: {
      write?: (level: string, message: string) => void;
      export?: () => Promise<{
        ok?: boolean;
        canceled?: boolean;
        path?: string;
        error?: string;
      }>;
    };
    windowAudio?: {
      list?: () => Promise<{
        ok?: boolean;
        error?: string;
        windows?: Array<{ pid: string; title: string }>;
      }>;
      start?: (pid: string) => Promise<{ ok?: boolean; error?: string }>;
      stop?: () => Promise<{ ok?: boolean }>;
      onData?: (callback: (chunk: ArrayBuffer) => void) => () => void;
      onEnd?: (callback: (info?: { message?: string }) => void) => () => void;
    };
    bgmReference?: {
      start?: () => Promise<{ ok?: boolean; pid?: string; error?: string }>;
      stop?: () => Promise<{ ok?: boolean }>;
      onData?: (callback: (chunk: ArrayBuffer) => void) => () => void;
      onEnd?: (callback: (info?: { message?: string }) => void) => () => void;
    };
    recording?: {
      getWindowSource?: () => Promise<{ ok?: boolean; sourceId?: string }>;
      begin?: (options?: {
        roomId?: string;
        ext?: string;
      }) => Promise<{ ok?: boolean; id?: string; path?: string; error?: string }>;
      chunk?: (id: string, data: ArrayBuffer) => void;
      finish?: (id: string) => Promise<{
        ok?: boolean;
        path?: string;
        bytes?: number;
        error?: string;
      }>;
      abort?: (id: string) => Promise<{ ok?: boolean }>;
      transcode?: (
        id: string,
        durationMs: number,
      ) => Promise<{
        ok?: boolean;
        path?: string;
        transcoded?: boolean;
        error?: string;
      }>;
      onTranscodeProgress?: (
        callback: (info: { id?: string; percent?: number }) => void,
      ) => () => void;
    };
  };
}
