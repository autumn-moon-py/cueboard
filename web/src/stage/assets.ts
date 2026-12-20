// 剧情素材上传与浏览器端图片压缩
export type PreparedStageImage = {
  bytes: Uint8Array;
  mimeType: string;
  naturalWidth?: number;
  naturalHeight?: number;
};

export function guessStageAssetMime(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".ogg")) return "audio/ogg";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".flac")) return "audio/flac";
  return "application/octet-stream";
}

function bufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bufferOf(bytes));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function uploadRoomAsset(
  server: string,
  roomId: string,
  token: string,
  bytes: Uint8Array,
  mimeType: string,
): Promise<string> {
  const buffer = bufferOf(bytes);
  const hash = await sha256Hex(bytes);
  const response = await fetch(`${server}/asset/${roomId}/${hash}`, {
    method: "PUT",
    headers: {
      "x-gm-token": token,
      "content-type": mimeType,
    },
    body: buffer,
  });
  if (!response.ok) {
    throw new Error("素材上传失败");
  }
  return hash;
}

// 参照 gm_hub：按画面显示尺寸留 1.25 倍余量转 WebP，体积明显小于原始 PNG 时使用压缩结果
export async function prepareStageImage(
  file: Blob,
  name: string,
  displayWidth?: number,
  displayHeight?: number,
  displayScale = 1,
): Promise<PreparedStageImage> {
  const mimeType = file.type || guessStageAssetMime(name);
  const lower = name.toLowerCase();
  const convertable =
    mimeType === "image/png" ||
    mimeType === "image/jpeg" ||
    mimeType === "image/webp" ||
    /\.(png|jpe?g|webp)$/i.test(lower);
  const originalBytes = new Uint8Array(await file.arrayBuffer());
  if (!convertable || typeof createImageBitmap !== "function") {
    return { bytes: originalBytes, mimeType };
  }

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { bytes: originalBytes, mimeType };
  }
  try {
    const naturalWidth = bitmap.width;
    const naturalHeight = bitmap.height;
    if (naturalWidth <= 0 || naturalHeight <= 0) {
      return { bytes: originalBytes, mimeType };
    }
    const baseWidth = displayWidth && displayWidth > 0 ? displayWidth : naturalWidth;
    const baseHeight =
      displayHeight && displayHeight > 0 ? displayHeight : naturalHeight;
    const targetWidth = Math.min(
      3840,
      Math.max(64, Math.round(baseWidth * displayScale * 1.25)),
    );
    const targetHeight = Math.min(
      3840,
      Math.max(64, Math.round(baseHeight * displayScale * 1.25)),
    );
    const ratio = Math.min(
      targetWidth / naturalWidth,
      targetHeight / naturalHeight,
    );
    const scale = ratio < 0.95 ? ratio : 1;
    const width = Math.max(1, Math.round(naturalWidth * scale));
    const height = Math.max(1, Math.round(naturalHeight * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return {
        bytes: originalBytes,
        mimeType,
        naturalWidth,
        naturalHeight,
      };
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    const webp = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, "image/webp", 0.82);
    });
    if (webp && webp.size > 0 && webp.size < originalBytes.length) {
      return {
        bytes: new Uint8Array(await webp.arrayBuffer()),
        mimeType: "image/webp",
        naturalWidth,
        naturalHeight,
      };
    }
    return { bytes: originalBytes, mimeType, naturalWidth, naturalHeight };
  } finally {
    bitmap.close();
  }
}
