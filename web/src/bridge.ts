// 应用版适配层：Android 原生桥（window.Android）。
// 空间版走服务端 actions；应用版界面原样搬运，数据层换成本地解析器 + 这里的桥。
type AndroidBridge = {
  httpAsync(method: string, url: string, headersJson: string, cbId: string): void;
  download(url: string, headersJson: string, fileName: string, mime: string, kind: string): string;
  extractAudio(url: string, headersJson: string, fileName: string): string;
  isWifi(): boolean;
  copyText(text: string): void;
  toast(text: string): void;
  getClipboard(): string;
  saveFileBase64(base64: string, fileName: string, mime: string, kind: string): string;
  pickFile(mime: string): void;
  openUrl(url: string): void;
  appInfo(): string;
  getDisclaimerText(): string;
  consumeShareText(): string;
  exitApp(): void;
};

export const Android: AndroidBridge | null =
  typeof window !== "undefined" && (window as unknown as { Android?: AndroidBridge }).Android
    ? (window as unknown as { Android: AndroidBridge }).Android
    : null;
export const hasAndroid = !!Android;

/* 解析器给直链带的请求头（Referer 等防盗链）：按 URL 登记，下载时取回 */
const headerRegistry = new Map<string, Record<string, string>>();
export function registerHeaders(url: string, headers?: Record<string, string> | null) {
  if (url && headers && Object.keys(headers).length) headerRegistry.set(url, headers);
}
export function headersFor(url: string): Record<string, string> {
  return headerRegistry.get(url) ?? {};
}

/* ctx.http：走 Android.httpAsync 异步桥（后台线程联网），不堵界面线程，
   「中断解析」随时可点。浏览器预览时用 fetch 兜底。 */
const httpCallbacks = new Map<string, (v: unknown) => void>();
let httpSeq = 0;
(window as unknown as { __onHttpResult?: (id: string, raw: string) => void }).__onHttpResult = (
  cbId,
  raw,
) => {
  const resolve = httpCallbacks.get(cbId);
  if (!resolve) return;
  httpCallbacks.delete(cbId);
  try {
    resolve(JSON.parse(raw));
  } catch (e) {
    resolve({ status: 0, finalUrl: "", contentType: "", body: "", error: String(e) });
  }
};

export type HttpResult = {
  status: number;
  finalUrl: string;
  contentType: string;
  contentLength?: number;
  body: string;
  error?: string;
};

export function httpViaBridge(
  method: "get" | "head",
  url: string,
  headers?: Record<string, string>,
): Promise<HttpResult> {
  return new Promise((resolve) => {
    if (Android) {
      const cbId = `h${++httpSeq}_${Date.now()}`;
      httpCallbacks.set(cbId, resolve as (v: unknown) => void);
      try {
        Android.httpAsync(method, url, JSON.stringify(headers ?? {}), cbId);
      } catch (e) {
        httpCallbacks.delete(cbId);
        resolve({ status: 0, finalUrl: url, contentType: "", body: "", error: String(e) });
      }
      return;
    }
    fetch(url, { method: method === "head" ? "HEAD" : "GET", headers: headers ?? {} })
      .then(async (r) =>
        resolve({
          status: r.status,
          finalUrl: r.url,
          contentType: r.headers.get("content-type") || "",
          contentLength: Number(r.headers.get("content-length")) || -1,
          body: method === "head" ? "" : await r.text(),
        }),
      )
      .catch((e) =>
        resolve({ status: 0, finalUrl: url, contentType: "", body: "", error: String(e) }),
      );
  });
}

/* 下载：Android 桥异步下载到 MediaStore（Movies/Pictures/Music/Download 下「拾袋」），
   进度经 window.__onDownload 回调，这里多路复用成 Promise。 */
type DlWaiter = {
  onProgress?: (pct: number | null) => void;
  resolve: (r: { savedName: string; size: number }) => void;
  reject: (e: Error) => void;
};
const dlWaiters = new Map<string, DlWaiter>();
(window as unknown as {
  __onDownload?: (id: string, pct: number, done: boolean, error: string | null, saved: string | null, bytes?: number) => void;
}).__onDownload = (taskId, percent, done, error, savedName, bytes) => {
  const w = dlWaiters.get(taskId);
  if (!w) return;
  if (!done) {
    w.onProgress?.(percent >= 0 ? percent : null);
    return;
  }
  dlWaiters.delete(taskId);
  if (error) w.reject(new Error(error));
  else w.resolve({ savedName: savedName || "", size: bytes || 0 });
};

export function kindOfFilename(filename: string): string {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  if (["mp4", "mov", "webm", "mkv", "m4v"].includes(ext)) return "video";
  if (["jpg", "jpeg", "png", "webp", "gif", "bmp", "heic"].includes(ext)) return "image";
  if (["mp3", "m4a", "aac", "ogg", "wav", "flac"].includes(ext)) return "audio";
  return "file";
}
const MIME_OF: Record<string, string> = {
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", ogg: "audio/ogg", wav: "audio/wav",
};
export function mimeOfFilename(filename: string): string {
  return MIME_OF[(filename.split(".").pop() || "").toLowerCase()] ?? "";
}

export function downloadViaBridge(
  url: string,
  filename: string,
  onProgress?: (pct: number | null) => void,
): Promise<{ savedName: string; size: number }> {
  return new Promise((resolve, reject) => {
    if (!Android) {
      reject(new Error("不在应用内，无法保存到手机"));
      return;
    }
    let taskId = "";
    try {
      taskId = Android.download(
        url,
        JSON.stringify(headersFor(url)),
        filename,
        mimeOfFilename(filename),
        kindOfFilename(filename),
      );
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    dlWaiters.set(taskId, { onProgress, resolve, reject });
  });
}

/* 从远程视频原生抽音频轨存 Music/拾袋（m4a，不重编码）；
   进度复用 __onDownload 回调与 dlWaiters。 */
export function extractAudioViaBridge(
  url: string,
  filename: string,
  onProgress?: (pct: number | null) => void,
): Promise<{ savedName: string; size: number }> {
  return new Promise((resolve, reject) => {
    if (!Android) {
      reject(new Error("不在应用内，无法提取音频"));
      return;
    }
    let taskId = "";
    try {
      taskId = Android.extractAudio(url, JSON.stringify(headersFor(url)), filename);
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    dlWaiters.set(taskId, { onProgress, resolve, reject });
  });
}

/* 工具箱产物（Blob）保存：转 base64 交桥落盘 */
export async function saveBlobViaBridge(blob: Blob, filename: string): Promise<string> {
  if (!Android) throw new Error("不在应用内，无法保存到手机");
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < buf.length; i += CHUNK) {
    bin += String.fromCharCode(...buf.subarray(i, i + CHUNK));
  }
  const saved = Android.saveFileBase64(
    btoa(bin),
    filename,
    blob.type || mimeOfFilename(filename),
    kindOfFilename(filename),
  );
  if (!saved) throw new Error("保存失败，存储空间可能不足");
  return saved;
}

export function clipboardText(): string {
  if (Android) {
    try {
      return Android.getClipboard() || "";
    } catch {
      return "";
    }
  }
  return "";
}
export function copyViaBridge(text: string): boolean {
  if (!Android) return false;
  try {
    Android.copyText(text);
    return true;
  } catch {
    return false;
  }
}
export function isWifiNow(): boolean {
  if (!Android) return true;
  try {
    return !!Android.isWifi();
  } catch {
    return false;
  }
}

/* ---------- 抖音登录与评论区图片（原生 WebView，登录态只存手机本地） ---------- */
type DouyinBridge = {
  douyinLoginState(): string;
  douyinOpenLogin(): void;
  douyinOpenQrLogin(): void;
  douyinLogout(): string;
  douyinCommentImages(awemeId: string, kind: string, cbId: string): void;
};
function douyinBridge(): DouyinBridge | null {
  const a = Android as unknown as Partial<DouyinBridge> | null;
  return a && typeof a.douyinCommentImages === "function" ? (a as DouyinBridge) : null;
}
export function douyinLoginState(): boolean {
  const b = douyinBridge();
  if (!b) return false;
  try {
    return !!JSON.parse(b.douyinLoginState()).loggedIn;
  } catch {
    return false;
  }
}
let douyinLoginWaiter: ((loggedIn: boolean) => void) | null = null;
(window as unknown as { __onDouyinLogin?: (loggedIn: boolean) => void }).__onDouyinLogin = (
  loggedIn,
) => {
  const w = douyinLoginWaiter;
  douyinLoginWaiter = null;
  w?.(!!loggedIn);
};
/** 打开应用内抖音登录页，用户点「登录好了/关闭」后 resolve 是否已登录。 */
export function douyinOpenLogin(): Promise<boolean> {
  const b = douyinBridge();
  if (!b) return Promise.resolve(false);
  return new Promise((resolve) => {
    douyinLoginWaiter = resolve;
    try {
      b.douyinOpenLogin();
    } catch {
      douyinLoginWaiter = null;
      resolve(false);
    }
  });
}
/** 打开抖音二维码登录（保存到相册用抖音扫一扫选图），自动检测登录后 resolve。 */
export function douyinOpenQrLogin(): Promise<boolean> {
  const b = douyinBridge();
  if (!b || typeof b.douyinOpenQrLogin !== "function") return Promise.resolve(false);
  return new Promise((resolve) => {
    douyinLoginWaiter = resolve;
    try {
      b.douyinOpenQrLogin();
    } catch {
      douyinLoginWaiter = null;
      resolve(false);
    }
  });
}
export function douyinLogout(): boolean {
  const b = douyinBridge();
  if (!b) return false;
  try {
    return !!JSON.parse(b.douyinLogout()).loggedIn;
  } catch {
    return false;
  }
}
const douyinCommentWaiters = new Map<string, (v: unknown) => void>();
let douyinSeq = 0;
(window as unknown as {
  __onDouyinComments?: (cbId: string, raw: string) => void;
}).__onDouyinComments = (cbId, raw) => {
  const resolve = douyinCommentWaiters.get(cbId);
  if (!resolve) return;
  douyinCommentWaiters.delete(cbId);
  try {
    resolve(JSON.parse(raw));
  } catch (e) {
    resolve({ error: String(e), images: [], scanned: 0, total: -1, note: "" });
  }
};
export function douyinCommentImages(awemeId: string, kind: string): Promise<unknown> {
  const b = douyinBridge();
  if (!b) return Promise.resolve({ error: "不在应用内，拿不到抖音评论图片", images: [] });
  return new Promise((resolve) => {
    const cbId = `dy${++douyinSeq}_${Date.now()}`;
    const timer = setTimeout(() => {
      if (douyinCommentWaiters.delete(cbId)) {
        resolve({ error: "扫抖音评论超时了，再试一次", images: [], scanned: 0, total: -1, note: "" });
      }
    }, 45_000);
    douyinCommentWaiters.set(cbId, (v) => {
      clearTimeout(timer);
      resolve(v);
    });
    try {
      b.douyinCommentImages(awemeId, kind, cbId);
    } catch (e) {
      clearTimeout(timer);
      douyinCommentWaiters.delete(cbId);
      resolve({ error: String(e), images: [], scanned: 0, total: -1, note: "" });
    }
  });
}

/* ---------- 微博登录与评论区图片（原生 WebView，登录态只存手机本地） ---------- */
type WeiboBridge = {
  weiboLoginState(): string;
  weiboOpenLogin(): void;
  weiboOpenQrLogin(): void;
  weiboLogout(): string;
  weiboCommentImages(ref: string, cbId: string): void;
};
function weiboBridge(): WeiboBridge | null {
  const a = Android as unknown as Partial<WeiboBridge> | null;
  return a && typeof a.weiboCommentImages === "function" ? (a as WeiboBridge) : null;
}
export function weiboLoginState(): boolean {
  const b = weiboBridge();
  if (!b) return false;
  try {
    return !!JSON.parse(b.weiboLoginState()).loggedIn;
  } catch {
    return false;
  }
}
let weiboLoginWaiter: ((loggedIn: boolean) => void) | null = null;
(window as unknown as { __onWeiboLogin?: (loggedIn: boolean) => void }).__onWeiboLogin = (
  loggedIn,
) => {
  const w = weiboLoginWaiter;
  weiboLoginWaiter = null;
  w?.(!!loggedIn);
};
/** 打开应用内微博登录页，用户点「登录好了/关闭」后 resolve 是否已登录。 */
export function weiboOpenLogin(): Promise<boolean> {
  const b = weiboBridge();
  if (!b) return Promise.resolve(false);
  return new Promise((resolve) => {
    weiboLoginWaiter = resolve;
    try {
      b.weiboOpenLogin();
    } catch {
      weiboLoginWaiter = null;
      resolve(false);
    }
  });
}
/** 打开微博二维码登录（保存到相册用微博扫一扫选图），自动检测登录后 resolve。 */
export function weiboOpenQrLogin(): Promise<boolean> {
  const b = weiboBridge();
  if (!b || typeof b.weiboOpenQrLogin !== "function") return Promise.resolve(false);
  return new Promise((resolve) => {
    weiboLoginWaiter = resolve;
    try {
      b.weiboOpenQrLogin();
    } catch {
      weiboLoginWaiter = null;
      resolve(false);
    }
  });
}
export function weiboLogout(): boolean {
  const b = weiboBridge();
  if (!b) return false;
  try {
    return !!JSON.parse(b.weiboLogout()).loggedIn;
  } catch {
    return false;
  }
}
const weiboCommentWaiters = new Map<string, (v: unknown) => void>();
let weiboSeq = 0;
(window as unknown as {
  __onWeiboComments?: (cbId: string, raw: string) => void;
}).__onWeiboComments = (cbId, raw) => {
  const resolve = weiboCommentWaiters.get(cbId);
  if (!resolve) return;
  weiboCommentWaiters.delete(cbId);
  try {
    resolve(JSON.parse(raw));
  } catch (e) {
    resolve({ error: String(e), images: [], scanned: 0, total: -1, note: "" });
  }
};
export function weiboCommentImages(ref: string): Promise<unknown> {
  const b = weiboBridge();
  if (!b) return Promise.resolve({ error: "不在应用内，拿不到微博评论图片", images: [] });
  return new Promise((resolve) => {
    const cbId = `wb${++weiboSeq}_${Date.now()}`;
    const timer = setTimeout(() => {
      if (weiboCommentWaiters.delete(cbId)) {
        resolve({ error: "扫微博评论超时了，再试一次", images: [], scanned: 0, total: -1, note: "" });
      }
    }, 45_000);
    weiboCommentWaiters.set(cbId, (v) => {
      clearTimeout(timer);
      resolve(v);
    });
    try {
      b.weiboCommentImages(ref, cbId);
    } catch (e) {
      clearTimeout(timer);
      weiboCommentWaiters.delete(cbId);
      resolve({ error: String(e), images: [], scanned: 0, total: -1, note: "" });
    }
  });
}
