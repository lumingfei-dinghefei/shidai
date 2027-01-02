// Shared client helpers: link extraction, platform labels, downloads.

import { Mp3Encoder } from "@breezystack/lamejs";
import { Android, downloadViaBridge, extractAudioViaBridge, hasAndroid, isWifiNow, saveBlobViaBridge } from "./bridge";

// 链接字符集不含中文/全角：分享口令里链接常紧贴中文（如「看这个https://…/还有这个https://…」），
// 贪婪匹配会把两条链接和中间中文吞成一条，必须在中文处断开。
const URL_RE = /https?:\/\/[^\s<>"'，。；、）】」』\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]+/gi;
// 分享文本里有时只有裸域名（x.com/...、youtu.be/...、v.douyin.com/...）
const BARE_RE =
  /(?<![\w@.-])((?:[\w-]+\.)+(?:com|cn|tv|net|me|be|watch|it|jp|ru|am|ly|fm)(?:\/[^\s<>"'，。；、）】」』]*)?)/gi;
const KNOWN_BARE_HOSTS =
  /(douyin|kuaishou|xiaohongshu|xhslink|bilibili|b23\.tv|weibo|zhihu|163\.com|ixigua|toutiao|acfun|pipix|iqiyi|v\.qq\.com|youku|mgtv|sohu|youtube|youtu\.be|tiktok|twitter|x\.com|facebook|fb\.watch|instagram|threads|reddit|redd\.it|pinterest|pin\.it|vimeo|twitch|dailymotion|dai\.ly|soundcloud|spotify|t\.me|tumblr|linkedin|snapchat|rumble|kick|nicovideo|vk\.com)/i;

export function extractLinks(text: string): string[] {
  const found = text.match(URL_RE) ?? [];
  // 两条链接无分隔紧贴时（…/https://…）拆开，别吞成一条
  const cleaned = found
    .flatMap((u) => u.split(/(?=https?:\/\/)/i))
    .map((u) => u.replace(/[.,;:!?]+$/, ""))
    .filter((u) => /^https?:\/\//i.test(u));
  const rest = text.replace(URL_RE, " ");
  for (const m of rest.matchAll(BARE_RE)) {
    const bare = (m[1] ?? "").replace(/[.,;:!?]+$/, "");
    if (bare && KNOWN_BARE_HOSTS.test(bare)) cleaned.push(`https://${bare}`);
  }
  return [...new Set(cleaned)];
}

/* ---------- 链接去重：同一作品只认一条 ----------
 * 规范化 URL（去 www/尾斜杠/追踪参数/参数排序）+ 常见平台作品 ID 提取，
 * 让同一作品的短链、长链、带参数分享链尽量落到同一个 key。 */
const TRACKING_PARAMS =
  /^(utm_|share|spm|from|source|ref|refer|timestamp|ts|_t|_r|igsh|si|feature|app|is_copy_url|is_from_webapp|sender_device|web_id|u_code|did|iid|sec_uid|previous_page|enter_from|enter_method|action_type|checksum|token|sign|signature|xsec_source|xhsshare|appuid|apptime|share_id|share_token|share_from|share_medium|share_plat|share_session_id|share_source|share_tag|share_timestamp|share_type|share_user_id|share_version|share_way|shareid|sharetoken|shareuid|shareurl|shareway|shareweibo|sharewx|sharexhs|sharezhihu|sharebilibili|sharedouyin|sharekuaishou|sharexiaohongshu|sharewechat|shareqq|shareweibo|sharezhihu|sharebilibili|sharedouyin|sharekuaishou|sharexiaohongshu|sharewechat|shareqq)/i;

export function canonicalUrl(raw: string): string {
  try {
    const u = new URL(raw.trim());
    u.protocol = "https:";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "").replace(/^m\./, "");
    u.hash = "";
    const keep: Array<[string, string]> = [];
    u.searchParams.forEach((v, k) => {
      if (!TRACKING_PARAMS.test(k)) keep.push([k, v]);
    });
    keep.sort((a, b) => a[0].localeCompare(b[0]));
    u.search = "";
    keep.forEach(([k, v]) => u.searchParams.append(k, v));
    let s = u.toString();
    if (s.endsWith("/")) s = s.slice(0, -1);
    return s;
  } catch {
    return raw.trim().replace(/\/+$/, "");
  }
}

/** 从链接里提取平台作品 ID；提取不到返回空串。 */
export function workIdFromUrl(raw: string): string {
  const u = String(raw || "");
  const rules: Array<[RegExp, string]> = [
    [/douyin\.com\/(?:share\/)?(?:video|note)\/(\d{6,})/i, "douyin"],
    [/iesdouyin\.com\/share\/(?:video|note)\/(\d{6,})/i, "douyin"],
    [/[?&]modal_id=(\d{6,})/i, "douyin"],
    [/kuaishou\.com\/(?:short-video|fw\/photo|photo)\/([A-Za-z0-9_-]+)/i, "kuaishou"],
    [/xiaohongshu\.com\/(?:explore|discovery\/item)\/([A-Za-z0-9]+)/i, "xiaohongshu"],
    [/bilibili\.com\/video\/(BV[0-9A-Za-z]+|av\d+)/i, "bilibili"],
    [/b23\.tv\/([A-Za-z0-9]+)/i, "b23"],
    [/weibo\.(?:com|cn)\/(?:detail|status)\/([A-Za-z0-9]+)/i, "weibo"],
    [/zhihu\.com\/(?:question\/\d+\/answer|answer|p)\/(\d+)/i, "zhihu"],
    [/youtube\.com\/watch\?[^#]*\bv=([A-Za-z0-9_-]{6,})/i, "youtube"],
    [/youtube\.com\/shorts\/([A-Za-z0-9_-]{6,})/i, "youtube"],
    [/youtu\.be\/([A-Za-z0-9_-]{6,})/i, "youtube"],
    [/tiktok\.com\/@[^/]+\/video\/(\d+)/i, "tiktok"],
    [/(?:twitter|x)\.com\/[^/]+\/status\/(\d+)/i, "x"],
    [/instagram\.com\/(?:p|reel|reels)\/([A-Za-z0-9_-]+)/i, "instagram"],
    [/reddit\.com\/r\/[^/]+\/comments\/([A-Za-z0-9]+)/i, "reddit"],
    [/music\.163\.com\/[^#]*\bsong\?id=(\d+)/i, "netease"],
    [/y\.qq\.com\/[^#]*songmid=([A-Za-z0-9]+)/i, "qqmusic"],
  ];
  for (const [re, plat] of rules) {
    const m = u.match(re);
    if (m) return `${plat}:${m[1]}`;
  }
  return "";
}

/** 一条链接的去重 key：优先作品 ID，否则规范化 URL。 */
export function linkDedupeKey(url: string): string {
  return workIdFromUrl(url) || `url:${canonicalUrl(url)}`;
}

/** 链接列表按作品去重，保留第一次出现的那条。 */
export function dedupeLinks(links: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const u of links) {
    const k = linkDedupeKey(u);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(u);
  }
  return out;
}

/* ---------- 待解析收集队列 ----------
 * 安卓只能读当前剪贴板一条、读不到输入法剪贴板历史（无公开 API），
 * 所以每次回前台把新链接自动收集进队列，攒够一起批量解析。 */
export interface QueueItem {
  url: string;
  key: string;
  addedAt: number;
  /** 上次解析失败的原因；成功出队，失败留队可重试/跳过。 */
  failed?: string;
}

/** 队列按钮文案：1 条就直说解析这一条，多条才说一起解析（逐条）。 */
export function queueParseLabel(count: number): string {
  if (count <= 1) return "解析这一条";
  return `一起解析 ${count} 条（逐条）`;
}

/** 逐条处理会话：total 本轮总数，index 当前第几条（1 起），
 * pending 还没轮到的链接，currentUrl 当前条，failed 当前条是否解析失败。 */
export interface QueueSession {
  total: number;
  index: number;
  currentUrl: string;
  pending: string[];
  failed: boolean;
}

export function startQueueSession(urls: string[]): QueueSession | null {
  if (!urls.length) return null;
  return { total: urls.length, index: 1, currentUrl: urls[0]!, pending: urls.slice(1), failed: false };
}

/** 推进到下一条；没有下一条返回 null（本轮处理完）。 */
export function advanceQueueSession(session: QueueSession): QueueSession | null {
  const next = session.pending[0];
  if (!next) return null;
  return {
    total: session.total,
    index: session.index + 1,
    currentUrl: next,
    pending: session.pending.slice(1),
    failed: false,
  };
}

/** 后台预解析决策：一次只跑一条。
 * 无缓存可启动；同条已好直接用缓存；同条在跑等它；同条失败清掉重来；
 * 别条在跑/占位时不并发启动。 */
export type PrefetchStatus = "parsing" | "done" | "failed";
export function prefetchAction(
  existing: { url: string; status: PrefetchStatus } | null,
  url: string,
): "start" | "use-cache" | "wait" | "retry" | "blocked" {
  if (!existing) return "start";
  if (existing.url !== url) return "blocked";
  if (existing.status === "done") return "use-cache";
  if (existing.status === "parsing") return "wait";
  return "retry";
}

export function mergeQueue(
  queue: QueueItem[],
  links: string[],
  historyKeys: Set<string>,
  now = Date.now(),
): { queue: QueueItem[]; added: string[]; known: string[]; duplicate: string[] } {
  const next = [...queue];
  const inQueue = new Set(next.map((q) => q.key));
  const added: string[] = [];
  const known: string[] = [];
  const duplicate: string[] = [];
  for (const url of dedupeLinks(links)) {
    const key = linkDedupeKey(url);
    if (historyKeys.has(key)) known.push(url);
    else if (inQueue.has(key)) duplicate.push(url);
    else {
      next.push({ url, key, addedAt: now });
      inQueue.add(key);
      added.push(url);
    }
  }
  return { queue: next, added, known, duplicate };
}

const PLATFORM_HOSTS: Array<[RegExp, string]> = [
  [/(^|\.)douyin\.com$|(^|\.)iesdouyin\.com$/, "抖音"],
  [/(^|\.)kuaishou\.com$|(^|\.)gifshow\.com$/, "快手"],
  [/(^|\.)xiaohongshu\.com$|(^|\.)xhslink\.com$/, "小红书"],
  [/(^|\.)bilibili\.com$|(^|\.)b23\.tv$/, "B站"],
  [/(^|\.)weibo\.com$|(^|\.)weibo\.cn$/, "微博"],
  [/(^|\.)zhihu\.com$/, "知乎"],
  [/(^|\.)163\.com$/, "网易云音乐"],
  [/(^|\.)y\.qq\.com$|(^|\.)music\.qq\.com$/, "QQ音乐"],
  [/(^|\.)ixigua\.com$|(^|\.)toutiao\.com$/, "西瓜/头条"],
  [/(^|\.)acfun\.cn$/, "AcFun"],
  [/(^|\.)pipix\.com$/, "皮皮虾"],
  [/(^|\.)xiaoyuzhoufm\.com$/, "小宇宙"],
  [/(^|\.)ximalaya\.com$/, "喜马拉雅"],
  [/(^|\.)mp\.weixin\.qq\.com$/, "微信公众号"],
  [/(^|\.)iqiyi\.com$|(^|\.)iq\.com$/, "爱奇艺"],
  [/(^|\.)v\.qq\.com$/, "腾讯视频"],
  [/(^|\.)youku\.com$/, "优酷"],
  [/(^|\.)mgtv\.com$/, "芒果TV"],
  [/(^|\.)sohu\.com$/, "搜狐视频"],
  [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/, "YouTube"],
  [/(^|\.)tiktok\.com$/, "TikTok"],
  [/(^|\.)twitter\.com$|(^|\.)x\.com$|(^|\.)t\.co$/, "X"],
  [/(^|\.)facebook\.com$|(^|\.)fb\.watch$|(^|\.)fb\.com$/, "Facebook"],
  [/(^|\.)instagram\.com$|(^|\.)instagr\.am$/, "Instagram"],
  [/(^|\.)threads\.net$|(^|\.)threads\.com$/, "Threads"],
  [/(^|\.)reddit\.com$|(^|\.)redd\.it$/, "Reddit"],
  [/(^|\.)pinterest\.[a-z.]+$|(^|\.)pin\.it$/, "Pinterest"],
  [/(^|\.)vimeo\.com$/, "Vimeo"],
  [/(^|\.)twitch\.tv$/, "Twitch"],
  [/(^|\.)dailymotion\.com$|(^|\.)dai\.ly$/, "Dailymotion"],
  [/(^|\.)soundcloud\.com$/, "SoundCloud"],
  [/(^|\.)spotify\.com$/, "Spotify"],
  [/(^|\.)t\.me$|(^|\.)telegram\.me$/, "Telegram"],
  [/(^|\.)tumblr\.com$/, "Tumblr"],
  [/(^|\.)linkedin\.com$/, "LinkedIn"],
  [/(^|\.)snapchat\.com$/, "Snapchat"],
  [/(^|\.)rumble\.com$/, "Rumble"],
  [/(^|\.)kick\.com$/, "Kick"],
  [/(^|\.)nicovideo\.jp$/, "Niconico"],
  [/(^|\.)vk\.com$|(^|\.)vk\.ru$/, "VK"],
];

export function platformOfUrl(url: string): string {
  try {
    const host = new URL(url).hostname;
    for (const [re, name] of PLATFORM_HOSTS) if (re.test(host)) return name;
    if (/\.(mp4|mov|webm|mp3|m4a|jpg|jpeg|png|webp|gif)(\?|$)/i.test(url)) return "直链文件";
    return "网页";
  } catch {
    return "链接";
  }
}

export function fmtCount(n: number | null): string {
  if (n === null || n === undefined) return "—";
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1).replace(/\.0$/, "")}亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, "")}万`;
  return String(n);
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export function saveBlob(blob: Blob, filename: string): void {
  if (hasAndroid) {
    // 应用版：经 Android 桥落盘到 Movies/Pictures/Music/Download 的「拾袋」文件夹
    saveBlobViaBridge(blob, filename)
      .then((saved) => Android?.toast(`已保存：${saved}`))
      .catch((e) => Android?.toast(e instanceof Error ? e.message : "保存失败"));
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export type DownloadOutcome = {
  state: "saved" | "failed";
  /** saved 时走的路（应用版恒为 direct 桥直连）。 */
  via?: "direct" | "proxy";
  size?: number;
  filename?: string;
  /** failed 时给用户看的原因；directUrl 只在全部失败后才亮出来长按保存。 */
  error?: string;
  directUrl?: string;
};

export type DownloadProgress = {
  phase: "direct" | "proxy-fetch" | "proxy-save";
  /** 0-100，服务端取文件阶段拿不到百分比时为 null。 */
  pct: number | null;
  received: number;
  detail: string;
};

/** Fetch a media URL into a Blob, reporting 0-100 progress when the server
 * sends a content-length (pct stays null when it doesn't). Throws when CORS
 * or the network blocks the fetch. */
export async function fetchBlobWithProgress(
  url: string,
  onProgress?: (pct: number | null, received: number) => void,
): Promise<Blob> {
  const res = await fetch(url, { referrerPolicy: "no-referrer" });
  if (!res.ok) throw new Error(String(res.status));
  const total = Number(res.headers.get("content-length") ?? 0);
  if (!res.body) {
    const blob = await res.blob();
    if (blob.size === 0) throw new Error("empty");
    onProgress?.(100, blob.size);
    return blob;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.length;
      onProgress?.(total > 0 ? Math.min(100, Math.round((received / total) * 100)) : null, received);
    }
  }
  const blob = new Blob(chunks as BlobPart[], { type: res.headers.get("content-type") ?? "" });
  if (blob.size === 0) throw new Error("empty");
  onProgress?.(100, received);
  return blob;
}

const MIME_EXT: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/heic": "heic",
};

/** 按真实类型修正扩展名（直链常不带扩展名或带错的）。 */
export function filenameWithType(filename: string, contentType: string): string {
  const ext = MIME_EXT[contentType.split(";")[0]?.trim().toLowerCase() ?? ""];
  if (!ext) return filename;
  const dot = filename.lastIndexOf(".");
  const base = dot > 0 ? filename.slice(0, dot) : filename;
  const given = dot > 0 ? filename.slice(dot + 1).toLowerCase() : "";
  if (given === ext || (ext === "jpg" && given === "jpeg")) return filename;
  // TikTok/抖音音乐是 m4a 容器却常标 video/mp4，存成 .mp4 会进视频相册；
  // 文件名已表明是音频时按 m4a 存。
  if (ext === "mp4" && ["mp3", "m4a", "aac"].includes(given)) return `${base}.m4a`;
  return `${base}.${ext}`;
}

/** 文件名：平台_作者_标题.扩展名（缺哪项省哪项），一眼看出是哪条。 */
export function mediaFilename(opts: {
  platform?: string;
  author?: string;
  title?: string;
  fallback: string;
  url: string;
  fallbackExt: string;
  suffix?: string;
}): string {
  const parts = [opts.platform, opts.author, opts.title]
    .map((p) => (p ? safeName(p.replace(/#[^\s#]+/g, " "), "") : ""))
    .filter(Boolean);
  const base = (parts.join("_") || opts.fallback).slice(0, 80).replace(/_+$/, "");
  return `${base}${opts.suffix ?? ""}.${extOf(opts.url, opts.fallbackExt)}`;
}

function friendlyFetchError(e: unknown): string {
  const msg = e instanceof Error ? e.message : "";
  if (/^403$|^429$/.test(msg)) return `平台防盗链拦截（HTTP ${msg}）`;
  if (/^\d{3}$/.test(msg)) return `平台返回 HTTP ${msg}，直链可能过期`;
  if (msg === "empty") return "平台返回了空文件";
  if (msg === "html") return "平台返回的是网页不是文件";
  return "跨域被拦截";
}

/**
 * 下载媒体并保存：应用版经 Android 桥带请求头直连落盘到
 * Movies/Pictures/Music/Download 的「拾袋」文件夹，进度实时回调；
 * 绝不把用户甩到 CDN 播放页。失败抛错，界面亮直链供长按保存。
 */
export async function fetchMediaBlob(
  url: string,
  filename: string,
  onProgress?: (p: DownloadProgress) => void,
): Promise<{ blob: Blob | null; filename: string; via: "direct" | "proxy"; size: number; savedAlready: boolean }> {
  if (/\.m3u8(\?|$)/i.test(url)) {
    throw new Error("这条是 m3u8 流媒体，是一串分片不是单个文件，存不成一个视频文件");
  }
  if (hasAndroid) {
    // 应用版：Android 桥带解析器登记的请求头直连下载并落盘（过防盗链），
    // 不需要服务端代理；进度与真实大小经回调回来。
    onProgress?.({ phase: "direct", pct: null, received: 0, detail: "正在下载…" });
    const got = await downloadViaBridge(url, filename, (pct) =>
      onProgress?.({
        phase: "direct",
        pct,
        received: 0,
        detail: pct !== null ? `正在下载 ${pct}%` : "正在下载…",
      }),
    );
    return { blob: null, filename: got.savedName || filename, via: "direct", size: got.size, savedAlready: true };
  }
  const blob = await fetchBlobWithProgress(url, (pct, received) =>
    onProgress?.({
      phase: "direct",
      pct,
      received,
      detail: pct !== null ? `正在下载 ${pct}%` : `正在下载 ${fmtBytes(received)}`,
    }),
  );
  if ((blob.type || "").startsWith("text/html")) throw new Error("html");
  return { blob, filename: filenameWithType(filename, blob.type), via: "direct", size: blob.size, savedAlready: false };
}

/**
 * 在应用内下载并保存到手机，全程不跳 CDN 播放页。
 * 失败返回 failed + 原因 + 直链，界面再亮直链供长按保存。
 */
export async function downloadUrl(
  url: string,
  filename: string,
  onProgress?: (p: DownloadProgress) => void,
): Promise<DownloadOutcome> {
  try {
    const got = await fetchMediaBlob(url, filename, onProgress);
    if (!got.savedAlready && got.blob) saveBlob(got.blob, got.filename);
    return { state: "saved", via: got.via, size: got.size, filename: got.filename };
  } catch (e) {
    return {
      state: "failed",
      error: e instanceof Error ? e.message : "下载失败，稍后再试",
      directUrl: url,
    };
  }
}

// ---------- 提取音频（工具箱与一键下载共用） ----------

function floatTo16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i] ?? 0));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/** Decode a video/audio blob in the browser and encode its sound as MP3.
 * Throws when the browser can't decode the codec. */
export async function extractMp3FromBlob(
  blob: Blob,
  onProgress?: (pct: number) => void,
): Promise<Blob> {
  const buf = await blob.arrayBuffer();
  const actx = new AudioContext();
  try {
    const audio = await actx.decodeAudioData(buf);
    const channels = Math.min(2, audio.numberOfChannels);
    const left = floatTo16(audio.getChannelData(0));
    const right = channels > 1 ? floatTo16(audio.getChannelData(1)) : null;
    const encoder = new Mp3Encoder(channels, audio.sampleRate, 128);
    const parts: Uint8Array[] = [];
    const block = 1152;
    for (let i = 0; i < left.length; i += block) {
      const l = left.subarray(i, i + block);
      const data = right ? encoder.encodeBuffer(l, right.subarray(i, i + block)) : encoder.encodeBuffer(l);
      if (data.length) parts.push(new Uint8Array(data));
      if (i % (block * 200) === 0) {
        onProgress?.(Math.round((i / left.length) * 100));
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    const end = encoder.flush();
    if (end.length) parts.push(new Uint8Array(end));
    onProgress?.(100);
    return new Blob(parts as BlobPart[], { type: "audio/mpeg" });
  } finally {
    await actx.close().catch(() => undefined);
  }
}

// ---------- 一键下载视频 + 音频 ----------

export type DownloadStep = {
  label: string;
  state: "waiting" | "working" | "saved" | "failed";
  /** 0-100 when known. */
  pct: number | null;
  detail: string;
  /** 全部失败后才亮出的直链，供长按保存。 */
  directUrl?: string;
};

export type VideoAudioTarget = {
  title: string;
  author?: string;
  platform?: string;
  musicTitle: string;
  videoUrl: string;
  musicUrl: string;
};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 一键下视频+音频：每项都走 fetchMediaBlob（应用版经 Android 桥直连落盘），在
 * 应用内保存，绝不跳 CDN 播放页。音频优先背景音乐直链；没有就从刚下好的
 * 视频本体在本机提取 MP3（不重复下载）。全部失败的那项标 failed 并亮出
 * 直链供长按保存，原因如实写。进度逐项经 onSteps 报告。
 */
export async function downloadVideoAndAudio(
  target: VideoAudioTarget,
  onSteps: (steps: DownloadStep[]) => void,
): Promise<{ saved: number; failed: number }> {
  const steps: DownloadStep[] = [];
  if (target.videoUrl) steps.push({ label: "视频", state: "waiting", pct: null, detail: "" });
  if (target.musicUrl) steps.push({ label: "背景音乐", state: "waiting", pct: null, detail: "" });
  else if (target.videoUrl) steps.push({ label: "音频（从视频提取）", state: "waiting", pct: null, detail: "" });
  const emit = () => onSteps(steps.map((s) => ({ ...s })));
  emit();

  let videoBlob: Blob | null = null;
  let videoSaved = false;
  let idx = 0;

  if (target.videoUrl) {
    const step = steps[idx++];
    if (step) {
      step.state = "working";
      step.detail = "正在下载…";
      emit();
      try {
        const got = await fetchMediaBlob(
          target.videoUrl,
          mediaFilename({ platform: target.platform, author: target.author, title: target.title, fallback: "拾袋视频", url: target.videoUrl, fallbackExt: "mp4" }),
          (p) => {
            step.pct = p.pct;
            step.detail = p.detail;
            emit();
          },
        );
        videoBlob = got.blob;
        videoSaved = true;
        if (!got.savedAlready && got.blob) saveBlob(got.blob, got.filename);
        step.state = "saved";
        step.pct = 100;
        step.detail = `已保存到手机（${fmtBytes(got.size)}）`;
      } catch (e) {
        step.state = "failed";
        step.pct = null;
        step.directUrl = target.videoUrl;
        step.detail = `${e instanceof Error ? e.message : "下载失败"}。最后的办法：点下面直链打开后长按画面选「保存」。`;
      }
      emit();
      await pause(700);
    }
  }

  const audioStep = steps[idx];
  if (audioStep) {
    audioStep.state = "working";
    emit();
    if (target.musicUrl) {
      audioStep.detail = "正在下载…";
      emit();
      try {
        const got = await fetchMediaBlob(
          target.musicUrl,
          mediaFilename({ platform: target.platform, author: target.author, title: target.musicTitle || target.title, fallback: "背景音乐", url: target.musicUrl, fallbackExt: "mp3" }),
          (p) => {
            audioStep.pct = p.pct;
            audioStep.detail = p.detail;
            emit();
          },
        );
        if (!got.savedAlready && got.blob) saveBlob(got.blob, got.filename);
        audioStep.state = "saved";
        audioStep.pct = 100;
        audioStep.detail = `已保存到手机（${fmtBytes(got.size)}）`;
      } catch (e) {
        audioStep.state = "failed";
        audioStep.pct = null;
        audioStep.directUrl = target.musicUrl;
        audioStep.detail = `${e instanceof Error ? e.message : "下载失败"}。最后的办法：点下面直链打开后长按选「保存」。`;
      }
    } else if (hasAndroid && videoSaved && target.videoUrl) {
      // 应用版：桥下载不回 Blob、WebView fetch 被 CDN 跨域拦，
      // 走原生抽音频轨（m4a 原样封装）存 Music/拾袋。
      audioStep.detail = "正在从视频提取声音…";
      emit();
      try {
        const got = await extractAudioViaBridge(
          target.videoUrl,
          mediaFilename({ platform: target.platform, author: target.author, title: target.title, fallback: "拾袋音频", url: "", fallbackExt: "m4a" }),
          (pct) => {
            audioStep.pct = pct;
            audioStep.detail = pct !== null ? `正在提取音频 ${pct}%` : "正在提取音频…";
            emit();
          },
        );
        audioStep.state = "saved";
        audioStep.pct = 100;
        audioStep.detail = `已保存到手机（${fmtBytes(got.size)}）`;
      } catch (e) {
        audioStep.state = "failed";
        audioStep.pct = null;
        audioStep.detail = e instanceof Error ? e.message : "提取音频失败，视频本身已保存，可到工具箱用「提取音频」再试";
      }
    } else if (videoBlob) {
      audioStep.detail = "正在从视频提取声音…";
      emit();
      try {
        const mp3 = await extractMp3FromBlob(videoBlob, (pct) => {
          audioStep.pct = pct;
          audioStep.detail = `正在提取 MP3 ${pct}%`;
          emit();
        });
        saveBlob(mp3, mediaFilename({ platform: target.platform, author: target.author, title: target.title, fallback: "拾袋音频", url: "", fallbackExt: "mp3" }));
        audioStep.state = "saved";
        audioStep.pct = 100;
        audioStep.detail = `已保存到手机（${fmtBytes(mp3.size)}）`;
      } catch {
        audioStep.state = "failed";
        audioStep.pct = null;
        audioStep.detail = "浏览器解不开这条视频的声音编码，音频没提取出来；视频本身已保存，可到工具箱再试「提取音频」";
      }
    } else {
      audioStep.state = "failed";
      audioStep.detail = "这条没有背景音乐直链，视频也没下下来、没法在本机提取音频。视频下好后可到工具箱用「提取音频」把声音存成 MP3";
    }
    emit();
  }

  return {
    saved: steps.filter((s) => s.state === "saved").length,
    failed: steps.filter((s) => s.state === "failed").length,
  };
}

export type ImagesMusicTarget = {
  title: string;
  author?: string;
  platform?: string;
  images: string[];
  /** 每张图在原图集里的编号（选择性下载时保留原编号）；不传按 1..N。 */
  imageNumbers?: number[];
  /** 原图集总张数（进度文案用）。 */
  imageTotal?: number;
  musicTitle: string;
  musicUrl: string;
};

/**
 * 图集帖一键下载：全部图片逐张在应用内保存（Android 桥直连落盘），背景
 * 音乐（有直链时）一起保存。全部失败的那项标 failed 并亮直链长按保存。
 */
export async function downloadImagesAndMusic(
  target: ImagesMusicTarget,
  onSteps: (steps: DownloadStep[]) => void,
): Promise<{ saved: number; failed: number }> {
  const steps: DownloadStep[] = target.images.map((_, i) => ({
    label: `图片 ${target.imageNumbers?.[i] ?? i + 1}/${target.imageTotal ?? target.images.length}`,
    state: "waiting",
    pct: null,
    detail: "",
  }));
  if (target.musicUrl) steps.push({ label: "背景音乐", state: "waiting", pct: null, detail: "" });
  const emit = () => onSteps(steps.map((s) => ({ ...s })));
  emit();

  const jobs: Array<{ url: string; filename: string }> = target.images.map((url, i) => ({
    url,
    filename: mediaFilename({ platform: target.platform, author: target.author, title: target.title, fallback: "图集", url, fallbackExt: "jpg", suffix: `_${target.imageNumbers?.[i] ?? i + 1}` }),
  }));
  if (target.musicUrl) {
    jobs.push({
      url: target.musicUrl,
      filename: mediaFilename({ platform: target.platform, author: target.author, title: target.musicTitle || target.title, fallback: "背景音乐", url: target.musicUrl, fallbackExt: "mp3" }),
    });
  }

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    const step = steps[i];
    if (!job || !step) continue;
    step.state = "working";
    step.detail = "正在下载…";
    emit();
    try {
      const got = await fetchMediaBlob(job.url, job.filename, (p) => {
        step.pct = p.pct;
        step.detail = p.detail;
        emit();
      });
      if (!got.savedAlready && got.blob) saveBlob(got.blob, got.filename);
      step.state = "saved";
      step.pct = 100;
      step.detail = `已保存到手机（${fmtBytes(got.size)}）`;
    } catch (e) {
      step.state = "failed";
      step.pct = null;
      step.directUrl = job.url;
      step.detail = `${e instanceof Error ? e.message : "下载失败"}。最后的办法：点下面直链打开后长按选「保存」。`;
    }
    emit();
    if (i < jobs.length - 1) await pause(500);
  }

  return {
    saved: steps.filter((s) => s.state === "saved").length,
    failed: steps.filter((s) => s.state === "failed").length,
  };
}

export function extOf(url: string, fallback: string): string {
  const m = url.match(/\.(mp4|mov|webm|m3u8|mp3|m4a|wav|jpg|jpeg|png|webp|gif)(\?|#|$)/i);
  return m?.[1]?.toLowerCase() ?? fallback;
}

export function safeName(title: string, fallback: string): string {
  const cleaned = title.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40).replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

/** True when the browser reports a cellular connection (best-effort). */
export function onCellular(): boolean {
  if (hasAndroid) return !isWifiNow();
  const conn = (navigator as Navigator & { connection?: { type?: string; effectiveType?: string } }).connection;
  return conn?.type === "cellular";
}

/** 队列防忘提醒节流：同一批队列 30 分钟内只提醒一次，内容变化或超时才再提醒。 */
export function shouldRemindQueue(
  queueUrls: string[],
  last: { key: string; at: number } | null,
  now = Date.now(),
): boolean {
  if (!queueUrls.length) return false;
  if (!last) return true;
  if (last.key !== queueUrls.join("\n")) return true;
  return now - last.at >= 30 * 60 * 1000;
}
