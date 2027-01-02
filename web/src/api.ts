// 应用版数据层：空间版这里是服务端 actions 的 RPC 客户端；
// 应用版界面 1:1 搬运，接口形状保持一致，实现换成本地解析器 JS
// （assets/js/parsers-*.js，挂 window.ShiDaiParsers）+ Android 桥 +
// localStorage 持久化。影视相关接口（选集/聚合/自定义源）已按用户要求删除。
import { douyinCommentImages, httpViaBridge, registerHeaders, weiboCommentImages, weiboLoginState } from "./bridge";
import { canonicalUrl, linkDedupeKey, workIdFromUrl } from "./lib";

export type MediaFormat = {
  id: string;
  label: string;
  kind: "av" | "video" | "audio";
  url: string;
  ext: string;
  width: number;
  height: number;
  bitrate: number;
  size: number;
  codec: string;
  protocol: "https" | "m3u8";
  note: string;
};

export type ParseResult = {
  ok: boolean;
  platform: string;
  kind: "video" | "images" | "audio" | "unknown";
  sourceUrl: string;
  finalUrl: string;
  title: string;
  desc: string;
  author: string;
  cover: string;
  videoUrl: string;
  images: string[];
  musicTitle: string;
  musicUrl: string;
  stats: {
    like: number | null;
    comment: number | null;
    collect: number | null;
    share: number | null;
    recommend: number | null;
  };
  publishedAt: string;
  location: string;
  note: string;
  embedUrl: string;
  /** 平台作品稳定标识（如 douyin:123），历史去重用；旧数据可能没有。 */
  workId?: string;
  /** 评论区图片定位：抖音 aweme_id / B站 aid / 微博 mid；旧数据可能没有。 */
  commentRef?: string;
  seriesTitle: string;
  totalEpisodes: number;
  episodes: never[];
  formats: MediaFormat[];
  error: string;
};

export type HistoryItem = {
  id: number;
  url: string;
  platform: string;
  ok: boolean;
  title: string;
  author: string;
  cover: string;
  error: string;
  createdAt: string;
  result: ParseResult;
  /** 同一作品重复解析的次数（去重合并后累计）。 */
  parseCount?: number;
  /** 去重 key（作品 ID 或规范化 URL），旧数据加载时补算。 */
  dedupeKey?: string;
};

export type Settings = {
  wifiOnly: boolean;
  /** 解析详情看不看评论区（只显示带照片的评论），记住选择。 */
  showComments: boolean;
  autoUpdate: boolean;
  anonStats: boolean;
  themeColor: string;
};

const DEFAULT_SETTINGS: Settings = {
  wifiOnly: false,
  showComments: true,
  autoUpdate: true,
  anonStats: false,
  themeColor: "#1f7ad1",
};

function emptyResult(platform: string, url: string): ParseResult {
  return {
    ok: false, platform, kind: "unknown", sourceUrl: url, finalUrl: url,
    title: "", desc: "", author: "", cover: "", videoUrl: "", images: [],
    musicTitle: "", musicUrl: "",
    stats: { like: null, comment: null, collect: null, share: null, recommend: null },
    publishedAt: "", location: "", note: "", embedUrl: "",
    seriesTitle: "", totalEpisodes: 0, episodes: [], formats: [], error: "",
  };
}

/* ---------- 本地存储（历史/统计/设置），兼容旧版应用的键 ---------- */
function lsGet<T>(key: string, def: T): T {
  try {
    const v = localStorage.getItem(key);
    return v == null ? def : (JSON.parse(v) as T);
  } catch {
    return def;
  }
}
function lsSet(key: string, val: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    /* 存储满时静默，界面不崩 */
  }
}

type StoredStats = { total: number; today: number; day: string };
function loadStatsRaw(): StoredStats {
  const s = lsGet<Partial<StoredStats> | null>("shidai2.stats", null);
  if (s) return { total: s.total ?? 0, today: s.today ?? 0, day: s.day ?? "" };
  const old = lsGet<{ ok?: number; today?: number; day?: string }>("shidai.stats", {});
  return { total: old.ok ?? 0, today: old.today ?? 0, day: old.day ?? "" };
}
function publicStats(s: StoredStats) {
  const todayKey = new Date().toISOString().slice(0, 10);
  return { total: s.total, today: s.day === todayKey ? s.today : 0 };
}
function bumpStats() {
  const s = loadStatsRaw();
  const todayKey = new Date().toISOString().slice(0, 10);
  if (s.day !== todayKey) {
    s.day = todayKey;
    s.today = 0;
  }
  s.total += 1;
  s.today += 1;
  lsSet("shidai2.stats", s);
  return publicStats(s);
}

function loadSettings(): Settings {
  const s = lsGet<Partial<Settings> | null>("shidai2.settings", null);
  if (s) {
    const merged = { ...DEFAULT_SETTINGS, ...s };
    if (!/^#[0-9a-fA-F]{6}$/.test(merged.themeColor)) merged.themeColor = DEFAULT_SETTINGS.themeColor;
    return merged;
  }
  const old = lsGet<{ onlyWifi?: boolean }>("shidai.settings", {});
  return { ...DEFAULT_SETTINGS, wifiOnly: !!old.onlyWifi };
}

/* 旧版应用/本地解析器结果形状 -> 空间版形状 */
type OldResult = {
  platform?: string; type?: string; title?: string; author?: string; desc?: string;
  cover?: string; publishedAt?: string; location?: string; musicTitle?: string;
  stats?: { likes?: number; comments?: number; shares?: number; collects?: number; recommends?: number | null };
  videos?: Array<{ url: string; label?: string; quality?: string | number; size?: number; mime?: string }>;
  images?: string[];
  audio?: { url: string; title?: string; author?: string } | null;
  sourceUrl?: string; note?: string; workId?: string; commentRef?: string;
};
/** 发布时间格式化成空间版样子：2027-01-01 09:40:00（手机本地时区）。
 * 本地解析器给的是 ISO（2027-01-01T01:40:00.000Z），不能原样上屏；
 * 历史里已存的旧 ISO 也在这里统一修。已是格式化文本的原样保留。 */
export function fmtPublishedAt(v: string): string {
  if (!v) return "";
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(v)) return v;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return v;
  const d = new Date(t);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function convertOldResult(old: OldResult, url: string): ParseResult {
  const r = emptyResult(old.platform || "链接", old.sourceUrl || url);
  r.title = old.title ?? "";
  r.desc = old.desc ?? "";
  r.author = old.author ?? "";
  r.cover = old.cover ?? "";
  r.publishedAt = fmtPublishedAt(old.publishedAt ?? "");
  r.location = old.location ?? "";
  r.images = old.images ?? [];
  r.videoUrl = old.videos?.[0]?.url ?? "";
  r.formats = (old.videos ?? []).map((v, i) => {
    const height =
      typeof v.quality === "number" ? v.quality
      : Number(String(v.quality ?? v.label ?? "").match(/(\d{3,4})p/)?.[1] ?? 0);
    return {
      id: `v${i}`, label: v.label || (v.quality ? `${v.quality}` : `线路${i + 1}`), kind: "av" as const,
      url: v.url, ext: /\.m3u8(\?|$)/i.test(v.url) ? "m3u8" : "mp4",
      width: 0, height, bitrate: 0, size: v.size ?? 0, codec: "",
      protocol: /\.m3u8(\?|$)/i.test(v.url) ? ("m3u8" as const) : ("https" as const), note: "",
    };
  });
  if (old.audio?.url) {
    r.musicUrl = old.audio.url;
    r.musicTitle = old.musicTitle ||
      [old.audio.author ? `@${old.audio.author}` : "", old.audio.title ?? ""]
        .filter(Boolean).join(" ");
  } else if (old.musicTitle) {
    // 没拿到音乐直链也保留歌名，详情页如实显示「平台没公开直链」
    r.musicTitle = old.musicTitle;
  }
  r.stats = {
    like: old.stats?.likes ?? null, comment: old.stats?.comments ?? null,
    collect: old.stats?.collects ?? null, share: old.stats?.shares ?? null,
    recommend: old.stats?.recommends ?? null,
  };
  r.workId = old.workId || workIdFromUrl(r.sourceUrl) || workIdFromUrl(url) || undefined;
  r.commentRef = old.commentRef ||
    (r.workId?.startsWith("douyin:") ? r.workId.slice("douyin:".length) : undefined);
  r.kind = r.videoUrl ? "video" : r.images.length ? "images" : r.musicUrl ? "audio" : "unknown";
  r.ok = r.kind !== "unknown";
  r.note = old.note ?? "";
  return r;
}

/** 一条历史的去重 key：作品 ID 优先，其次链接规范化，最后标题+作者+发布时间兜底
 * （同一作品不同短链、旧数据没存作品 ID 时靠它合并）。 */
export function historyDedupeKey(h: {
  url: string; platform?: string; title?: string; author?: string;
  result?: ParseResult | null; dedupeKey?: string;
}): string {
  if (h.dedupeKey) return h.dedupeKey;
  const r = h.result;
  const wid = r?.workId || workIdFromUrl(r?.finalUrl || "") || workIdFromUrl(r?.sourceUrl || "") || workIdFromUrl(h.url);
  if (wid) return wid;
  const title = (h.title || r?.title || "").trim();
  const author = (h.author || r?.author || "").trim();
  if (r?.ok && title && author) {
    return `work:${h.platform || r.platform}|${author}|${title}|${r.publishedAt || ""}`;
  }
  return `url:${canonicalUrl(h.url)}`;
}

/** 历史去重合并：同一作品只留最新一条，解析次数累计。输入须最新在前。 */
function dedupeHistory(items: HistoryItem[]): { items: HistoryItem[]; changed: boolean } {
  const seen = new Map<string, HistoryItem>();
  const out: HistoryItem[] = [];
  let changed = false;
  for (const h of items) {
    const key = historyDedupeKey(h);
    const kept = seen.get(key);
    if (kept) {
      kept.parseCount = (kept.parseCount ?? 1) + (h.parseCount ?? 1);
      changed = true;
      continue;
    }
    if (h.dedupeKey !== key) { h.dedupeKey = key; changed = true; }
    if (!h.parseCount) h.parseCount = 1;
    seen.set(key, h);
    out.push(h);
  }
  return { items: out, changed };
}

function loadHistory(): HistoryItem[] {
  const items = lsGet<HistoryItem[] | null>("shidai2.history", null);
  if (items) {
    // 旧版存的历史发布时间是原始 ISO，读出来统一格式化
    items.forEach((h) => {
      if (h.result) h.result.publishedAt = fmtPublishedAt(h.result.publishedAt ?? "");
    });
    // 已存在的重复历史加载时自动合并，只留最新一条
    const merged = dedupeHistory(items);
    if (merged.changed) lsSet("shidai2.history", merged.items.slice(0, 200));
    return merged.items;
  }
  const old = lsGet<Array<{ id: string; at: number; url: string; result: OldResult }>>(
    "shidai.history", [],
  );
  const converted = old.map((h, i) => {
    const result = convertOldResult(h.result ?? {}, h.url);
    return {
      id: Number(h.id) || Date.now() - i,
      url: h.url, platform: result.platform, ok: result.ok,
      title: result.title, author: result.author, cover: result.cover,
      error: result.error, createdAt: new Date(h.at || Date.now()).toISOString(), result,
    };
  });
  const mergedOld = dedupeHistory(converted);
  if (mergedOld.items.length) lsSet("shidai2.history", mergedOld.items);
  return mergedOld.items;
}
function saveHistory(items: HistoryItem[]) {
  lsSet("shidai2.history", dedupeHistory(items).items.slice(0, 200));
}

/* ---------- 本地解析器接入 ---------- */
type LocalResult = OldResult & {
  headers?: Record<string, string> | null;
  videos?: Array<{ url: string; label?: string; quality?: string; headers?: Record<string, string> }>;
  audio?: { url: string; title?: string; author?: string; headers?: Record<string, string> } | null;
};
type ParsersRoot = {
  parseUrl?: (url: string, ctx: unknown) => Promise<LocalResult>;
  core?: { parseUrl?: (url: string, ctx: unknown) => Promise<LocalResult> };
  domestic?: {
    commentImages?: (ctx: unknown, info: unknown) => Promise<CommentImagesRaw>;
  };
};

export type CommentImage = { url: string; author: string; text: string; likes: number };
export type CommentImagesResult = {
  platform: string;
  images: CommentImage[];
  scanned: number;
  total: number | null;
  note: string;
  error: string;
  needLogin: boolean;
};
type CommentImagesRaw = {
  platform?: string;
  images?: CommentImage[];
  scanned?: number;
  total?: number | null;
  headers?: Record<string, string>;
  note?: string;
  error?: string;
  needLogin?: boolean;
};

/** 评论区图片：B站走公开接口匿名扫热门评论；微博未登录走公开接口匿名扫，
 * 已在「平台登录」登录微博则走原生登录态分页（能翻更多页）；抖音走原生
 * WebView（用户自愿在应用内登录，登录态只存手机本地）。只在用户主动点时
 * 调用，结果不进历史（直链会过期），详情页临时展示。 */
export async function fetchCommentImages(result: ParseResult): Promise<CommentImagesResult> {
  const base: CommentImagesResult = {
    platform: result.platform, images: [], scanned: 0, total: null,
    note: "", error: "", needLogin: false,
  };
  try {
    let raw: CommentImagesRaw;
    if (result.platform === "抖音") {
      const awemeId = result.commentRef ||
        (result.workId?.startsWith("douyin:") ? result.workId.slice(7) : "") ||
        (result.sourceUrl.match(/\/(?:video|note)\/(\d{6,})/)?.[1] ?? "");
      if (!awemeId) return { ...base, error: "没识别到抖音作品 ID，重新解析这条再试。" };
      raw = (await douyinCommentImages(
        awemeId, result.kind === "images" ? "note" : "video",
      )) as CommentImagesRaw;
      raw.headers = { Referer: "https://www.douyin.com/" };
    } else if (result.platform === "微博" && weiboLoginState()) {
      const ref = result.commentRef ||
        (result.sourceUrl.match(/m\.weibo\.cn\/(?:status|detail)\/([A-Za-z0-9]+)/)?.[1] ?? "") ||
        (result.sourceUrl.match(/weibo\.com\/(?:detail\/|\d+\/)([A-Za-z0-9]+)/)?.[1] ?? "");
      if (!ref) return { ...base, error: "没识别到微博帖子 ID，重新解析这条再试。" };
      raw = (await weiboCommentImages(ref)) as CommentImagesRaw;
      raw.headers = { Referer: "https://weibo.com/" };
    } else if (result.platform === "B站" || result.platform === "微博") {
      const fn = parsersRoot()?.domestic?.commentImages;
      if (!fn) return { ...base, error: "解析器没加载上，重启应用再试。" };
      const ctx = {
        url: result.sourceUrl,
        http: {
          get: (u: string, h?: Record<string, string>) => httpViaBridge("get", u, h),
          head: (u: string, h?: Record<string, string>) => httpViaBridge("head", u, h),
        },
        log: () => undefined,
        signal: { cancelled: false },
      };
      raw = await fn(ctx, {
        platform: result.platform,
        commentRef: result.commentRef ?? "",
        sourceUrl: result.sourceUrl,
      });
    } else {
      return { ...base, error: "这个平台暂时拿不到评论区图片（快手/小红书评论要登录态且接口不给图片）。" };
    }
    // 只留带照片的评论（纯文字评论不加载不显示，防卡顿）；去重并封顶 60 张，
    // 界面再分页显示，避免一次渲染太多图。
    const seen = new Set<string>();
    const allImages = (raw.images ?? []).filter((im) => {
      if (!im || !im.url || seen.has(im.url)) return false;
      seen.add(im.url);
      return true;
    });
    const images = allImages.slice(0, 60);
    images.forEach((im) => registerHeaders(im.url, raw.headers));
    return {
      platform: raw.platform || result.platform,
      images,
      scanned: raw.scanned ?? 0,
      total: raw.total != null && raw.total >= 0 ? raw.total : null,
      note: [raw.note ?? "", allImages.length > images.length ? `带图评论较多，只显示前 ${images.length} 张。` : ""].filter(Boolean).join(" "),
      error: raw.error ?? "",
      needLogin: !!raw.needLogin,
    };
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
}
function parsersRoot(): ParsersRoot | null {
  return (window as unknown as { ShiDaiParsers?: ParsersRoot }).ShiDaiParsers ?? null;
}

const FILM_HOSTS = ["iqiyi.com", "v.qq.com", "youku.com", "mgtv.com", "tv.sohu.com"];
function isFilmUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return FILM_HOSTS.some((f) => h === f || h.endsWith(`.${f}`));
  } catch {
    return false;
  }
}

const cancelledJobs = new Set<string>();

async function parseLocal(url: string): Promise<ParseResult> {
  if (isFilmUrl(url)) {
    const r = emptyResult("影视", url);
    r.title = "影视链接";
    r.error =
      "这是影视剧集链接（爱奇艺/腾讯视频/优酷/芒果TV/搜狐），应用版拾袋不解析影视，请用空间版拾袋打开。";
    return r;
  }
  const root = parsersRoot();
  const fn = root?.parseUrl ?? root?.core?.parseUrl;
  if (!fn) {
    const r = emptyResult("链接", url);
    r.error = "解析器没加载上，重启应用再试。";
    return r;
  }
  const ctx = {
    url,
    http: {
      get: (u: string, h?: Record<string, string>) => httpViaBridge("get", u, h),
      head: (u: string, h?: Record<string, string>) => httpViaBridge("head", u, h),
    },
    log: () => undefined,
    signal: { cancelled: false },
  };
  try {
    const local = await fn(url, ctx);
    const r = convertOldResult(local, url);
    registerHeaders(r.videoUrl, (local.videos?.[0] as { headers?: Record<string, string> } | undefined)?.headers ?? local.headers);
    (local.videos ?? []).forEach((v) => registerHeaders(v.url, (v as { headers?: Record<string, string> }).headers ?? local.headers));
    r.images.forEach((src) => registerHeaders(src, local.headers));
    if (local.audio?.url) registerHeaders(local.audio.url, local.audio.headers ?? local.headers);
    if (r.cover) registerHeaders(r.cover, local.headers);
    if (!r.ok && !r.error) r.error = "没拿到可下载直链，可能被平台拦截或直链探活没通过。";
    return r;
  } catch (e) {
    const r = emptyResult("链接", url);
    try {
      r.platform = new URL(url).hostname.replace(/^www\./, "");
    } catch {
      /* keep */
    }
    r.error = e instanceof Error ? e.message : String(e);
    return r;
  }
}

export const api = {
  async parseOne(args: { url: string; jobId?: string }) {
    const result = await parseLocal(args.url);
    if (args.jobId && cancelledJobs.has(args.jobId)) {
      cancelledJobs.delete(args.jobId);
      return { result, historyId: 0, stats: publicStats(loadStatsRaw()) };
    }
    const items = loadHistory();
    const fresh: HistoryItem = {
      id: Date.now(), url: args.url, platform: result.platform, ok: result.ok,
      title: result.title.slice(0, 300), author: result.author.slice(0, 120),
      cover: result.cover, error: result.error,
      createdAt: new Date().toISOString(), result, parseCount: 1,
    };
    fresh.dedupeKey = historyDedupeKey(fresh);
    // 同一作品重复解析：不堆新条，更新原条时间与结果并移到最前，次数+1
    const idx = items.findIndex((h) => historyDedupeKey(h) === fresh.dedupeKey);
    if (idx >= 0) {
      const prev = items[idx]!;
      fresh.id = prev.id;
      fresh.parseCount = (prev.parseCount ?? 1) + 1;
      items.splice(idx, 1);
    }
    items.unshift(fresh);
    saveHistory(items);
    return { result, historyId: fresh.id, stats: bumpStats() };
  },
  async cancelParse(args: { jobIds: string[] }) {
    args.jobIds.forEach((id) => cancelledJobs.add(id));
    return { ok: true, cancelled: args.jobIds.length };
  },
  async listHistory(args: { limit: number }) {
    return { items: loadHistory().slice(0, args.limit || 60) };
  },
  async deleteHistory(args: { id: number }) {
    saveHistory(loadHistory().filter((h) => h.id !== args.id));
    return { ok: true };
  },
  async clearHistory(_args?: Record<string, never>) {
    saveHistory([]);
    return { ok: true };
  },
  async getState(_args?: Record<string, never>) {
    return { stats: publicStats(loadStatsRaw()), settings: loadSettings() };
  },
  async updateSettings(args: Settings) {
    lsSet("shidai2.settings", args);
    return { settings: args };
  },
  async clearAllData(_args?: Record<string, never>) {
    saveHistory([]);
    lsSet("shidai2.stats", { total: 0, today: 0, day: "" });
    lsSet("shidai2.settings", DEFAULT_SETTINGS);
    return { ok: true };
  },
};

export type ApiResponse<T, K extends keyof T> = T[K] extends (
  ...a: never[]
) => Promise<infer R>
  ? R
  : never;
