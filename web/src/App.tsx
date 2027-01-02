import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bell,
  BatteryCharging,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clipboard,
  Copy,
  Download,
  Film,
  Play,
  Home,
  Image as ImageIcon,
  Layers,
  Music,
  Palette,
  RefreshCw,
  Settings as SettingsIcon,
  ShieldCheck,
  Trash2,
  Wifi,
  Wrench,
  X,
  type LucideIcon,
} from "lucide-react";
import Hls from "hls.js";
import { api, fetchCommentImages, historyDedupeKey, type ApiResponse, type CommentImagesResult } from "./api";
import { Android, clipboardText, copyViaBridge, douyinLoginState, douyinLogout, douyinOpenLogin, douyinOpenQrLogin, hasAndroid, weiboLoginState, weiboLogout, weiboOpenLogin, weiboOpenQrLogin } from "./bridge";
import { Toolbox } from "./Toolbox";
import {
  downloadImagesAndMusic,
  downloadUrl,
  downloadVideoAndAudio,
  dedupeLinks,
  extractLinks,
  linkDedupeKey,
  fmtBytes,
  fmtCount,
  mediaFilename,
  advanceQueueSession,
  mergeQueue,
  onCellular,
  queueParseLabel,
  shouldRemindQueue,
  startQueueSession,
  platformOfUrl,
  prefetchAction,
  type DownloadStep,
  type QueueItem,
  type QueueSession,
} from "./lib";

type ParseResult = ApiResponse<typeof api, "parseOne">["result"];
type HistoryItem = ApiResponse<typeof api, "listHistory">["items"][number];
type Settings = ApiResponse<typeof api, "getState">["settings"];
type Tab = "home" | "batch" | "tools" | "settings";

type BatchItem = {
  url: string;
  platform: string;
  selected: boolean;
  status: "pending" | "parsing" | "done" | "error" | "cancelled";
  result: ParseResult | null;
  startedAt: number | null;
  elapsedMs: number | null;
  cancelKind: CancelKind | null;
};

type SingleJob = {
  url: string;
  platform: string;
  startedAt: number;
  finished: { ok: boolean; elapsedMs: number; cancelled?: CancelKind } | null;
};

const VERSION = "拾袋应用版 4.3";

// 更新日志：按版本倒序，以后每次发版往数组最前面加一条
const CHANGELOG: Array<{ version: string; items: string[] }> = [
  {
    version: "4.3",
    items: [
      "抖音登录态持久修复：实测平台登录显示已登录、点「查看抖音」却是未登录界面，解析和评论区也失败——登录态没真正保存完整。此前只存 www.douyin.com 一份 Cookie 且异步落盘，路径/子域名受限的登录 Cookie 会漏存；查看页打开前也没恢复保存的登录态；残留的匿名 sessionid 还会挡住恢复并误报已登录",
      "现在保存时合并多个域名与路径的全量 Cookie 并同步落盘，页面确认登录也触发保存；打开查看抖音、二维码登录和抓评论前都先恢复合并登录态；拦截取页面时服务器下发的删除登录 Cookie 不再照单全收；已登录判定改为 session 与 uid 成套才算。修好后查看抖音应是已登录，评论区图片带登录态",
    ],
  },
  {
    version: "4.2",
    items: [
      "抖音登录收尾：诊断日志默认隐藏，连点「抖音二维码登录」标题 5 下才显示/隐藏；已登录时平台登录页不再显示「登录抖音」，改为「查看抖音」（打开已登录网页）+「退出登录」",
      "双重验证刷脸二维码同步提取回卡片界面显示，可保存到相册去抖音扫一扫选图刷脸，不必停在可视页面；「关闭」会先弹确认提醒关闭整个界面、未完成需重新登录，「返回卡片」不关闭防误触",
      "评论区图片提取链路审查修复：抓评论前先恢复本地保存的登录态、隐藏页改真实尺寸并走桌面布局、评论请求 Cookie 登录态去重后真正带上（含回复评论接口与图片字段兜底），登录后拿评论图更稳",
    ],
  },
  {
    version: "4.1",
    items: [
      "抖音登录双重验证处理：实测扫码后会弹「登录双重验证」，选项有接收短信验证码、手机刷脸验证、验证登录密码、发送短信验证；现在检测到双重验证就自动切到可视页面、自动点「手机刷脸验证」（优先刷脸，其次人脸认证，只点一次不反复点），提示本人完成刷脸，验证完返回卡片点「我已登录」确认保存登录态",
    ],
  },
  {
    version: "4.0",
    items: [
      "抖音二维码登录后状态确认：二维码已能提取，但扫码登录后卡片还停在二维码界面、不知道登没登上（可能抖音检测到风险、要求扫人脸）。现在扫码后自动轮询登录状态，卡片新增「我已登录，检查一下」按钮，点一下查登录态 Cookie 和页面头像/登录按钮，已登录就保存登录态并关闭",
      "检测到人脸验证/风险验证/安全验证等文案时，卡片和弹窗明确提醒去抖音 App 或网页登录完成人脸/安全验证，扫码后网页弹风险验证弹窗时自动切到可视页面、自动点「人脸认证」选项（能点就点），提示本人完成人脸，验证完返回卡片点「我已登录」；已扫码待确认也会提示在抖音里确认",
    ],
  },
  {
    version: "3.9",
    items: [
      "抖音桌面环境模拟：布局宽已是 1280、区号 +86，登录弹窗却仍是无扫码窄版——抖音还会看设备特征（是否移动设备、触摸点、指针类型、屏幕尺寸），应用内网页仍被认成移动触摸设备。现在抖音页面早期就把这些特征模拟成 Windows 桌面电脑（非移动、触摸点 0、鼠标指针、1920x1080 屏），目标让登录弹窗出宽版扫码二维码",
      "可视诊断日志新增环境实况（移动标记/平台/触摸/指针/屏幕/缩放比），一眼确认桌面环境模拟有没有生效",
    ],
  },
  {
    version: "3.8",
    items: [
      "抖音弹窗无扫码区修复：关掉 VPN 后区号已是 +86，但登录弹窗仍是只有验证码/密码的窄版、没有左侧扫码二维码——原因是桌面视口是页面加载后才注入改的，实际布局宽仍是手机窄屏，抖音按窄屏给无扫码弹窗（浏览器电脑模式布局宽够大才有扫码）；现在抖音页面在解析前就按 1280 桌面宽布局，弹窗应出现扫码二维码与验证码并排的宽版",
      "抖音网页登录改成内置浏览器宽版：地址栏、返回、刷新、桌面模式开关一应俱全，桌面布局、双指自由放大缩小、页面可点可操作，登录好点「保存」存登录态；可视诊断同样宽版可操作",
      "可视诊断日志新增实际布局宽与弹窗宽，一眼能确认桌面布局有没有真正生效（应为 1280）",
    ],
  },
  {
    version: "3.7",
    items: [
      "抖音登录地区检测：VPN 开着、IP 在国外时，抖音登录弹窗只有验证码/密码登录、区号是 +1 等海外区号，不给扫码二维码（国内网络才有扫码登录）；现在检测到这种情况，卡片和诊断日志会明确提示「当前网络在国外，抖音不给扫码二维码，请关掉 VPN 后点刷新」，不再干等 60 秒",
      "可视诊断日志新增登录弹窗与地区区号实况，亲眼能看出当前网络被抖音判成哪个地区",
    ],
  },
  {
    version: "3.6",
    items: [
      "抖音二维码点击时机修复：此前页面刚打开就点「登录」，页面还没反应过来、扫码弹窗不出；现在等页面加载完稳几秒再点，点后 5 秒没弹窗再补点一次（最多 3 次），弹窗一出现立刻停点、静等二维码加载",
      "可视诊断模式保留，日志会记第几次点击、弹窗是否出现",
    ],
  },
  {
    version: "3.5",
    items: [
      "抖音二维码可视诊断版：二维码卡片新增「可视诊断」按钮，点进去后台精选页全屏可见、可自己点，顶部日志条实时显示页面打开/点登录/弹窗检测/二维码定位每一步，亲眼看它停在哪、弹窗出没出；日志新增页面实况（登录按钮有无、扫码弹窗有无、方形图候选数）",
      "可视模式里二维码提取成功会提示点「返回卡片」保存；正常二维码卡片模式保留不变",
    ],
  },
  {
    version: "3.4",
    items: [
      "抖音保存登录态版：照网盘应用的做法，抖音网页登录页顶部是「关闭 / 保存」，在网页里扫码或验证码登录后点「保存」，Cookie 登录态保存到手机本地，之后评论区图片带登录态，App 重启自动恢复；二维码卡片保留，扫码成功也会自动保存",
      "平台登录页显示抖音已登录/未登录状态，退出登录会一并清除本地保存的登录态",
    ],
  },
  {
    version: "3.3",
    items: [
      "抖音网页登录缩放修复：此前只换了电脑版标识、视口还是手机窄屏，登录弹窗横向溢出，扫码二维码被挤出左屏、只看得到验证码和密码登录；现在抖音页面强制 1280 桌面视口并整页适配一屏，弹窗里扫码二维码与验证码并排完整显示，网页登录页可双指缩放",
      "二维码卡片的后台页面同样用桌面视口，保证弹窗完整、截图裁剪对得准；网页登录改开抖音精选页（与二维码路线一致）",
    ],
  },
  {
    version: "3.2",
    items: [
      "抖音二维码简化：只打开抖音精选页（电脑版），页面打开后只点一次右上角「登录」，然后静等弹窗二维码自己加载出来再提取显示；不再反复点击、不再注入接口直连（会被风控 4031）、不再中途换路，等待放宽到 60 秒",
      "诊断日志只记关键节点：页面打开、已点登录、弹窗出现、二维码出现，出不来时截图日志就能看出卡在哪一步",
    ],
  },
  {
    version: "3.1",
    items: [
      "抖音二维码按真机实测改路线：后台打开抖音精选页（电脑版），自动点右上角「登录」，等页面自己把扫码二维码加载出来再提取显示；接口直连缺签名会被抖音风控拦截（4031），降为 20 秒没出码才启用的备用路",
      "弹窗二维码定位按「扫码登录」文字锚定附近方形图，加载中的占位图不再误报，轮询等待放宽到 60 秒，诊断日志保留",
      "评论区专页：详情页点「评论区图片」按钮进入拾袋自己的评论图片页（不是播放页样式），只有带照片的评论大图卡片，点图放大保存、返回回详情；「看评论区」开关在详情和设置里都能选并记住，纯文字评论不加载不显示，最多 60 张分页加载防卡顿",
    ],
  },
  {
    version: "3.0",
    items: [
      "抖音二维码修复：修掉接口脚本未定义变量 bug（此前误报「网络异常 lg is not defined」、二维码被丢弃）；改回抖音首页后台自动点右上角「登录」，接口直连、页面提取、截图裁剪三路取码，14 秒没出码自动换 passport 登录页备用路，诊断日志保留",
    ],
  },
  {
    version: "2.9",
    items: [
      "二维码登录深度诊断：卡片下方显示每一步状态日志（页面加载、接口返回码与 error_code、自动点击、截图裁剪结果），出不来时截图日志就能定位原因",
      "换路取码：抖音直达 passport 登录页（不再首页点登录），桌面 UA 14 秒没出码自动换移动 UA 重试；修复微博二维码 size 参数错误（360 无效改 300）",
    ],
  },
  {
    version: "2.8",
    items: [
      "二维码登录再修复：后台直接调抖音/微博官方二维码接口取码显示在卡片上（过期自动换新、扫码状态实时提示），不行再自动截取登录弹窗二维码区域兜底，全程不用进网页、不用自己点登录",
    ],
  },
  {
    version: "2.7",
    items: [
      "二维码登录修复：点登录后网页完全隐藏在后台自动点登录、提取二维码，界面只显示拾袋自己的二维码卡片（加载中→二维码大图），保存到相册的是二维码图本身；抖音、微博都一样，超时可改用网页登录",
    ],
  },
  {
    version: "2.6",
    items: [
      "一键二维码登录：平台登录页点「登录抖音 / 登录微博」直接弹出二维码登录，网页登录降为次要小按钮；详情页评论区未登录点登录也直达二维码",
    ],
  },
  {
    version: "2.5",
    items: [
      "二维码登录：平台登录页抖音、微博可点「二维码登录」，二维码放大展示并可保存到相册，用对应 App 扫一扫从相册选图确认，切回拾袋自动检测登录成功；原网页登录保留",
    ],
  },
  {
    version: "2.4",
    items: [
      "更新日志可折叠：设置页默认只展开当前版本，点版本号展开/收起每一版，也可一键展开全部",
      "平台登录独立页：抖音、微博登录集中管理（登录态只存手机本地，可退出清除）；微博登录后评论区图片能翻更多页，B站无需登录",
    ],
  },
  {
    version: "2.3",
    items: [
      "评论区图片：详情页可扫热门评论（最多约 100 条）找带图评论，网格勾选下载，每张带评论者昵称",
      "B站、微博公开接口直接拿；抖音需先在应用内登录一次（登录态只存手机本地，设置里可退出清除）",
    ],
  },
  {
    version: "2.2",
    items: [
      "图集下载拆开：主按钮只下图片（1 张时「下载这张图片」），有背景音乐时可点「图片+音乐一起下」，音乐也能单独下载",
    ],
  },
  {
    version: "2.1",
    items: [
      "队列后台预解析：看当前条时自动在后台解析下一条（一次一条），点「处理下一条」直接打开不用等",
      "下一条预解析状态会显示在队列卡上；预解析失败可重试，不影响当前查看",
    ],
  },
  {
    version: "2.0",
    items: [
      "已解析过的链接不再提示：剪贴板里是解析过的链接时主页和详情页都静默忽略，不再弹横幅",
      "新链接自动入队与待解析提醒照常",
    ],
  },
  {
    version: "1.9",
    items: [
      "队列逐条处理：多条链接一条一条解析，下载完点「处理下一条」自动打开下一条，可跳过，失败可重试不卡整队",
      "待解析提醒：主页顶部提醒卡、首页数字角标、回前台轻提示，没解析的链接不再被忘掉",
      "队列只有 1 条时按钮改「解析这一条」",
      "设置页新增更新日志",
    ],
  },
  {
    version: "1.8",
    items: [
      "待解析队列自动收集：复制链接回拾袋自动入队，攒够一起解析",
      "重复链接自动去重，解析过的不会再进队列",
    ],
  },
  {
    version: "1.7",
    items: [
      "历史去重：同一作品只留一条，显示解析过几次",
      "图集折叠：多图默认只显前 6 张，可展开/收起；全选合并为一个切换按钮",
      "详情页新链接提示：复制新链接回来可一键去解析",
      "剪贴板多链接计数修复：紧贴的两条链接也能数全",
    ],
  },
  {
    version: "1.6",
    items: [
      "图集详情页便捷重做：大图网格、唯一主下载按钮、单张一键下载",
      "勾选框改正圆，选中蓝底白勾",
    ],
  },
  {
    version: "1.5",
    items: ["图集选择性下载：勾选要下的图，背景音乐可开关，只下选中的"],
  },
  {
    version: "1.4",
    items: [
      "背景音乐提取修复：试听、下载、复制都可用",
      "发布时间改北京时间格式，左上角换布袋图标",
    ],
  },
];

// ---------- 解析超时自动取消 + 手动中断 ----------
// 单条/批量每条最多等 75 秒；到点自动取消，不再一直试。
// 点「中断解析」立即停止等待并恢复界面；被中断的解析不会记进历史。
const PARSE_TIMEOUT_MS = 75_000;

type CancelKind = "user" | "timeout";

class CancelledError extends Error {
  kind: CancelKind;
  constructor(kind: CancelKind) {
    super(kind === "user" ? "已中断" : "超时已自动取消");
    this.name = "CancelledError";
    this.kind = kind;
  }
}

function isCancelled(e: unknown): e is CancelledError {
  return e instanceof CancelledError;
}

type JobControl = {
  cancelled: boolean;
  cancel: () => void;
  /** 等待 promise，但用户中断或超过 timeoutMs 就立刻抛 CancelledError，
   * 不再等服务端慢慢试（服务端有自己的总时限，结果会被丢弃）。 */
  run: <T>(p: Promise<T>, timeoutMs: number) => Promise<T>;
};

function createJobControl(): JobControl {
  let rejectCancel: (e: CancelledError) => void = () => undefined;
  const cancelPromise = new Promise<never>((_, reject) => {
    rejectCancel = reject;
  });
  // 没人 race 时也不报未处理拒绝；race 时由 race 接住
  cancelPromise.catch(() => undefined);
  const control: JobControl = {
    cancelled: false,
    cancel() {
      if (control.cancelled) return;
      control.cancelled = true;
      rejectCancel(new CancelledError("user"));
    },
    async run<T>(p: Promise<T>, timeoutMs: number): Promise<T> {
      if (control.cancelled) throw new CancelledError("user");
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CancelledError("timeout")), timeoutMs);
      });
      try {
        return await Promise.race([p, cancelPromise, timeoutPromise]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
  return control;
}

function newJobId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 通知服务端：这些解析已被用户中断，完成后别再记进历史/统计。 */
function notifyServerCancel(jobIds: string[]) {
  const ids = jobIds.filter(Boolean);
  if (!ids.length) return;
  void api.cancelParse({ jobIds: ids }).catch(() => undefined);
}

// ---------- 主题色：任选主色，自动生成整套配色 ----------
// 只取主色的色相/饱和度，按固定明度生成各角色，保证黑字按钮、
// 灰字说明、深色进度在任何颜色下都可读。默认蓝色。
const DEFAULT_THEME_COLOR = "#1f7ad1";
const THEME_STORAGE_KEY = "shidai-theme-color";
const THEME_PRESETS: Array<{ name: string; color: string }> = [
  { name: "蓝色", color: "#1f7ad1" },
  { name: "粉色", color: "#e88ca0" },
  { name: "绿色", color: "#1faa59" },
  { name: "紫色", color: "#7c5cd6" },
  { name: "橙色", color: "#f08a1d" },
  { name: "青色", color: "#0aa5b5" },
  { name: "红色", color: "#e5484d" },
  { name: "黑白灰", color: "#555555" },
];

function hexToHsl(hex: string): { h: number; s: number; l: number } {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l: l * 100 };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (max === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return { h, s: s * 100, l: l * 100 };
}

function hslToHex(h: number, s: number, l: number): string {
  const sn = s / 100;
  const ln = l / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = ln - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const to = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, "0");
  return `#${to(r)}${to(g)}${to(b)}`;
}

/** 由主色生成整套 CSS 变量并应用到全站。 */
function applyThemeColor(hex: string) {
  const { h, s } = hexToHsl(hex);
  const grey = s < 12; // 黑白灰：不强行上色
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  // 黄/橙色相的深色要更暗，进度条和图标才看得清
  const deepL = h >= 30 && h <= 95 && !grey ? 32 : 38;
  const vars: Record<string, string> = {
    "--theme": hslToHex(h, grey ? s : clamp(s, 35, 85), 80),
    "--theme-soft": hslToHex(h, grey ? s : clamp(s, 30, 70), 93),
    "--theme-deep": hslToHex(h, grey ? s : clamp(s, 45, 90), deepL),
    "--bg": hslToHex(h, grey ? 0 : clamp(s, 20, 55), 96),
    "--dim": hslToHex(h, grey ? 0 : clamp(s, 12, 25), 36),
    "--border": hslToHex(h, grey ? 0 : clamp(s, 20, 50), 85),
  };
  vars["--accent"] = vars["--theme-deep"] ?? DEFAULT_THEME_COLOR;
  const root = document.documentElement;
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
}

function readStoredThemeColor(): string {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    if (v && /^#[0-9a-fA-F]{6}$/.test(v)) return v.toLowerCase();
  } catch {
    /* ignore */
  }
  return DEFAULT_THEME_COLOR;
}

function ThemeButton(props: {
  label: string;
  icon?: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
}) {
  const Icon = props.icon;
  return (
    <button
      type="button"
      disabled={props.disabled}
      onClick={props.onClick}
      className="flex items-center justify-center gap-1.5 rounded-full bg-[var(--theme)] px-5 py-2.5 text-sm font-bold text-[var(--ink)] disabled:opacity-40"
    >
      {Icon && <Icon size={16} aria-hidden />}
      {props.label}
    </button>
  );
}

/** Per-file progress/result lines for one-click downloads. */
function DownloadSteps({ steps }: { steps: DownloadStep[] }) {
  if (!steps.length) return null;
  return (
    <ul className="mt-3 space-y-2" aria-live="polite">
      {steps.map((step, i) => (
        <li key={i} className="rounded-2xl bg-[var(--theme-soft)] px-3 py-2.5 text-sm">
          <p className="flex items-center gap-2 font-bold">
            {step.state === "saved" && <Check size={16} className="shrink-0 text-[var(--success)]" aria-hidden />}
            {step.state === "failed" && <X size={16} className="shrink-0 text-[var(--danger)]" aria-hidden />}
            {step.state === "working" && (
              <RefreshCw size={15} className="shrink-0 animate-spin" aria-hidden />
            )}
            <span className="min-w-0 flex-1 truncate">{step.label}</span>
            <span
              className={
                step.state === "saved"
                  ? "shrink-0 text-[var(--success)]"
                  : step.state === "failed"
                    ? "shrink-0 text-[var(--danger)]"
                    : "shrink-0 text-[var(--dim)]"
              }
            >
              {step.state === "waiting" && "等待中"}
              {step.state === "working" && (step.pct !== null ? `${step.pct}%` : "进行中…")}
              {step.state === "saved" && "已保存"}
              {step.state === "failed" && "没成功"}
            </span>
          </p>
          {step.state === "working" && (
            <span className="mt-2 block h-2 overflow-hidden rounded-full bg-white">
              <span
                className={`block h-full rounded-full bg-[var(--theme-deep)] transition-all ${step.pct === null ? "w-1/3 animate-pulse" : ""}`}
                style={step.pct !== null ? { width: `${step.pct}%` } : undefined}
              />
            </span>
          )}
          {step.detail && <p className="mt-1 leading-relaxed text-[var(--dim)]">{step.detail}</p>}
          {step.state === "failed" && step.directUrl && (
            <a
              href={step.directUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 inline-flex items-center gap-1 rounded-full border-2 border-[var(--ink)] bg-white px-3 py-1.5 text-xs font-bold"
            >
              <Download size={13} aria-hidden /> 打开直链（长按保存）
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}

// ---------- 解析进度（按平台历史耗时估算） ----------

/** 各平台首次解析的默认预估耗时（毫秒）；之后按本机实际耗时学习修正。 */
const PLATFORM_ESTIMATE_MS: Record<string, number> = {
  抖音: 4000,
  快手: 5000,
  小红书: 5000,
  B站: 4000,
  微博: 6000,
  知乎: 5000,
  网易云音乐: 3000,
  QQ音乐: 4000,
  "西瓜/头条": 5000,
  AcFun: 5000,
  皮皮虾: 5000,
  小宇宙: 4000,
  喜马拉雅: 4000,
  微信公众号: 5000,
  YouTube: 6000,
  TikTok: 5000,
  X: 5000,
  Facebook: 7000,
  Instagram: 6000,
  Threads: 5000,
  Reddit: 6000,
  Pinterest: 4000,
  Vimeo: 5000,
  Twitch: 5000,
  Dailymotion: 5000,
  SoundCloud: 4000,
  Spotify: 4000,
  Telegram: 4000,
  直链文件: 2000,
};
const ESTIMATE_KEY = "shidai-parse-estimates";

function learnedEstimates(): Record<string, number> {
  try {
    const raw = localStorage.getItem(ESTIMATE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && v >= 800 && v <= 60000) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function estimateMsFor(platform: string): number {
  return learnedEstimates()[platform] ?? PLATFORM_ESTIMATE_MS[platform] ?? 5000;
}

/** 每次解析完把实际耗时记下来（指数平滑），下次预估更准。只存本机。 */
function recordParseDuration(platform: string, elapsedMs: number) {
  if (!platform || elapsedMs < 200) return;
  try {
    const all = learnedEstimates();
    const prev = all[platform] ?? PLATFORM_ESTIMATE_MS[platform] ?? 5000;
    const next = Math.min(30000, Math.max(1200, prev * 0.6 + elapsedMs * 0.4));
    all[platform] = Math.round(next);
    localStorage.setItem(ESTIMATE_KEY, JSON.stringify(all));
  } catch {
    /* 存不了就算了，预估退回默认值 */
  }
}

const PARSE_STAGES = ["识别平台", "请求页面", "提取媒体", "整理信息"] as const;

/**
 * 估算进度模型：百分比随已等待时间平滑逼近但不卡死——
 * 超过预估后自动放宽剩余时间（越等越久、预估往后推），
 * 百分比继续缓慢爬升、最高停在 98.5%，完成时才跳 100%。
 */
function progressModel(elapsedMs: number, estimateMs: number) {
  const ratio = elapsedMs / Math.max(estimateMs, 1);
  const pct = Math.min(98.5, Math.max(elapsedMs > 0 ? 2 : 0, 98.5 * (1 - Math.exp(-2 * ratio))));
  const stageIndex = ratio < 0.1 ? 0 : ratio < 0.55 ? 1 : ratio < 0.9 ? 2 : 3;
  const overtime = elapsedMs > estimateMs * 1.15;
  const remainingMs =
    elapsedMs < estimateMs
      ? estimateMs - elapsedMs
      : Math.min(30000, Math.max(1500, Math.min(8000, estimateMs * 0.4)) + (elapsedMs - estimateMs) * 0.3);
  return { pct, stageIndex, remainingMs, overtime };
}

function fmtWait(ms: number): string {
  const sec = Math.max(ms / 1000, 0.1);
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)} 秒`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function fmtEta(ms: number): string {
  const sec = Math.max(1, Math.ceil(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** 一条解析的进度条：阶段、百分比、已等待、预估剩余；完成/失败收尾。 */
function ParseProgress(props: {
  platform: string;
  startedAt: number | null;
  finished: { ok: boolean; elapsedMs: number; cancelled?: CancelKind } | null;
  compact?: boolean;
}) {
  const running = !props.finished && props.startedAt !== null;
  const now = useNow(running);
  const estimateMs = estimateMsFor(props.platform);

  let pct = 0;
  let headline: string;
  let detail: string;
  let barClass = "bg-[var(--theme-deep)]";
  if (props.finished?.cancelled) {
    pct = 100;
    barClass = props.finished.cancelled === "timeout" ? "bg-[var(--danger)]" : "bg-neutral-400";
    headline = props.finished.cancelled === "timeout" ? "超时已自动取消" : "已中断解析";
    detail =
      props.finished.cancelled === "timeout"
        ? `等了 ${fmtWait(props.finished.elapsedMs)} 还没成功，已自动取消，不再一直试 · 可重新解析`
        : `已停止等待这条（等了 ${fmtWait(props.finished.elapsedMs)}）· 可重新解析`;
  } else if (props.finished) {
    pct = 100;
    barClass = props.finished.ok ? "bg-[var(--success)]" : "bg-[var(--danger)]";
    headline = props.finished.ok ? "解析完成" : "解析失败";
    detail = `用时 ${fmtWait(props.finished.elapsedMs)}`;
  } else if (props.startedAt === null) {
    headline = "等待中";
    detail = `预计约 ${fmtEta(estimateMs)}`;
  } else {
    const elapsedMs = Math.max(0, now - props.startedAt);
    const model = progressModel(elapsedMs, estimateMs);
    pct = model.pct;
    headline = PARSE_STAGES[model.stageIndex] ?? "解析中";
    detail = model.overtime
      ? `已等待 ${fmtWait(elapsedMs)} · 比预估慢，平台响应较久，还需约 ${fmtEta(model.remainingMs)}`
      : `已等待 ${fmtWait(elapsedMs)} · 预估还需约 ${fmtEta(model.remainingMs)}`;
    if (!props.compact) detail += ` · 超过 ${PARSE_TIMEOUT_MS / 1000} 秒自动取消`;
  }

  return (
    <div className={props.compact ? "mt-2" : ""}>
      <p className="flex items-baseline justify-between gap-2 text-sm">
        <span className="flex min-w-0 items-center gap-1.5 font-bold">
          {props.finished ? (
            props.finished.ok ? (
              <Check size={15} className="shrink-0 text-[var(--success)]" aria-hidden />
            ) : (
              <X size={15} className="shrink-0 text-[var(--danger)]" aria-hidden />
            )
          ) : running ? (
            <RefreshCw size={14} className="shrink-0 animate-spin" aria-hidden />
          ) : null}
          <span className="truncate">{headline}</span>
          {!props.finished && props.startedAt !== null && (
            <span className="hidden shrink-0 text-xs font-normal text-[var(--dim)] min-[420px]:inline">
              {PARSE_STAGES.map((s, i) => (
                <span key={s} className={i <= (progressModel(Math.max(0, now - (props.startedAt ?? now)), estimateMs).stageIndex) ? "font-bold text-[var(--ink)]" : ""}>
                  {i > 0 ? " → " : ""}
                  {s}
                </span>
              ))}
            </span>
          )}
        </span>
        <span className="shrink-0 font-extrabold tabular-nums">{Math.round(pct)}%</span>
      </p>
      <div
        role="progressbar"
        aria-label={`${props.platform}解析进度`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        aria-valuetext={`${headline}，${Math.round(pct)}%，${detail}`}
        className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-[var(--theme-soft)]"
      >
        <div
          className={`h-full rounded-full transition-[width] duration-150 ease-linear ${barClass}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="mt-1 text-xs tabular-nums text-[var(--dim)]" aria-live="off">
        {detail}
      </p>
    </div>
  );
}

function Toggle(props: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked}
      aria-label={props.label}
      onClick={() => props.onChange(!props.checked)}
      className={`relative h-8 w-14 shrink-0 rounded-full border-2 border-[var(--ink)] transition-colors ${
        props.checked ? "bg-[var(--ink)]" : "bg-white"
      }`}
    >
      <span
        className={`absolute top-1/2 h-5 w-5 -translate-y-1/2 rounded-full transition-all ${
          props.checked ? "left-[26px] bg-white" : "left-[3px] bg-[var(--ink)]"
        }`}
      />
    </button>
  );
}

function ConfirmModal(props: {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4 sm:items-center" role="dialog" aria-modal="true" aria-label={props.title}>
      <div className="w-full max-w-sm rounded-3xl border-2 border-[var(--ink)] bg-white p-5">
        <h3 className="text-lg font-extrabold text-[var(--text)]">{props.title}</h3>
        <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">{props.body}</p>
        <div className="mt-5 flex gap-3">
          <button type="button" onClick={props.onCancel} className="flex-1 rounded-full border-2 border-[var(--ink)] bg-white px-4 py-3 font-bold text-[var(--ink)]">
            先不
          </button>
          <button type="button" onClick={props.onConfirm} className="flex-1 rounded-full bg-[var(--ink)] px-4 py-3 font-bold text-white">
            {props.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>("home");
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState("");
  const [clipLinks, setClipLinks] = useState<string[]>([]);
  const [clipDismissed, setClipDismissed] = useState("");
  // 待解析收集队列：回前台自动收集剪贴板新链接，攒够一起解析，持久保存
  const [queue, setQueue] = useState<QueueItem[]>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem("shidai-queue-v1") ?? "[]") as QueueItem[];
      return Array.isArray(raw) ? raw.filter((q) => q && q.url && q.key) : [];
    } catch {
      return [];
    }
  });
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const lastClipRef = useRef<string>(localStorage.getItem("shidai-last-clip") ?? "");
  const historyKeysRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    try {
      localStorage.setItem("shidai-queue-v1", JSON.stringify(queue));
    } catch {
      /* ignore */
    }
  }, [queue]);
  // 逐条处理会话：多条时一条一条解析、进详情下载完再下一条
  const [queueSession, setQueueSession] = useState<QueueSession | null>(null);
  const queueSessionRef = useRef<QueueSession | null>(null);
  queueSessionRef.current = queueSession;
  // 后台预解析：看当前条时只预解析队列下一条（一次一条，不并发），
  // 结果缓存，点「处理下一条」直接打开；失败标失败可重试，不影响当前查看。
  type PrefetchEntry = {
    url: string;
    status: "parsing" | "done" | "failed";
    result: ParseResult | null;
    reason: string;
    jobId: string;
    control: JobControl;
    promise: Promise<PrefetchEntry>;
  };
  const prefetchRef = useRef<PrefetchEntry | null>(null);
  const [prefetchUi, setPrefetchUi] = useState<{ url: string; status: PrefetchEntry["status"] } | null>(null);
  const [detail, setDetail] = useState<ParseResult | null>(null);
  const [batch, setBatch] = useState<BatchItem[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const batchControlRef = useRef<JobControl | null>(null);
  const batchJobIdsRef = useRef<Map<string, string>>(new Map());
  const batchRunSeq = useRef(0);
  const [singleJob, setSingleJob] = useState<SingleJob | null>(null);
  const singleJobSeq = useRef(0);
  const singleControlRef = useRef<JobControl | null>(null);
  const singleJobIdRef = useRef("");
  const [sessionCount, setSessionCount] = useState(0);
  const [toast, setToast] = useState("");
  const [confirm, setConfirm] = useState<{
    title: string;
    body: string;
    confirmLabel: string;
    action: () => void;
  } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const historyQuery = useQuery({ queryKey: ["history"], queryFn: () => api.listHistory({ limit: 60 }) });
  const stateQuery = useQuery({ queryKey: ["state"], queryFn: () => api.getState({}) });
  const settings: Settings =
    stateQuery.data?.settings ??
    { wifiOnly: false, showComments: true, autoUpdate: true, anonStats: false, themeColor: DEFAULT_THEME_COLOR };
  const stats = stateQuery.data?.stats ?? { total: 0, today: 0 };

  // 主题色：先用本机缓存即时上色，服务端设置到达后同步一次；
  // 选色即时生效，保存防抖合并，持久存服务端设置。
  const [themeColor, setThemeColor] = useState<string>(() => readStoredThemeColor());
  const themeColorRef = useRef(themeColor);
  themeColorRef.current = themeColor;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const themeSyncedRef = useRef(false);
  const themeTouchedRef = useRef(false);
  const themeSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    applyThemeColor(themeColor);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, themeColor);
    } catch {
      /* ignore */
    }
  }, [themeColor]);

  useEffect(() => {
    if (themeSyncedRef.current || !stateQuery.data) return;
    themeSyncedRef.current = true;
    if (!themeTouchedRef.current) setThemeColor(stateQuery.data.settings.themeColor.toLowerCase());
  }, [stateQuery.data]);

  const saveThemeColor = useCallback(
    async (color: string) => {
      try {
        await api.updateSettings({ ...settingsRef.current, themeColor: color });
        queryClient.invalidateQueries({ queryKey: ["state"] });
      } catch {
        /* 保存失败不打断选色，本机缓存仍保留，下次选色再存 */
      }
    },
    [queryClient],
  );

  const pickThemeColor = useCallback(
    (color: string) => {
      const next = color.toLowerCase();
      themeTouchedRef.current = true;
      setThemeColor(next);
      if (themeSaveTimer.current) clearTimeout(themeSaveTimer.current);
      themeSaveTimer.current = setTimeout(() => void saveThemeColor(next), 700);
    },
    [saveThemeColor],
  );

  const [dlNotice, setDlNotice] = useState<{
    label: string;
    state: "working" | "saved" | "failed";
    pct: number | null;
    detail: string;
    directUrl?: string;
  } | null>(null);
  const dlNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 3600);
  }, []);

  const invalidate = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: ["history"] });
    queryClient.invalidateQueries({ queryKey: ["state"] });
  }, [queryClient]);

  const singleParsing = singleJob !== null && singleJob.finished === null;

  /** 中断当前单条解析：立即停止等待、恢复界面，并通知服务端别记历史。 */
  const interruptSingleParse = useCallback(() => {
    notifyServerCancel([singleJobIdRef.current]);
    singleControlRef.current?.cancel();
  }, []);

  /** 单条解析：进度条从点击起跑，完成/失败先收尾到 100% 再打开结果；
   * 超过 75 秒自动取消，浮层「中断解析」可随时停下，不再一直试。 */
  const startSingleParse = useCallback(
    (
      url: string,
      callbacks?:
        | (() => void)
        | { onSuccess?: () => void; onFailure?: (reason: string) => void },
    ) => {
      const onSuccess = typeof callbacks === "function" ? callbacks : callbacks?.onSuccess;
      const onFailure = typeof callbacks === "function" ? undefined : callbacks?.onFailure;
      // 上一条还在跑就先停掉它，别让两条结果串台
      if (singleControlRef.current && !singleControlRef.current.cancelled) {
        notifyServerCancel([singleJobIdRef.current]);
        singleControlRef.current.cancel();
      }
      const seq = ++singleJobSeq.current;
      const startedAt = Date.now();
      const control = createJobControl();
      const jobId = newJobId();
      singleControlRef.current = control;
      singleJobIdRef.current = jobId;
      setInputError("");
      setSingleJob({ url, platform: platformOfUrl(url), startedAt, finished: null });
      void (async () => {
        try {
          const data = await control.run(api.parseOne({ url, jobId }), PARSE_TIMEOUT_MS);
          const elapsedMs = Date.now() - startedAt;
          recordParseDuration(data.result.platform, elapsedMs);
          setSessionCount((c) => c + 1);
          if (data.result.ok) onSuccess?.();
          else onFailure?.(data.result.error || "没解析出来");
          invalidate();
          if (singleJobSeq.current !== seq) return;
          setSingleJob({
            url,
            platform: data.result.platform,
            startedAt,
            finished: { ok: data.result.ok, elapsedMs },
          });
          setTimeout(() => {
            if (singleJobSeq.current === seq) setDetail(data.result);
          }, 900);
          setTimeout(() => {
            if (singleJobSeq.current === seq) setSingleJob(null);
          }, 1800);
        } catch (e) {
          const elapsedMs = Date.now() - startedAt;
          if (singleJobSeq.current !== seq) return;
          if (isCancelled(e)) {
            onFailure?.(e.kind === "timeout" ? "解析超时" : "已中断解析");
            setSingleJob((prev) =>
              prev ? { ...prev, finished: { ok: false, elapsedMs, cancelled: e.kind } } : prev,
            );
            if (e.kind === "timeout") {
              notifyServerCancel([jobId]);
              setInputError(
                `解析超过 ${PARSE_TIMEOUT_MS / 1000} 秒还没成功，已自动取消，不再一直试。可以重新解析再试一次，或换条链接。`,
              );
              showToast("解析超时，已自动取消。可以重新解析。");
            } else {
              showToast("已中断解析，不再等这条了。");
            }
            invalidate();
            // 中断/超时浮层留一会儿给「重新解析」，过后自己收起恢复界面
            setTimeout(() => {
              if (singleJobSeq.current === seq) setSingleJob(null);
            }, 6000);
            return;
          }
          onFailure?.("解析请求没发出去，检查网络再试");
          setInputError("解析请求没发出去，检查网络再试。");
          setSingleJob((prev) =>
            prev ? { ...prev, finished: { ok: false, elapsedMs } } : prev,
          );
          setTimeout(() => {
            if (singleJobSeq.current === seq) setSingleJob(null);
          }, 1800);
        }
      })();
    },
    [invalidate, showToast],
  );

  // 回前台检测剪贴板：新链接自动进待解析队列（安卓只能读当前一条，
  // 读不到输入法历史，所以靠多次回前台收集）；同内容不重复处理。
  const peekClipboard = useCallback(async () => {
    try {
      const text = hasAndroid ? clipboardText() : await navigator.clipboard.readText();
      const links = dedupeLinks(extractLinks(text));
      setClipLinks(links);
      const key = links.join("\n");
      if (!links.length || key === lastClipRef.current) return;
      lastClipRef.current = key;
      try {
        localStorage.setItem("shidai-last-clip", key);
      } catch {
        /* ignore */
      }
      const merged = mergeQueue(queueRef.current, links, historyKeysRef.current);
      if (merged.added.length) {
        setQueue(merged.queue);
        showToast(
          merged.queue.length > 1
            ? `已收集 ${merged.added.length} 条，队列共 ${merged.queue.length} 条，攒够点「一起解析（逐条）」。`
            : "已收集 1 条到待解析队列，再复制下一条回来继续收集，或直接解析这一条。",
        );
      }
    } catch {
      /* no permission yet */
    }
  }, [showToast]);

  const remindQueue = useCallback(() => {
    const q = queueRef.current;
    if (!q.length || queueSessionRef.current) return;
    const key = q.map((i) => i.url).join("\n");
    const now = Date.now();
    try {
      const last = JSON.parse(localStorage.getItem("shidai-queue-remind") ?? "null") as
        | { key: string; at: number }
        | null;
      if (!shouldRemindQueue(q.map((i) => i.url), last, now)) return;
      localStorage.setItem("shidai-queue-remind", JSON.stringify({ key, at: now }));
    } catch {
      /* ignore */
    }
    showToast(`还有 ${q.length} 条链接没解析，别忘了——主页顶部就能立即解析。`);
  }, [showToast]);

  useEffect(() => {
    peekClipboard();
    remindQueue();
    const onFocus = () => {
      peekClipboard();
      remindQueue();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        peekClipboard();
        remindQueue();
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [peekClipboard, remindQueue]);

  const clipKey = clipLinks.join("\n");
  // 剪贴板去重：已在历史里的同一作品不再提示「解析它」
  const historyItems = historyQuery.data?.items ?? [];
  const clipNewLinks = dedupeLinks(clipLinks).filter(
    (u) => !historyItems.some((h) => historyDedupeKey(h) === linkDedupeKey(u) || h.url === u),
  );
  historyKeysRef.current = new Set(historyItems.map((h) => historyDedupeKey(h)));
  // 已解析过的链接静默忽略：主页不显示任何横幅；
  // 新链接已自动进待解析队列，靠队列卡与待解析提醒呈现。
  // 详情页新链接提示：复制了新链接回应用，停在详情页也能一键去解析；
  // 已解析过的（clipNewLinks 已过滤历史）与当前作品相同的都不弹，忽略后同内容不再弹。
  const detailKey = detail ? historyDedupeKey({ url: detail.sourceUrl, result: detail }) : "";
  const detailNewLinks = clipNewLinks.filter((u) => linkDedupeKey(u) !== detailKey);
  const showDetailClipPrompt =
    !!detail && detailNewLinks.length > 0 && clipKey !== clipDismissed && !singleParsing;

  async function pasteFromClipboard() {
    try {
      const text = hasAndroid ? clipboardText() : await navigator.clipboard.readText();
      if (text.trim()) {
        setInput(text);
        setInputError("");
      } else {
        setInputError("剪贴板是空的，先去复制一条分享链接。");
      }
    } catch {
      setInputError("没读到剪贴板，长按输入框手动粘贴也行。");
    }
  }

  /** 中断批量解析：正在解析的和还没轮到的都停下，已完成的保留。 */
  const interruptBatchParse = useCallback(() => {
    notifyServerCancel([...batchJobIdsRef.current.values()]);
    batchControlRef.current?.cancel();
    showToast("已中断批量解析，剩余的都不再试了。");
  }, [showToast]);

  const runBatchParse = useCallback(
    async (items: BatchItem[], onItemDone?: (url: string) => void) => {
      // 上一批还在跑就先停掉，避免两批结果串台
      if (batchControlRef.current && !batchControlRef.current.cancelled) {
        notifyServerCancel([...batchJobIdsRef.current.values()]);
        batchControlRef.current.cancel();
      }
      const seq = ++batchRunSeq.current;
      const control = createJobControl();
      batchControlRef.current = control;
      batchJobIdsRef.current = new Map();
      const isCurrent = () => batchRunSeq.current === seq;
      const patchBatch = (fn: (prev: BatchItem[]) => BatchItem[]) => {
        if (isCurrent()) setBatch(fn);
      };
      setBatchBusy(true);
      const queue = items.filter((i) => i.selected && i.status !== "done");
      const queuedUrls = new Set(queue.map((i) => i.url));
      patchBatch((prev) =>
        prev.map((b) =>
          queuedUrls.has(b.url)
            ? { ...b, status: "pending", startedAt: null, elapsedMs: null, cancelKind: null }
            : b,
        ),
      );
      let cursor = 0;
      const worker = async () => {
        while (cursor < queue.length) {
          if (control.cancelled) break;
          const item = queue[cursor++];
          if (!item) break;
          const startedAt = Date.now();
          const jobId = newJobId();
          batchJobIdsRef.current.set(item.url, jobId);
          patchBatch((prev) =>
            prev.map((b) =>
              b.url === item.url
                ? { ...b, status: "parsing", startedAt, elapsedMs: null, cancelKind: null }
                : b,
            ),
          );
          try {
            // 每条最多等 75 秒：超时自动取消这一条，继续下一条，不一直试
            const data = await control.run(
              api.parseOne({ url: item.url, jobId }),
              PARSE_TIMEOUT_MS,
            );
            const elapsedMs = Date.now() - startedAt;
            recordParseDuration(data.result.platform, elapsedMs);
            setSessionCount((c) => c + 1);
            if (data.result.ok) onItemDone?.(item.url);
            patchBatch((prev) =>
              prev.map((b) =>
                b.url === item.url
                  ? {
                      ...b,
                      status: data.result.ok ? "done" : "error",
                      result: data.result,
                      platform: data.result.platform,
                      elapsedMs,
                      cancelKind: null,
                    }
                  : b,
              ),
            );
          } catch (e) {
            const elapsedMs = Date.now() - startedAt;
            if (isCancelled(e)) {
              if (e.kind === "timeout") notifyServerCancel([jobId]);
              patchBatch((prev) =>
                prev.map((b) =>
                  b.url === item.url
                    ? { ...b, status: "cancelled", elapsedMs, cancelKind: e.kind }
                    : b,
                ),
              );
              if (e.kind === "user") break;
              continue;
            }
            patchBatch((prev) =>
              prev.map((b) =>
                b.url === item.url ? { ...b, status: "error", elapsedMs, cancelKind: null } : b,
              ),
            );
          } finally {
            batchJobIdsRef.current.delete(item.url);
          }
        }
      };
      // 最多同时 3 条，逐条进行
      await Promise.all([worker(), worker(), worker()]);
      if (control.cancelled) {
        // 还没轮到的也标成已中断，界面立刻恢复
        patchBatch((prev) =>
          prev.map((b) =>
            queuedUrls.has(b.url) && (b.status === "pending" || b.status === "parsing")
              ? {
                  ...b,
                  status: "cancelled",
                  cancelKind: "user" as const,
                  elapsedMs: b.startedAt !== null ? Date.now() - b.startedAt : 0,
                }
              : b,
          ),
        );
      }
      if (isCurrent()) {
        setBatchBusy(false);
        invalidate();
      }
    },
    [invalidate],
  );

  function startParse(text: string) {
    const links = dedupeLinks(extractLinks(text));
    if (!links.length) {
      setInputError("没识别到链接。把分享口令整段粘进来就行，链接藏在里面也能分解出来。");
      return;
    }
    setInputError("");
    if (links.length === 1) {
      const only = links[0];
      if (only) startSingleParse(only);
      return;
    }
    const items: BatchItem[] = links.map((url) => ({
      url,
      platform: platformOfUrl(url),
      selected: true,
      status: "pending",
      result: null,
      startedAt: null,
      elapsedMs: null,
      cancelKind: null,
    }));
    setBatch(items);
    setTab("batch");
    runBatchParse(items);
  }

  /** 取消后台预解析（清空队列/移除该条/会话结束时调用）。 */
  function cancelPrefetch(url?: string) {
    const entry = prefetchRef.current;
    if (!entry || (url && entry.url !== url)) return;
    if (entry.status === "parsing") {
      notifyServerCancel([entry.jobId]);
      entry.control.cancel();
    }
    prefetchRef.current = null;
    setPrefetchUi(null);
  }

  /** 后台预解析队列下一条：一次只跑一条，已有缓存/正在跑/已失败都不重复启动。 */
  function startPrefetch(url: string) {
    if (prefetchAction(prefetchRef.current, url) !== "start") return; // 一次一条，不并发、不重复
    const control = createJobControl();
    const jobId = newJobId();
    const startedAt = Date.now();
    const entry: PrefetchEntry = {
      url,
      status: "parsing",
      result: null,
      reason: "",
      jobId,
      control,
      promise: Promise.resolve(null as unknown as PrefetchEntry),
    };
    entry.promise = (async (): Promise<PrefetchEntry> => {
      try {
        const data = await control.run(api.parseOne({ url, jobId }), PARSE_TIMEOUT_MS);
        recordParseDuration(data.result.platform, Date.now() - startedAt);
        entry.result = data.result;
        entry.status = data.result.ok ? "done" : "failed";
        entry.reason = data.result.ok ? "" : data.result.error || "没解析出来";
        if (data.result.ok) setSessionCount((c) => c + 1);
      } catch (e) {
        entry.status = "failed";
        entry.reason = isCancelled(e)
          ? e.kind === "timeout"
            ? "解析超时"
            : "已取消预解析"
          : "解析请求没发出去，检查网络再试";
        if (isCancelled(e) && e.kind === "timeout") notifyServerCancel([jobId]);
      }
      if (prefetchRef.current === entry) {
        setPrefetchUi({ url, status: entry.status });
        invalidate();
      }
      return entry;
    })();
    prefetchRef.current = entry;
    setPrefetchUi({ url, status: "parsing" });
  }

  /** 把预解析结果套用到当前会话条目：成功出队直接开详情，失败标记留队。 */
  function applyPrefetched(entry: PrefetchEntry) {
    prefetchRef.current = null;
    setPrefetchUi(null);
    if (entry.result?.ok) {
      setQueue((prev) => prev.filter((q) => q.url !== entry.url));
      setQueueSession((prev) =>
        prev && prev.currentUrl === entry.url ? { ...prev, failed: false } : prev,
      );
      setDetail(entry.result);
    } else if (entry.result) {
      setQueue((prev) =>
        prev.map((q) => (q.url === entry.url ? { ...q, failed: entry.reason } : q)),
      );
      setQueueSession((prev) =>
        prev && prev.currentUrl === entry.url ? { ...prev, failed: true } : prev,
      );
      setDetail(entry.result);
    } else {
      setQueue((prev) =>
        prev.map((q) => (q.url === entry.url ? { ...q, failed: entry.reason } : q)),
      );
      setQueueSession((prev) =>
        prev && prev.currentUrl === entry.url ? { ...prev, failed: true } : prev,
      );
      setDetail(null);
      showToast(`下一条预解析失败：${entry.reason}。可以重试这一条。`);
    }
  }

  // 当前条详情打开后，后台自动预解析下一条；当前条还在解析时不并发。
  useEffect(() => {
    if (!detail || singleParsing) return;
    const session = queueSessionRef.current;
    const nextUrl = session?.pending[0];
    if (session && nextUrl) startPrefetch(nextUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail, queueSession, singleParsing]);

  /** 队列逐条流程：1 条直接解析；多条一条一条来——解析第 1 条进详情，
   * 下载完点「处理下一条」再解析下一条。成功出队，失败标记留队可重试/跳过。 */
  function parseQueueItem(url: string) {
    const cached = prefetchRef.current;
    if (cached && cached.url === url && cached.status === "done") {
      applyPrefetched(cached);
      return;
    }
    if (cached && cached.url === url && cached.status === "parsing") {
      void waitPrefetch(cached);
      return;
    }
    if (cached && cached.url === url && cached.status === "failed") cancelPrefetch(url);
    if (cached && cached.url !== url) cancelPrefetch();
    startSingleParse(url, {
      onSuccess: () => {
        setQueue((prev) => prev.filter((q) => q.url !== url));
        setQueueSession((prev) =>
          prev && prev.currentUrl === url ? { ...prev, failed: false } : prev,
        );
      },
      onFailure: (reason) => {
        setQueue((prev) => prev.map((q) => (q.url === url ? { ...q, failed: reason } : q)));
        setQueueSession((prev) =>
          prev && prev.currentUrl === url ? { ...prev, failed: true } : prev,
        );
      },
    });
  }

  function parseQueue() {
    const urls = queueRef.current.map((q) => q.url);
    if (!urls.length) return;
    setInputError("");
    setTab("home");
    if (urls.length === 1) {
      setQueueSession(null);
      parseQueueItem(urls[0]!);
      return;
    }
    const session = startQueueSession(urls);
    setQueueSession(session);
    if (session) parseQueueItem(session.currentUrl);
  }

  /** 处理下一条 / 跳过当前条：有下一条就关详情解析它，没有就收尾回主页。 */
  function advanceQueue() {
    const session = queueSessionRef.current;
    if (!session) return;
    const next = advanceQueueSession(session);
    if (!next) {
      cancelPrefetch();
      setDetail(null);
      setQueueSession(null);
      setTab("home");
      const left = queueRef.current.length;
      showToast(
        left > 0
          ? `这一轮处理完了，队列里还剩 ${left} 条（失败或跳过的），可以重试或清空。`
          : "队列全部处理完，清空啦。",
      );
      return;
    }
    setQueueSession(next);
    const cached = prefetchRef.current;
    if (cached && cached.url === next.currentUrl && cached.status !== "parsing") {
      // 下一条已预解析好（或已失败）：直接打开/标记，不等、不重解析
      const wasDone = cached.status === "done";
      applyPrefetched(cached);
      if (wasDone) showToast("下一条已解析好，直接打开啦。");
      return;
    }
    setDetail(null);
    parseQueueItem(next.currentUrl);
  }

  /** 点下一条时预解析还没跑完：显示解析进度等它，跑完直接打开；可中断。 */
  async function waitPrefetch(entry: PrefetchEntry) {
    const seq = ++singleJobSeq.current;
    singleControlRef.current = entry.control;
    singleJobIdRef.current = entry.jobId;
    setSingleJob({ url: entry.url, platform: platformOfUrl(entry.url), startedAt: Date.now(), finished: null });
    const done = await entry.promise;
    if (singleJobSeq.current !== seq) return;
    setSingleJob(null);
    if (queueSessionRef.current?.currentUrl !== entry.url) return;
    applyPrefetched(done);
  }

  /** 当前条解析失败时重试这一条。 */
  function retryQueueItem() {
    const session = queueSessionRef.current;
    if (!session) return;
    setQueue((prev) =>
      prev.map((q) => (q.url === session.currentUrl ? { ...q, failed: undefined } : q)),
    );
    setQueueSession({ ...session, failed: false });
    if (prefetchRef.current?.url === session.currentUrl) cancelPrefetch(session.currentUrl);
    setDetail(null);
    parseQueueItem(session.currentUrl);
  }

  // 应用版：分享直达（抖音等 App 分享 -> 拾袋）+ 安卓返回键
  useEffect(() => {
    const w = window as unknown as {
      __onShareText?: (text: string) => void;
      __onBack?: () => boolean;
    };
    w.__onShareText = (text: string) => {
      if (!text) return;
      setTab("home");
      setInput(text);
      setDetail(null);
      startParse(text);
    };
    if (hasAndroid) {
      try {
        const queued = Android?.consumeShareText();
        if (queued) w.__onShareText(queued);
      } catch {
        /* ignore */
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const w = window as unknown as { __onBack?: () => boolean };
    w.__onBack = () => {
      if (confirm) {
        setConfirm(null);
        return true;
      }
      if (detail) {
        setDetail(null);
        return true;
      }
      if (tab !== "home") {
        setTab("home");
        return true;
      }
      return false;
    };
  });

  // 单条下载：应用内保存（Android 桥直连落盘），进度卡实时显示，
  // 成功/失败都明说；全部失败才在卡里亮直链供长按保存，绝不跳 CDN 播放页。
  const guardedDownload = useCallback(
    (url: string, filename: string, label: string) => {
      const doIt = async () => {
        if (dlNoticeTimer.current) clearTimeout(dlNoticeTimer.current);
        setDlNotice({ label, state: "working", pct: null, detail: "正在下载…" });
        const outcome = await downloadUrl(url, filename, (p) =>
          setDlNotice({ label, state: "working", pct: p.pct, detail: p.detail }),
        );
        if (outcome.state === "saved") {
          setDlNotice({
            label,
            state: "saved",
            pct: 100,
            detail: `已保存到手机（${fmtBytes(outcome.size ?? 0)}）：${outcome.filename ?? filename}`,
          });
          dlNoticeTimer.current = setTimeout(() => setDlNotice(null), 5000);
        } else {
          setDlNotice({
            label,
            state: "failed",
            pct: null,
            detail: `${outcome.error ?? "下载失败"}。最后的办法：点下面直链打开后长按选「保存」。`,
            directUrl: outcome.directUrl,
          });
        }
      };
      if (settings.wifiOnly && onCellular()) {
        setConfirm({
          title: "现在是移动网络",
          body: "你开了「仅 WiFi 下载」。现在下载会走流量，确定要下吗？",
          confirmLabel: "用流量下载",
          action: doIt,
        });
      } else {
        doIt();
      }
    },
    [settings.wifiOnly],
  );

  async function copyText(text: string, label: string) {
    try {
      if (copyViaBridge(text)) {
        showToast(`${label}已复制。`);
        return;
      }
      await navigator.clipboard.writeText(text);
      showToast(`${label}已复制。`);
    } catch {
      showToast("复制失败，长按文字手动复制吧。");
    }
  }

  const tabs: Array<{ id: Tab; label: string; icon: LucideIcon }> = [
    { id: "home", label: "首页", icon: Home },
    { id: "batch", label: "批量", icon: Layers },
    { id: "tools", label: "工具箱", icon: Wrench },
    { id: "settings", label: "设置", icon: SettingsIcon },
  ];

  return (
    <div className="bg-[var(--bg)] text-[var(--text)]">
      <main className="mx-auto w-full max-w-2xl px-4 pb-44 pt-4">
        {queueSession && !detail && !singleParsing && (
          <section aria-label="队列进度" className="mb-3 rounded-3xl border-2 border-[var(--ink)] bg-[var(--theme-soft)] p-4 shadow-[5px_5px_0_var(--theme)]">
            <p className="text-sm font-extrabold">
              队列 {queueSession.index}/{queueSession.total}
              {queueSession.pending.length > 0 ? `，还有 ${queueSession.pending.length} 条待处理` : "，这是最后一条"}
              {queueSession.failed && <span className="text-[var(--danger)]"> · 当前条解析失败</span>}
              {prefetchUi && prefetchUi.url === queueSession.pending[0] && (
                <span>
                  {prefetchUi.status === "done"
                    ? " · 下一条已解析好"
                    : prefetchUi.status === "parsing"
                      ? " · 下一条后台解析中"
                      : " · 下一条预解析失败，可重试"}
                </span>
              )}
            </p>
            <div className="mt-3 flex gap-2">
              {queueSession.failed && (
                <button type="button" onClick={retryQueueItem} className="flex-1 rounded-full bg-[var(--ink)] px-4 py-3 font-extrabold text-white">
                  重试这一条
                </button>
              )}
              <button type="button" onClick={advanceQueue} className="flex-1 rounded-full border-2 border-[var(--ink)] bg-white px-4 py-3 font-bold">
                {queueSession.pending.length > 0 ? (queueSession.failed ? "跳过，处理下一条" : "处理下一条") : "完成，回主页"}
              </button>
            </div>
          </section>
        )}
        {tab === "home" && (
          <HomeTab
            input={input}
            setInput={setInput}
            inputError={inputError}
            parsing={singleParsing}
            onPaste={pasteFromClipboard}
            onParse={() => startParse(input)}
            queue={queue}
            onParseQueue={parseQueue}
            onRemoveQueue={(url) => {
              cancelPrefetch(url);
              setQueue((prev) => prev.filter((q) => q.url !== url));
            }}
            onClearQueue={() => {
              cancelPrefetch();
              setQueue([]);
            }}
            history={historyQuery.data?.items ?? []}
            historyLoading={historyQuery.isPending}
            onOpenHistory={(item) => setDetail(item.result)}
            onReparse={(item) => startSingleParse(item.url)}
            onDeleteHistory={(item) =>
              setConfirm({
                title: "删除这条历史？",
                body: `「${(item.title || item.url).slice(0, 60)}」会从历史里删掉，解析结果也一起没了，删了找不回来。累计解析次数不受影响。`,
                confirmLabel: "删除这条",
                action: async () => {
                  await api.deleteHistory({ id: item.id });
                  invalidate();
                  showToast("这条历史已删除。");
                },
              })
            }
            onClearHistory={() =>
              setConfirm({
                title: "清空全部历史？",
                body: "所有解析记录都会删掉，删了找不回来。统计数字不受影响。",
                confirmLabel: "清空历史",
                action: async () => {
                  await api.clearHistory({});
                  invalidate();
                  showToast("历史已清空。");
                },
              })
            }
          />
        )}

        {tab === "batch" && (
          <BatchTab
            items={batch}
            busy={batchBusy}
            onToggle={(url) =>
              setBatch((prev) => prev.map((b) => (b.url === url ? { ...b, selected: !b.selected } : b)))
            }
            onSelectAll={(v) => setBatch((prev) => prev.map((b) => ({ ...b, selected: v })))}
            onParseSelected={() => runBatchParse(batch)}
            onInterrupt={interruptBatchParse}
            onOpen={(r) => setDetail(r)}
            onGoHome={() => setTab("home")}
            guardedDownload={guardedDownload}
            showToast={showToast}
            wifiOnly={settings.wifiOnly}
            setConfirm={setConfirm}
          />
        )}

        {tab === "tools" && <Toolbox />}

        {tab === "settings" && (
          <SettingsTab
            settings={settings}
            themeColor={themeColor}
            onPickTheme={pickThemeColor}
            onChange={async (next) => {
              await api.updateSettings({ ...next, themeColor: themeColorRef.current });
              invalidate();
            }}
            showToast={showToast}
            onClearAll={() =>
              setConfirm({
                title: "清空拾袋的全部数据？",
                body: "历史记录、解析统计、设置开关和主题色都会恢复成刚装好的样子（默认蓝色），删了找不回来。",
                confirmLabel: "全部清空",
                action: async () => {
                  await api.clearAllData({});
                  setBatch([]);
                  themeTouchedRef.current = true;
                  setThemeColor(DEFAULT_THEME_COLOR);
                  invalidate();
                  showToast("已清空，拾袋像新的一样。");
                },
              })
            }
          />
        )}
      </main>

      {detail && (
        <DetailSheet
          result={detail}
          sessionCount={sessionCount}
          todayCount={stats.today}
          totalCount={stats.total}
          onClose={() => setDetail(null)}
          onReparse={() => startSingleParse(detail.sourceUrl)}
          reparsing={singleParsing}
          guardedDownload={guardedDownload}
          copyText={copyText}
          wifiOnly={settings.wifiOnly}
          showComments={settings.showComments !== false}
          onToggleComments={async (v) => {
            await api.updateSettings({ ...settingsRef.current, showComments: v, themeColor: themeColorRef.current });
            invalidate();
          }}
          setConfirm={setConfirm}
          showToast={showToast}
          queueBar={
            queueSession
              ? {
                  index: queueSession.index,
                  total: queueSession.total,
                  remaining: queueSession.pending.length,
                  failed: queueSession.failed,
                  nextStatus:
                    prefetchUi && prefetchUi.url === queueSession.pending[0]
                      ? prefetchUi.status
                      : null,
                  onNext: advanceQueue,
                  onRetry: retryQueueItem,
                }
              : null
          }
        />
      )}

      {showDetailClipPrompt && (
        <div className="fixed inset-x-0 top-0 z-50 px-4 pt-safe" role="alertdialog" aria-label="检测到新链接">
          <div className="mx-auto mt-3 flex w-full max-w-2xl items-center gap-3 rounded-3xl border-2 border-[var(--ink)] bg-[var(--theme-soft)] p-4 shadow-[5px_5px_0_var(--theme)]">
            <p className="min-w-0 flex-1 text-sm font-bold">
              检测到新链接{detailNewLinks.length > 1 ? `（${detailNewLinks.length} 条）` : `（${platformOfUrl(detailNewLinks[0] ?? "")}）`}，已加入待解析队列（共 {queue.length} 条），是否现在逐条解析？
            </p>
            <button
              type="button"
              onClick={() => {
                setClipDismissed(clipKey);
                setDetail(null);
                setTab("home");
                parseQueue();
              }}
              className="shrink-0 whitespace-nowrap rounded-2xl bg-[var(--ink)] px-5 py-3 font-bold text-white"
            >
              现在解析
            </button>
            <button
              type="button"
              onClick={() => setClipDismissed(clipKey)}
              className="shrink-0 whitespace-nowrap rounded-2xl border-2 border-[var(--ink)] bg-white px-4 py-3 font-bold text-[var(--ink)]"
            >
              忽略
            </button>
          </div>
        </div>
      )}

      {confirm && (
        <ConfirmModal
          title={confirm.title}
          body={confirm.body}
          confirmLabel={confirm.confirmLabel}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const action = confirm.action;
            setConfirm(null);
            action();
          }}
        />
      )}

      {singleJob && (
        <div className="fixed inset-x-0 bottom-24 z-50 px-4 pb-safe">
          <div className="mx-auto w-full max-w-2xl rounded-3xl border-2 border-[var(--ink)] bg-white p-4 shadow-xl">
            <p className="flex items-center gap-2 text-sm font-extrabold">
              <span className="rounded-full bg-[var(--theme)] px-2 py-0.5 text-xs">{singleJob.platform}</span>
              {singleJob.finished
                ? singleJob.finished.cancelled === "timeout"
                  ? "超时已自动取消"
                  : singleJob.finished.cancelled === "user"
                    ? "已中断解析"
                    : singleJob.finished.ok
                      ? "拾进袋里啦"
                      : "这条没解析出来"
                : "正在解析"}
              <span className="ml-auto text-xs font-normal text-[var(--dim)]">
                进度按该平台以往耗时估算
              </span>
            </p>
            <div className="mt-2">
              <ParseProgress
                platform={singleJob.platform}
                startedAt={singleJob.startedAt}
                finished={singleJob.finished}
              />
            </div>
            {!singleJob.finished && (
              <button
                type="button"
                onClick={interruptSingleParse}
                className="mt-3 flex w-full items-center justify-center gap-2 rounded-full border-2 border-[var(--danger)] bg-white px-4 py-3 text-base font-extrabold text-[var(--danger)] active:bg-red-50"
              >
                <X size={18} aria-hidden /> 中断解析
              </button>
            )}
            {singleJob.finished?.cancelled && (
              <div className="mt-3 flex gap-3">
                <button
                  type="button"
                  onClick={() => startSingleParse(singleJob.url)}
                  className="flex flex-1 items-center justify-center gap-2 rounded-full bg-[var(--ink)] px-4 py-3 font-extrabold text-white"
                >
                  <RefreshCw size={16} aria-hidden /> 重新解析
                </button>
                <button
                  type="button"
                  onClick={() => {
                    singleJobSeq.current++;
                    setSingleJob(null);
                  }}
                  className="rounded-full border-2 border-[var(--ink)] bg-white px-5 py-3 font-bold"
                >
                  关闭
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {dlNotice && (
        <div className="fixed inset-x-0 bottom-24 z-[60] px-4 pb-safe" role="status" aria-live="polite">
          <div className="mx-auto w-full max-w-2xl rounded-3xl border-2 border-[var(--ink)] bg-white p-4 shadow-xl">
            <p className="flex items-center gap-2 text-sm font-extrabold">
              {dlNotice.state === "working" && <RefreshCw size={15} className="shrink-0 animate-spin" aria-hidden />}
              {dlNotice.state === "saved" && <Check size={16} className="shrink-0 text-[var(--success)]" aria-hidden />}
              {dlNotice.state === "failed" && <X size={16} className="shrink-0 text-[var(--danger)]" aria-hidden />}
              <span className="min-w-0 flex-1 truncate">
                {dlNotice.state === "working"
                  ? `正在下载${dlNotice.label}`
                  : dlNotice.state === "saved"
                    ? `${dlNotice.label}下载完成`
                    : `${dlNotice.label}没下成`}
              </span>
              {dlNotice.state === "working" && dlNotice.pct !== null && (
                <span className="shrink-0 text-[var(--dim)]">{dlNotice.pct}%</span>
              )}
              {dlNotice.state !== "working" && (
                <button
                  type="button"
                  aria-label="关闭下载提示"
                  onClick={() => setDlNotice(null)}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border-2 border-[var(--ink)]"
                >
                  <X size={15} aria-hidden />
                </button>
              )}
            </p>
            {dlNotice.state === "working" && (
              <span className="mt-2 block h-2 overflow-hidden rounded-full bg-[var(--theme-soft)]">
                <span
                  className={`block h-full rounded-full bg-[var(--theme-deep)] transition-all ${dlNotice.pct === null ? "w-1/3 animate-pulse" : ""}`}
                  style={dlNotice.pct !== null ? { width: `${dlNotice.pct}%` } : undefined}
                />
              </span>
            )}
            <p className="mt-1.5 break-all text-sm leading-relaxed text-[var(--dim)]">{dlNotice.detail}</p>
            {dlNotice.state === "failed" && dlNotice.directUrl && (
              <a
                href={dlNotice.directUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-2 inline-flex items-center gap-1 rounded-full bg-[var(--theme)] px-4 py-2 text-sm font-bold text-[var(--ink)]"
              >
                <Download size={14} aria-hidden /> 打开直链（长按保存）
              </a>
            )}
          </div>
        </div>
      )}

      {toast && (
        <div
          role="status"
          className={`fixed inset-x-0 z-40 flex justify-center px-4 ${singleJob ? "bottom-60" : "bottom-24"}`}
        >
          <p className="max-w-md rounded-full bg-[var(--ink)] px-5 py-3 text-center text-sm font-semibold text-white shadow-lg">
            {toast}
          </p>
        </div>
      )}

      <nav aria-label="主导航" className="fixed inset-x-0 bottom-0 z-30 border-t-2 border-[var(--ink)] bg-white pb-safe">
        <div className="mx-auto grid max-w-2xl grid-cols-4">
          {tabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-current={tab === id ? "page" : undefined}
              onClick={() => setTab(id)}
              className={`flex flex-col items-center gap-0.5 py-2.5 text-xs font-bold transition-colors duration-200 ${
                tab === id ? "text-[var(--ink)]" : "text-[var(--dim)]"
              }`}
            >
              <span className={`relative rounded-full px-4 py-1 transition-all duration-200 ${tab === id ? "scale-110 bg-[var(--theme)]" : "scale-100"}`}>
                <Icon size={20} aria-hidden />
                {id === "home" && queue.length > 0 && (
                  <span
                    aria-label={`有 ${queue.length} 条链接待解析`}
                    className="absolute -right-1 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full border-2 border-white bg-[var(--danger)] px-1 text-[11px] font-extrabold leading-none text-white"
                  >
                    {queue.length}
                  </span>
                )}
              </span>
              {label}
              {id === "batch" && batch.length > 0 && <span className="sr-only">（{batch.length} 条）</span>}
            </button>
          ))}
        </div>
      </nav>
    </div>
  );
}

// ---------- 首页 ----------

function HomeTab(props: {
  input: string;
  setInput: (v: string) => void;
  inputError: string;
  parsing: boolean;
  onPaste: () => void;
  onParse: () => void;
  queue: QueueItem[];
  onParseQueue: () => void;
  onRemoveQueue: (url: string) => void;
  onClearQueue: () => void;
  history: HistoryItem[];
  historyLoading: boolean;
  onOpenHistory: (item: HistoryItem) => void;
  onReparse: (item: HistoryItem) => void;
  onDeleteHistory: (item: HistoryItem) => void;
  onClearHistory: () => void;
}) {
  const inputLinks = dedupeLinks(extractLinks(props.input));
  const inputPlatforms = [...new Set(inputLinks.map((u) => platformOfUrl(u)))];

  return (
    <div>
      <header className="flex items-center gap-3 py-2">
        <img
          src="./icon.png"
          alt=""
          aria-hidden
          className="h-12 w-12 shrink-0 rounded-2xl border-2 border-[var(--ink)] object-cover"
        />
        <div>
          <h1 className="text-3xl font-extrabold leading-none">拾袋</h1>
          <p className="mt-1 text-sm text-[var(--dim)]">好东西，拾进袋里</p>
        </div>
      </header>

      {props.queue.length > 0 && (
        <section aria-label="待解析提醒" className="mt-4 flex items-center gap-3 rounded-[28px] border-2 border-[var(--ink)] bg-[var(--theme)] p-4 shadow-[5px_5px_0_var(--ink)]">
          <p className="min-w-0 flex-1 text-base font-extrabold text-[var(--ink)]">
            还有 {props.queue.length} 条链接没解析
            <span className="block text-xs font-semibold opacity-80">别忘了，点右边立刻开始{props.queue.length > 1 ? "逐条" : ""}解析。</span>
          </p>
          <button
            type="button"
            onClick={props.onParseQueue}
            disabled={props.parsing}
            className="shrink-0 whitespace-nowrap rounded-full bg-[var(--ink)] px-5 py-3 font-extrabold text-white disabled:opacity-35"
          >
            立即解析
          </button>
        </section>
      )}

      <section className="mt-4 rounded-[28px] border-2 border-[var(--ink)] bg-white p-4 shadow-[5px_5px_0_var(--theme)]">
        <div className="flex items-center justify-between gap-2 px-1">
          <label htmlFor="paste-box" className="text-sm font-extrabold">
            分享口令 / 链接
          </label>
          <span
            aria-live="polite"
            className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-bold ${
              inputLinks.length
                ? "bg-[var(--theme)] text-[var(--ink)]"
                : "bg-[var(--theme-soft)] text-[var(--dim)]"
            }`}
          >
            {inputLinks.length
              ? `已识别 ${inputLinks.length} 条 · ${inputPlatforms.join("、")}`
              : props.input.trim()
                ? "还没识别到链接"
                : "整段粘贴就行"}
          </span>
        </div>
        <div className="relative mt-2.5 rounded-[22px] border-2 border-[var(--ink)] bg-[var(--theme-soft)] transition-colors focus-within:bg-white focus-within:shadow-[4px_4px_0_var(--theme)]">
          <textarea
            id="paste-box"
            value={props.input}
            onChange={(e) => props.setInput(e.target.value)}
            rows={4}
            placeholder={"把分享口令整段粘到这里…\n比如抖音/TikTok 的分享文本，链接藏在里面也能分解出来；多条一起粘会自动去批量。"}
            className="w-full resize-none rounded-[20px] bg-transparent px-4 pb-8 pt-3.5 text-base leading-relaxed text-[var(--text)] outline-none placeholder:text-[var(--dim)]"
          />
          <span className="pointer-events-none absolute bottom-2.5 left-4 text-xs text-[var(--dim)]">
            {props.input.length} 字{inputLinks.length ? ` · ${inputLinks.length} 条链接` : ""}
          </span>
          {props.input && (
            <button
              type="button"
              aria-label="清空输入框"
              onClick={() => props.setInput("")}
              className="absolute bottom-1.5 right-2 flex h-8 w-8 items-center justify-center rounded-full border-2 border-[var(--ink)] bg-white text-[var(--ink)]"
            >
              <X size={15} aria-hidden />
            </button>
          )}
        </div>
        {inputLinks.length > 0 && (
          <ul aria-label="已识别的链接" className="mt-2.5 flex flex-col gap-1.5">
            {inputLinks.slice(0, 5).map((u) => (
              <li
                key={u}
                className="flex min-w-0 items-center gap-2 rounded-full bg-[var(--theme-soft)] py-1 pl-1 pr-3 text-xs"
              >
                <span className="shrink-0 rounded-full bg-[var(--theme)] px-2 py-0.5 font-extrabold text-[var(--ink)]">
                  {platformOfUrl(u)}
                </span>
                <span className="min-w-0 truncate font-semibold text-[var(--ink)]">{u}</span>
              </li>
            ))}
            {inputLinks.length > 5 && (
              <li className="px-2 text-xs font-semibold text-[var(--dim)]">
                还有 {inputLinks.length - 5} 条，解析时一起分解
              </li>
            )}
          </ul>
        )}
        {props.inputError && (
          <p role="alert" className="mt-2 px-1 text-sm font-semibold text-[var(--danger)]">
            {props.inputError}
          </p>
        )}
        <div className="mt-3 flex gap-3">
          <button
            type="button"
            onClick={props.onPaste}
            className="flex items-center gap-1.5 rounded-full border-2 border-[var(--ink)] bg-white px-6 py-3.5 text-base font-bold text-[var(--ink)] active:bg-[var(--theme-soft)]"
          >
            <Clipboard size={18} aria-hidden /> 粘贴
          </button>
          <button
            type="button"
            onClick={props.onParse}
            disabled={props.parsing || inputLinks.length === 0}
            className="flex-1 rounded-full bg-[var(--ink)] px-6 py-3.5 text-base font-extrabold text-white shadow-[4px_4px_0_var(--theme)] transition-opacity disabled:opacity-35 disabled:shadow-none"
          >
            {props.parsing
              ? "解析中…"
              : inputLinks.length > 1
                ? `批量解析 ${inputLinks.length} 条`
                : inputLinks.length === 1
                  ? `解析这条${inputPlatforms[0] ?? ""}链接`
                  : "解析"}
          </button>
        </div>
        <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
          国内：抖音、快手、小红书、B站、微博、知乎、网易云等；国外：X、TikTok、YouTube、Facebook、Instagram、Threads、Reddit、Pinterest、Vimeo、Twitch 片段等。整段分享文本粘进来自动分解识别，不用选平台。解析超过 75 秒还没成功会自动取消，不一直试；解析中也可以点「中断解析」立刻停下。只抓公开页面，不碰你的账号和 Cookie；登录墙/地区限制会如实说明。
        </p>
      </section>


      {props.queue.length > 0 && (
        <section aria-label="待解析队列" className="mt-3 rounded-3xl border-2 border-[var(--ink)] bg-white p-4 shadow-[5px_5px_0_var(--theme)]">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-lg font-extrabold">
              待解析队列
              <span className="ml-2 rounded-full bg-[var(--theme)] px-2 py-0.5 align-middle text-xs font-extrabold text-[var(--ink)]">
                {props.queue.length} 条
              </span>
            </h2>
            <button type="button" onClick={props.onClearQueue} className="shrink-0 text-sm font-bold text-[var(--dim)]">
              清空
            </button>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
            复制一条回拾袋就自动收集一条，再复制下一条回来继续收集；多条时逐条解析，下载完一条再处理下一条。系统只能读当前复制的这条、读不到输入法剪贴板历史，所以用收集的方式攒多条。
          </p>
          <ul className="mt-2.5 flex flex-col gap-1.5">
            {props.queue.map((q) => (
              <li key={q.key} className="flex min-w-0 items-center gap-2 rounded-full bg-[var(--theme-soft)] py-1 pl-1 pr-1.5 text-xs">
                <span className="shrink-0 rounded-full bg-[var(--theme)] px-2 py-0.5 font-extrabold text-[var(--ink)]">
                  {platformOfUrl(q.url)}
                </span>
                <span className="min-w-0 flex-1 truncate font-semibold text-[var(--ink)]">
                  {q.url}
                  {q.failed && <span className="ml-1.5 font-extrabold text-[var(--danger)]">解析失败：{q.failed}</span>}
                </span>
                <button
                  type="button"
                  aria-label={`从队列移除：${q.url}`}
                  onClick={() => props.onRemoveQueue(q.url)}
                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-white text-[var(--dim)]"
                >
                  <X size={13} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            onClick={props.onParseQueue}
            disabled={props.parsing}
            className="mt-3 w-full rounded-full bg-[var(--ink)] px-6 py-3.5 text-base font-extrabold text-white shadow-[4px_4px_0_var(--theme)] disabled:opacity-35 disabled:shadow-none"
          >
            {queueParseLabel(props.queue.length)}
          </button>
        </section>
      )}

      <div className="mt-7 flex items-end justify-between gap-2">
        <h2 className="text-xl font-extrabold">
          历史
          {props.history.length > 0 && (
            <span className="ml-2 rounded-full bg-[var(--theme)] px-2 py-0.5 align-middle text-xs font-extrabold text-[var(--ink)]">
              {props.history.length} 条
            </span>
          )}
        </h2>
        {props.history.length > 0 && (
          <div className="flex shrink-0 items-center gap-3">
            <span className="hidden text-sm text-[var(--dim)] min-[420px]:inline">点开重新解析</span>
            <button
              type="button"
              onClick={props.onClearHistory}
              className="flex items-center gap-1 rounded-full border-2 border-[var(--danger)] bg-white px-3 py-1.5 text-sm font-bold text-[var(--danger)]"
            >
              <Trash2 size={14} aria-hidden /> 全部清空
            </button>
          </div>
        )}
      </div>

      {props.historyLoading ? (
        <p className="mt-4 text-sm text-[var(--dim)]">正在翻袋子…</p>
      ) : props.history.length === 0 ? (
        <div className="mt-3 rounded-3xl border-2 border-[var(--ink)] bg-white px-4 py-10 text-center">
          <p className="text-lg font-bold">暂无历史</p>
          <p className="mt-1 text-sm text-[var(--dim)]">解析过的会出现在这里</p>
        </div>
      ) : (
        <ul className="mt-3 flex flex-col gap-3">
          {props.history.map((item) => (
            <li key={item.id} className="rounded-3xl border-2 border-[var(--ink)] bg-white p-3">
              <div className="flex gap-3">
                {item.cover ? (
                  <img
                    src={item.cover}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="h-16 w-16 shrink-0 rounded-2xl object-cover"
                    onError={(e) => ((e.target as HTMLImageElement).style.display = "none")}
                  />
                ) : (
                  <span aria-hidden className="flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl bg-[var(--theme-soft)] text-[var(--theme-deep)]">
                    {item.result.kind === "images" ? <ImageIcon size={26} /> : item.result.kind === "audio" ? <Music size={26} /> : <Film size={26} />}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 text-xs font-bold">
                    <span className="rounded-full bg-[var(--theme)] px-2 py-0.5">{item.platform}</span>
                    <span className={item.ok ? "text-[var(--success)]" : "text-[var(--danger)]"}>
                      {item.ok ? "解析成功" : "解析失败"}
                    </span>
                    <span className="font-normal text-[var(--dim)]">
                      {new Date(item.createdAt).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                    </span>
                    {(item.parseCount ?? 1) > 1 && (
                      <span className="rounded-full bg-[var(--theme-soft)] px-2 py-0.5 font-bold text-[var(--dim)]">
                        解析过 {item.parseCount} 次
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label={`删除这条历史：${item.title || item.url}`}
                      onClick={() => props.onDeleteHistory(item)}
                      className="ml-auto flex shrink-0 items-center gap-1 rounded-full bg-[var(--theme-soft)] px-2.5 py-1.5 text-xs font-extrabold text-[var(--danger)] active:bg-[var(--theme)]"
                    >
                      <Trash2 size={14} aria-hidden /> 删除
                    </button>
                  </p>
                  <p className="mt-1 line-clamp-2 text-sm font-semibold leading-snug">
                    {item.title || item.error || item.url}
                  </p>
                  {item.author && <p className="mt-0.5 text-xs text-[var(--dim)]">@{item.author}</p>}
                </div>
              </div>
              <div className="mt-3 flex gap-2">
                <button
                  type="button"
                  onClick={() => props.onOpenHistory(item)}
                  className="flex-1 rounded-full bg-[var(--theme)] px-4 py-2 text-sm font-bold text-[var(--ink)]"
                >
                  查看结果
                </button>
                <button
                  type="button"
                  onClick={() => props.onReparse(item)}
                  className="flex items-center gap-1 rounded-full border-2 border-[var(--ink)] px-4 py-2 text-sm font-bold"
                >
                  <RefreshCw size={14} aria-hidden /> 重新解析
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------- 批量解析 ----------

function BatchTab(props: {
  items: BatchItem[];
  busy: boolean;
  onToggle: (url: string) => void;
  onSelectAll: (v: boolean) => void;
  onParseSelected: () => void;
  onInterrupt: () => void;
  onOpen: (r: ParseResult) => void;
  onGoHome: () => void;
  guardedDownload: (url: string, filename: string, label: string) => void;
  showToast: (msg: string) => void;
  wifiOnly: boolean;
  setConfirm: (c: { title: string; body: string; confirmLabel: string; action: () => void } | null) => void;
}) {
  const [downloading, setDownloading] = useState(false);
  const [oneClickSteps, setOneClickSteps] = useState<DownloadStep[]>([]);
  const [oneClickBusy, setOneClickBusy] = useState(false);
  const selected = props.items.filter((i) => i.selected);
  const doneSelected = selected.filter((i) => i.status === "done" && i.result);
  const videoAudioSelected = doneSelected.filter(
    (i) => i.result && (i.result.videoUrl || i.result.musicUrl || i.result.images.length > 0),
  );

  // 顶部总进度：已完成 x/共 y（按已选条数），百分比含正在解析条目的估算进度
  const batchNow = useNow(props.busy);
  const finishedSelected = selected.filter(
    (i) => i.status === "done" || i.status === "error" || i.status === "cancelled",
  );
  const failedSelected = selected.filter((i) => i.status === "error");
  const cancelledSelected = selected.filter((i) => i.status === "cancelled");
  const parsingSelected = selected.filter((i) => i.status === "parsing" && i.startedAt !== null);
  const pendingSelected = selected.filter((i) => i.status === "pending");
  const showBatchProgress =
    selected.length > 0 && (props.busy || finishedSelected.length > 0 || parsingSelected.length > 0);
  const batchPartial = parsingSelected.reduce((sum, i) => {
    const elapsed = Math.max(0, batchNow - (i.startedAt ?? batchNow));
    return sum + progressModel(elapsed, estimateMsFor(i.platform)).pct / 100;
  }, 0);
  const batchPct =
    selected.length > 0
      ? Math.min(100, ((finishedSelected.length + batchPartial) / selected.length) * 100)
      : 0;
  const batchRemainingWorkMs =
    pendingSelected.reduce((sum, i) => sum + estimateMsFor(i.platform), 0) +
    parsingSelected.reduce((sum, i) => {
      const elapsed = Math.max(0, batchNow - (i.startedAt ?? batchNow));
      return sum + progressModel(elapsed, estimateMsFor(i.platform)).remainingMs;
    }, 0);
  const batchEtaMs =
    batchRemainingWorkMs / Math.max(1, Math.min(3, pendingSelected.length + parsingSelected.length));
  const batchStartedAt = props.items.reduce<number | null>(
    (min, i) => (i.startedAt !== null && (min === null || i.startedAt < min) ? i.startedAt : min),
    null,
  );
  const batchElapsedMs = batchStartedAt !== null ? Math.max(0, batchNow - batchStartedAt) : 0;
  // 全部结束后的总用时按每条实际起止算，切页回来不会继续涨
  const batchFinishedElapsedMs =
    batchStartedAt !== null
      ? Math.max(
          0,
          props.items.reduce(
            (max, i) =>
              i.startedAt !== null && i.elapsedMs !== null
                ? Math.max(max, i.startedAt + i.elapsedMs)
                : max,
            batchStartedAt,
          ) - batchStartedAt,
        )
      : 0;
  const batchAllFinished =
    !props.busy && selected.length > 0 && finishedSelected.length === selected.length;

  async function downloadAllVideoAudio() {
    const targets = videoAudioSelected
      .map((i) => i.result)
      .filter((r): r is ParseResult => Boolean(r));
    if (!targets.length) {
      props.showToast("还没有带视频/音频的解析成功条目，先解析再下载。");
      return;
    }
    const doIt = async () => {
      setOneClickBusy(true);
      let saved = 0;
      let failed = 0;
      const allSteps: DownloadStep[] = [];
      for (const r of targets) {
        const shortTitle = (r.title || r.platform).slice(0, 18);
        const base = allSteps.length;
        const onSteps = (steps: DownloadStep[]) => {
          const labeled = steps.map((s) => ({ ...s, label: `《${shortTitle}》${s.label}` }));
          allSteps.splice(base, labeled.length, ...labeled);
          setOneClickSteps([...allSteps]);
        };
        const res =
          !r.videoUrl && r.images.length > 0
            ? await downloadImagesAndMusic(r, onSteps)
            : await downloadVideoAndAudio(r, onSteps);
        saved += res.saved;
        failed += res.failed;
        await new Promise((res2) => setTimeout(res2, 600));
      }
      setOneClickBusy(false);
      props.showToast(
        failed
          ? `下完啦：${saved} 个文件已保存到手机，${failed} 个没成功，原因和直链看列表。`
          : `全部 ${saved} 个文件（视频+音频）已保存到手机。`,
      );
    };
    if (props.wifiOnly && onCellular()) {
      props.setConfirm({
        title: "现在是移动网络",
        body: `你开了「仅 WiFi 下载」。一键下载 ${targets.length} 条的视频+音频会走不少流量，确定要下吗？`,
        confirmLabel: "用流量下载",
        action: doIt,
      });
    } else {
      doIt();
    }
  }

  async function downloadAll() {
    const targets = doneSelected
      .map((i) => i.result)
      .filter((r): r is ParseResult => Boolean(r))
      .map((r) => {
        if (r.videoUrl) return { url: r.videoUrl, name: mediaFilename({ platform: r.platform, author: r.author, title: r.title, fallback: "拾袋视频", url: r.videoUrl, fallbackExt: "mp4" }), label: `《${(r.title || r.platform).slice(0, 18)}》视频` };
        if (r.images[0]) return { url: r.images[0], name: mediaFilename({ platform: r.platform, author: r.author, title: r.title, fallback: "拾袋图片", url: r.images[0], fallbackExt: "jpg" }), label: `《${(r.title || r.platform).slice(0, 18)}》图片` };
        if (r.musicUrl) return { url: r.musicUrl, name: mediaFilename({ platform: r.platform, author: r.author, title: r.musicTitle || r.title, fallback: "拾袋音频", url: r.musicUrl, fallbackExt: "mp3" }), label: `《${(r.title || r.platform).slice(0, 18)}》音乐` };
        return null;
      })
      .filter((t): t is { url: string; name: string; label: string } => Boolean(t));
    if (!targets.length) {
      props.showToast("还没有解析成功的条目，先解析再下载。");
      return;
    }
    const doIt = async () => {
      setDownloading(true);
      const steps: DownloadStep[] = targets.map((t) => ({
        label: t.label,
        state: "waiting",
        pct: null,
        detail: "",
      }));
      setOneClickSteps([...steps]);
      let saved = 0;
      let failed = 0;
      for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        const step = steps[i];
        if (!t || !step) continue;
        step.state = "working";
        step.detail = "正在下载…";
        setOneClickSteps([...steps]);
        const outcome = await downloadUrl(t.url, t.name, (pr) => {
          step.pct = pr.pct;
          step.detail = pr.detail;
          setOneClickSteps([...steps]);
        });
        if (outcome.state === "saved") {
          saved++;
          step.state = "saved";
          step.pct = 100;
          step.detail = `已保存到手机（${fmtBytes(outcome.size ?? 0)}）`;
        } else {
          failed++;
          step.state = "failed";
          step.pct = null;
          step.directUrl = outcome.directUrl;
          step.detail = `${outcome.error ?? "下载失败"}。最后的办法：点下面直链打开后长按选「保存」。`;
        }
        setOneClickSteps([...steps]);
        await new Promise((r) => setTimeout(r, 600));
      }
      setDownloading(false);
      props.showToast(
        failed
          ? `下完啦：${saved} 条已保存到手机，${failed} 条没成功，原因和直链看列表。`
          : `全部 ${saved} 条已保存到手机。`,
      );
    };
    if (props.wifiOnly && onCellular()) {
      props.setConfirm({
        title: "现在是移动网络",
        body: `你开了「仅 WiFi 下载」。批量下载 ${targets.length} 条会走不少流量，确定要下吗？`,
        confirmLabel: "用流量下载",
        action: doIt,
      });
    } else {
      doIt();
    }
  }

  if (!props.items.length) {
    return (
      <div>
        <h2 className="text-2xl font-extrabold">批量解析</h2>
        <p className="mt-1 text-sm text-[var(--dim)]">自动分解 · 分门别类 · 一起下载</p>
        <div className="mt-4 rounded-3xl border-2 border-[var(--ink)] bg-white px-4 py-10 text-center">
          <p className="text-lg font-bold">还没有批量任务</p>
          <p className="mt-1 text-sm text-[var(--dim)]">在首页一次粘贴多条分享口令，就会自动分解到这里。</p>
          <button type="button" onClick={props.onGoHome} className="mt-5 rounded-full bg-[var(--ink)] px-6 py-3 font-bold text-white">
            去首页粘贴
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <h2 className="text-2xl font-extrabold">批量解析</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">自动分解 · 分门别类 · 一起下载</p>

      <section className="mt-4 rounded-3xl border-2 border-[var(--ink)] bg-white p-4">
        <div className="flex items-center justify-between">
          <p className="text-base font-bold">
            共 {props.items.length} 条 · 已选 {selected.length} 条
          </p>
          <div className="flex gap-3 text-sm font-semibold">
            <button type="button" onClick={() => props.onSelectAll(true)}>全选</button>
            <button type="button" onClick={() => props.onSelectAll(false)} className="text-[var(--dim)]">全不选</button>
          </div>
        </div>
        <p className="mt-1 text-sm text-[var(--dim)]">
          批量粘贴批量下载，最多同时 3 条，逐条进行。每条超过 {PARSE_TIMEOUT_MS / 1000} 秒还没成功就自动取消那一条，不一直试；也可以随时点「中断解析」停下剩余全部。
        </p>
        {showBatchProgress && (
          <div className="mt-3 rounded-2xl bg-[var(--theme-soft)] px-3 py-3">
            <p className="flex items-baseline justify-between gap-2 text-sm">
              <span className="font-bold">
                {batchAllFinished
                  ? failedSelected.length || cancelledSelected.length
                    ? `解析结束：${doneSelected.length} 条成功${failedSelected.length ? `，${failedSelected.length} 条失败` : ""}${cancelledSelected.length ? `，${cancelledSelected.length} 条已取消` : ""}`
                    : "全部解析完成"
                  : `正在解析 · 已完成 ${finishedSelected.length}/${selected.length}`}
              </span>
              <span className="shrink-0 font-extrabold tabular-nums">{Math.round(batchPct)}%</span>
            </p>
            <div
              role="progressbar"
              aria-label="批量解析总进度"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(batchPct)}
              aria-valuetext={`已完成 ${finishedSelected.length} 条，共 ${selected.length} 条，${Math.round(batchPct)}%`}
              className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-white"
            >
              <div
                className={`h-full rounded-full transition-[width] duration-150 ease-linear ${
                  batchAllFinished
                    ? failedSelected.length || cancelledSelected.length
                      ? "bg-[var(--danger)]"
                      : "bg-[var(--success)]"
                    : "bg-[var(--theme-deep)]"
                }`}
                style={{ width: `${batchPct}%` }}
              />
            </div>
            <p className="mt-1 text-xs tabular-nums text-[var(--dim)]">
              {batchAllFinished
                ? `共 ${selected.length} 条 · 总用时 ${fmtWait(batchFinishedElapsedMs)}${cancelledSelected.length ? " · 已取消的条目点「解析所选」可重试" : ""}`
                : `已完成 ${finishedSelected.length}/${selected.length} 条${
                    failedSelected.length ? `（${failedSelected.length} 条失败）` : ""
                  }${
                    cancelledSelected.length ? `（${cancelledSelected.length} 条已取消）` : ""
                  } · 已等待 ${fmtWait(batchElapsedMs)} · 预估还需约 ${fmtEta(batchEtaMs)}`}
            </p>
          </div>
        )}
        {props.busy && (
          <button
            type="button"
            onClick={props.onInterrupt}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-full border-2 border-[var(--danger)] bg-white px-4 py-3.5 text-base font-extrabold text-[var(--danger)] active:bg-red-50"
          >
            <X size={18} aria-hidden /> 中断解析（停下剩余全部）
          </button>
        )}
        <div className="mt-3 flex gap-3">
          <button
            type="button"
            onClick={props.onParseSelected}
            disabled={props.busy || !selected.length}
            className="flex-1 rounded-2xl border-2 border-[var(--ink)] bg-white px-4 py-3.5 font-bold disabled:opacity-40"
          >
            {props.busy ? "解析中…" : "解析所选"}
          </button>
          <button
            type="button"
            onClick={downloadAll}
            disabled={downloading || !doneSelected.length}
            className="flex-1 rounded-2xl bg-[var(--ink)] px-4 py-3.5 font-bold text-white disabled:opacity-40"
          >
            {downloading ? "下载中…" : `全部下载（${doneSelected.length}）`}
          </button>
        </div>
        <button
          type="button"
          onClick={downloadAllVideoAudio}
          disabled={oneClickBusy || downloading || !videoAudioSelected.length}
          className="mt-3 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--theme)] px-4 py-3.5 text-base font-extrabold text-[var(--ink)] disabled:opacity-40"
        >
          <Download size={18} aria-hidden />
          {oneClickBusy ? "正在下载…" : `一键下载全部视频/图集+音频（${videoAudioSelected.length} 条）`}
        </button>
        <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
          每条一起下：视频条下视频+音频（有背景音乐直链就下原音乐，没有就从视频提取音频），图集条下全部图片+背景音乐。
        </p>
        <DownloadSteps steps={oneClickSteps} />
      </section>

      <ul className="mt-3 flex flex-col gap-3">
        {props.items.map((item) => (
          <li key={item.url} className="rounded-3xl border-2 border-[var(--ink)] bg-white p-3">
            <label className="flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                checked={item.selected}
                onChange={() => props.onToggle(item.url)}
                aria-label={`选择 ${item.result?.title || item.url}`}
                className="mt-1 h-5 w-5 shrink-0 accent-black"
              />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2 text-xs font-bold">
                  <span className="rounded-full bg-[var(--theme)] px-2 py-0.5">{item.platform}</span>
                  <span
                    className={
                      item.status === "done"
                        ? "text-[var(--success)]"
                        : item.status === "error" || item.cancelKind === "timeout"
                          ? "text-[var(--danger)]"
                          : "text-[var(--dim)]"
                    }
                  >
                    {item.status === "pending" && "待解析"}
                    {item.status === "parsing" && "解析中…"}
                    {item.status === "done" && "解析成功"}
                    {item.status === "error" && "解析失败"}
                    {item.status === "cancelled" &&
                      (item.cancelKind === "timeout" ? "超时已自动取消" : "已中断")}
                  </span>
                </span>
                <span className="mt-1 line-clamp-2 block text-sm font-semibold leading-snug">
                  {item.result?.title || item.result?.error || item.url}
                </span>
                {item.result?.author && (
                  <span className="mt-0.5 block text-xs text-[var(--dim)]">@{item.result.author}</span>
                )}
              </span>
              {item.result?.ok &&
                (item.result.cover ? (
                  <img
                    src={item.result.cover}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="h-14 w-14 shrink-0 rounded-xl object-cover"
                    onError={(e) => ((e.target as HTMLImageElement).style.display = "none")}
                  />
                ) : (
                  <span aria-hidden className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl bg-[var(--theme-soft)] text-[var(--theme-deep)]">
                    {item.result.kind === "images" ? <ImageIcon size={22} /> : item.result.kind === "audio" ? <Music size={22} /> : <Film size={22} />}
                  </span>
                ))}
            </label>
            <div className="pl-8">
              <ParseProgress
                compact
                platform={item.platform}
                startedAt={item.startedAt}
                finished={
                  item.status === "done" || item.status === "error" || item.status === "cancelled"
                    ? {
                        ok: item.status === "done",
                        elapsedMs: item.elapsedMs ?? 0,
                        cancelled: item.cancelKind ?? undefined,
                      }
                    : null
                }
              />
            </div>
            {item.result?.ok && (
              <div className="mt-3 flex flex-wrap gap-2 pl-8">
                <button
                  type="button"
                  onClick={() => item.result && props.onOpen(item.result)}
                  className="rounded-full bg-[var(--theme)] px-4 py-2 text-sm font-bold text-[var(--ink)]"
                >
                  查看详情
                </button>
                {item.result.videoUrl && (
                  <button
                    type="button"
                    onClick={() =>
                      item.result &&
                      props.guardedDownload(
                        item.result.videoUrl,
                        mediaFilename({ platform: item.result.platform, author: item.result.author, title: item.result.title, fallback: "拾袋视频", url: item.result.videoUrl, fallbackExt: "mp4" }),
                        "视频",
                      )
                    }
                    className="flex items-center gap-1 rounded-full border-2 border-[var(--ink)] px-4 py-2 text-sm font-bold"
                  >
                    <Download size={14} aria-hidden /> 下载视频
                  </button>
                )}
                {(item.result.videoUrl || item.result.musicUrl || item.result.images.length > 0) && (
                  <button
                    type="button"
                    disabled={oneClickBusy}
                    onClick={async () => {
                      if (!item.result) return;
                      const r = item.result;
                      const shortTitle = (r.title || r.platform).slice(0, 18);
                      setOneClickBusy(true);
                      const onSteps = (steps: DownloadStep[]) =>
                        setOneClickSteps(steps.map((s) => ({ ...s, label: `《${shortTitle}》${s.label}` })));
                      const res =
                        !r.videoUrl && r.images.length > 0
                          ? await downloadImagesAndMusic(r, onSteps)
                          : await downloadVideoAndAudio(r, onSteps);
                      setOneClickBusy(false);
                      props.showToast(
                        res.failed
                          ? "有一项没下成，看上方每项的原因和直链。"
                          : !r.videoUrl && r.images.length > 0
                            ? "图片和音乐都保存到手机啦。"
                            : "视频和音频都保存到手机啦。",
                      );
                    }}
                    className="flex items-center gap-1 rounded-full bg-[var(--ink)] px-4 py-2 text-sm font-bold text-white disabled:opacity-40"
                  >
                    <Download size={14} aria-hidden />{" "}
                    {!item.result.videoUrl && item.result.images.length > 0 ? "一键图片+音乐" : "一键视频+音频"}
                  </button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------- 预览：视频播放 / 图集大图 ----------

/** Inline player: cover as poster, tap to play/pause, native progress /
 * volume / fullscreen controls. 平台防盗链多半认 Referer（抖音实测带外站
 * Referer 返回 403、无 Referer 正常），所以加载前先把 referrerPolicy 设为
 * no-referrer；个别浏览器不认这个属性时，再用 fetch（可指定 no-referrer）
 * 把视频拉成本地 blob 播放。都失败才给出直链入口，不装黑框。 */
function VideoPreview({ src, poster, onFail }: { src: string; poster: string; onFail?: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [started, setStarted] = useState(false);
  const [failed, setFailed] = useState(false);
  const [blobUrl, setBlobUrl] = useState("");
  const [blobLoading, setBlobLoading] = useState<string | null>(null);
  const blobTriedRef = useRef(false);
  const isHls = /\.m3u8(\?|$)/i.test(src);
  const canPlayHls =
    typeof document !== "undefined" &&
    document.createElement("video").canPlayType("application/vnd.apple.mpegurl") !== "";
  const [speed, setSpeed] = useState(1);
  const failNotifiedRef = useRef(false);
  useEffect(() => {
    if (failed && !failNotifiedRef.current) {
      failNotifiedRef.current = true;
      onFail?.();
    }
  }, [failed, onFail]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    (v as HTMLVideoElement & { referrerPolicy?: string }).referrerPolicy = "no-referrer";
    // 安卓 Chrome 不支持原生 HLS，用 hls.js（MSE）播 m3u8；Safari 走原生
    if (isHls && !canPlayHls && !blobUrl) {
      if (!Hls.isSupported()) {
        setFailed(true);
        return;
      }
      const hls = new Hls({ enableWorker: true });
      hls.loadSource(src);
      hls.attachMedia(v);
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) setFailed(true);
      });
      return () => hls.destroy();
    }
    v.src = blobUrl || src;
    return () => {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [src, blobUrl, isHls, canPlayHls]);

  async function loadViaBlob() {
    if (blobTriedRef.current || isHls) {
      setFailed(true);
      return;
    }
    blobTriedRef.current = true;
    setBlobLoading("直链被防盗链拦了，正在换个方式加载预览…");
    try {
      const res = await fetch(src, { referrerPolicy: "no-referrer" });
      if (!res.ok || !res.body) throw new Error(String(res.status));
      const total = Number(res.headers.get("content-length") ?? 0);
      if (total > 120 * 1024 * 1024) throw new Error("too-large");
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.length;
          if (received > 120 * 1024 * 1024) throw new Error("too-large");
          setBlobLoading(
            total > 0
              ? `正在加载预览 ${Math.min(100, Math.round((received / total) * 100))}%`
              : `正在加载预览 ${fmtBytes(received)}`,
          );
        }
      }
      const blob = new Blob(chunks as BlobPart[], {
        type: res.headers.get("content-type") ?? "video/mp4",
      });
      if (blob.size === 0) throw new Error("empty");
      setBlobUrl(URL.createObjectURL(blob));
    } catch {
      setFailed(true);
    } finally {
      setBlobLoading(null);
    }
  }

  if (failed) {
    return (
      <div className="overflow-hidden rounded-3xl border-2 border-[var(--ink)] bg-white">
        {poster && (
          <img src={poster} alt="视频封面" referrerPolicy="no-referrer" className="max-h-[45vh] w-full object-cover" />
        )}
        <div className="p-4">
          <p className="font-bold">这里播不了这条视频</p>
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            {isHls
              ? "这条是 m3u8 流媒体，播放器没加载出来——可能被平台防盗链拦了，或直链过期了。重新解析一次，或打开原链接看。"
              : "平台可能对直链做了防盗链，应用里加载不出来。可以打开直链看，或用下面的一键下载保存后再看。"}
          </p>
          <a
            href={src}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--theme)] px-4 py-3 font-bold text-[var(--ink)]"
          >
            <Play size={17} aria-hidden /> 打开视频直链观看
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="relative overflow-hidden rounded-3xl border-2 border-[var(--ink)] bg-black">
      <video
        ref={videoRef}
        poster={poster || undefined}
        controls
        playsInline
        preload="metadata"
        aria-label="视频预览播放器"
        className="max-h-[60vh] w-full object-contain"
        onPlay={() => {
          setPlaying(true);
          setStarted(true);
        }}
        onPause={() => setPlaying(false)}
        onError={() => void loadViaBlob()}
        onClick={() => {
          const v = videoRef.current;
          if (!v) return;
          if (v.paused) void v.play().catch(() => void loadViaBlob());
          else v.pause();
        }}
      />
      {blobLoading && (
        <p className="absolute inset-x-0 bottom-0 bg-black/70 px-4 py-2 text-center text-sm font-bold text-white">
          {blobLoading}
        </p>
      )}
      {!playing && !started && !blobLoading && (
        <button
          type="button"
          aria-label="播放视频"
          onClick={() => videoRef.current?.play().catch(() => void loadViaBlob())}
          className="absolute left-1/2 top-1/2 flex h-16 w-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-[var(--ink)] bg-[var(--theme)] text-[var(--ink)] shadow-lg"
        >
          <Play size={30} aria-hidden className="ml-1" />
        </button>
      )}
      <div className="flex flex-wrap items-center gap-1.5 bg-white px-3 py-2">
        <span className="text-xs font-bold text-[var(--dim)]">倍速</span>
        {[0.5, 1, 1.25, 1.5, 2].map((s) => (
          <button
            key={s}
            type="button"
            aria-label={`播放速度 ${s} 倍`}
            aria-pressed={speed === s}
            onClick={() => {
              setSpeed(s);
              if (videoRef.current) videoRef.current.playbackRate = s;
            }}
            className={`rounded-full px-2.5 py-1 text-xs font-bold ${
              speed === s ? "bg-[var(--theme)] text-[var(--ink)]" : "bg-[var(--theme-soft)]"
            }`}
          >
            {s}x
          </button>
        ))}
        <button
          type="button"
          aria-label="全屏播放"
          onClick={() => void videoRef.current?.requestFullscreen?.().catch(() => undefined)}
          className="ml-auto rounded-full bg-[var(--theme-soft)] px-3 py-1 text-xs font-bold"
        >
          全屏
        </button>
      </div>
    </div>
  );
}

/** 图集大图预览：左右滑翻图，点图放大；多图时带计数和左右箭头。 */
function GalleryPreview({
  images,
  onOpen,
}: {
  images: string[];
  onOpen: (index: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const go = (i: number) => {
    const next = Math.min(images.length - 1, Math.max(0, i));
    const track = trackRef.current;
    if (track) track.scrollTo({ left: next * track.clientWidth, behavior: "smooth" });
    setIndex(next);
  };
  return (
    <div className="relative overflow-hidden rounded-3xl border-2 border-[var(--ink)] bg-white">
      <div
        ref={trackRef}
        className="flex snap-x snap-mandatory overflow-x-auto"
        aria-label={`图集预览，共 ${images.length} 张，左右滑动翻图`}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.clientWidth > 0) setIndex(Math.round(el.scrollLeft / el.clientWidth));
        }}
      >
        {images.map((src, i) => (
          <button
            key={src + i}
            type="button"
            aria-label={`图集大图预览第 ${i + 1} 张，点击放大`}
            onClick={() => onOpen(i)}
            className="flex min-h-[260px] w-full shrink-0 snap-center items-center justify-center bg-[var(--theme-soft)]"
          >
            <img
              src={src}
              alt={`图集第 ${i + 1} 张大图`}
              referrerPolicy="no-referrer"
              className="max-h-[55vh] w-full object-contain"
              onError={(e) => ((e.target as HTMLImageElement).style.display = "none")}
            />
          </button>
        ))}
      </div>
      {images.length > 1 && (
        <>
          <span className="absolute right-3 top-3 rounded-full bg-black/60 px-2.5 py-0.5 text-xs font-bold text-white">
            {index + 1} / {images.length}
          </span>
          {index > 0 && (
            <button
              type="button"
              aria-label="上一张图"
              onClick={() => go(index - 1)}
              className="absolute left-2 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border-2 border-[var(--ink)] bg-white/90"
            >
              <ChevronLeft size={20} aria-hidden />
            </button>
          )}
          {index < images.length - 1 && (
            <button
              type="button"
              aria-label="下一张图"
              onClick={() => go(index + 1)}
              className="absolute right-2 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border-2 border-[var(--ink)] bg-white/90"
            >
              <ChevronRight size={20} aria-hidden />
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** Full-screen image viewer: swipe or tap arrows to move through the set. */
function ImageLightbox(props: {
  images: string[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  onDownload: (src: string, i: number) => void;
}) {
  const touchX = useRef<number | null>(null);
  const { images, index } = props;
  const src = images[index];
  const go = (delta: number) =>
    props.onIndex(Math.min(images.length - 1, Math.max(0, index + delta)));
  if (!src) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-black/95"
      role="dialog"
      aria-modal="true"
      aria-label={`图集大图，第 ${index + 1} 张，共 ${images.length} 张`}
      onTouchStart={(e) => (touchX.current = e.touches[0]?.clientX ?? null)}
      onTouchEnd={(e) => {
        const start = touchX.current;
        const end = e.changedTouches[0]?.clientX;
        touchX.current = null;
        if (start === null || end === undefined) return;
        if (start - end > 48) go(1);
        else if (end - start > 48) go(-1);
      }}
    >
      <div className="flex items-center justify-between px-4 pb-2 pt-safe text-white">
        <span className="pt-3 text-sm font-bold">
          {index + 1} / {images.length}
        </span>
        <button
          type="button"
          aria-label="关闭大图"
          onClick={props.onClose}
          className="mt-3 flex h-10 w-10 items-center justify-center rounded-full bg-white/15"
        >
          <X size={20} aria-hidden />
        </button>
      </div>
      <div className="relative flex min-h-0 flex-1 items-center justify-center px-2">
        <img
          src={src}
          alt={`图集第 ${index + 1} 张大图`}
          referrerPolicy="no-referrer"
          className="max-h-full max-w-full rounded-2xl object-contain"
        />
        {index > 0 && (
          <button
            type="button"
            aria-label="上一张"
            onClick={() => go(-1)}
            className="absolute left-3 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/15 text-white"
          >
            <ChevronLeft size={24} aria-hidden />
          </button>
        )}
        {index < images.length - 1 && (
          <button
            type="button"
            aria-label="下一张"
            onClick={() => go(1)}
            className="absolute right-3 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-full bg-white/15 text-white"
          >
            <ChevronRight size={24} aria-hidden />
          </button>
        )}
      </div>
      <div className="px-4 pb-safe pt-3">
        <button
          type="button"
          onClick={() => props.onDownload(src, index)}
          className="mb-4 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--theme)] px-4 py-3.5 font-bold text-[var(--ink)]"
        >
          <Download size={17} aria-hidden /> 保存这一张
        </button>
      </div>
    </div>
  );
}


/** Official embed player for platforms that expose no direct file
 * (YouTube / Vimeo / Instagram / Spotify…): preview only, clearly labelled. */
function EmbedPreview({ src, platform }: { src: string; platform: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <p className="rounded-3xl border-2 border-[var(--ink)] bg-white p-4 text-sm leading-relaxed text-[var(--dim)]">
        {platform} 的官方播放器在这里加载不出来（可能被地区或嵌入限制拦了），打开原链接看吧。
      </p>
    );
  }
  return (
    <div className="overflow-hidden rounded-3xl border-2 border-[var(--ink)] bg-black">
      <iframe
        src={src}
        title={`${platform} 官方播放器预览`}
        className="aspect-video w-full"
        allow="accelerometer; autoplay; encrypted-media; gyroscope; picture-in-picture"
        sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
        allowFullScreen
        referrerPolicy="strict-origin-when-cross-origin"
        onError={() => setFailed(true)}
      />
      <p className="bg-white px-4 py-2 text-xs text-[var(--dim)]">
        上面是 {platform} 官方播放器预览，能看但不是下载文件。
      </p>
    </div>
  );
}

// ---------- 提取层格式列表（2.1） ----------

type MediaFormat = ParseResult["formats"][number];

function fmtBitrate(bps: number): string {
  if (!bps) return "";
  return bps >= 1_000_000 ? `${(bps / 1_000_000).toFixed(1).replace(/\.0$/, "")} Mbps` : `${Math.round(bps / 1000)} kbps`;
}

/** 格式列表：分辨率/码率/大小/编码一目了然，音画合一优先；
 * 有直链的可播可下，没直链的（签名轨）如实标注走官方播放器。 */
function FormatList(props: {
  formats: MediaFormat[];
  platform: string;
  author: string;
  title: string;
  playingUrl: string;
  onPlay: (url: string) => void;
  guardedDownload: (url: string, filename: string, label: string) => void;
}) {
  if (!props.formats.length) return null;
  const kindBadge = (f: MediaFormat) =>
    f.kind === "av" ? "音画合一" : f.kind === "video" ? "纯视频" : "纯音频";
  return (
    <div aria-label="可选格式列表">
      <p className="text-sm font-extrabold">
        可选格式（{props.formats.length} 个）
        <span className="ml-2 text-xs font-semibold text-[var(--dim)]">音画合一优先，分轨可单独下</span>
      </p>
      <ul className="mt-2 flex flex-col gap-2">
        {props.formats.map((f) => {
          const isPlaying = Boolean(f.url) && f.url === props.playingUrl;
          const meta = [
            f.width && f.height ? `${f.width}×${f.height}` : f.height ? `${f.height}p` : "",
            fmtBitrate(f.bitrate),
            f.size ? fmtBytes(f.size) : "",
            f.codec,
            f.ext.toUpperCase(),
          ].filter(Boolean).join(" · ");
          return (
            <li
              key={f.id}
              className={`rounded-2xl border-2 p-3 ${isPlaying ? "border-[var(--ink)] bg-[var(--theme-soft)]" : "border-[var(--border)] bg-white"}`}
            >
              <p className="flex flex-wrap items-center gap-1.5">
                <span className={`rounded-full px-2 py-0.5 text-xs font-extrabold ${f.kind === "av" ? "bg-[var(--success)] text-white" : "bg-[var(--theme-soft)] text-[var(--dim)]"}`}>
                  {kindBadge(f)}
                </span>
                <span className="text-sm font-extrabold">{f.label}</span>
                {!f.url && (
                  <span className="rounded-full bg-neutral-200 px-2 py-0.5 text-xs font-bold text-neutral-600">无直链 · 官方播放器看</span>
                )}
                {isPlaying && <span className="text-xs font-extrabold text-[var(--success)]">正在播这个</span>}
              </p>
              {meta && <p className="mt-0.5 text-xs text-[var(--dim)]">{meta}</p>}
              {f.note && <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">{f.note}</p>}
              {f.url && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {f.kind !== "audio" && (
                    <button
                      type="button"
                      aria-label={`播放格式 ${f.label}`}
                      aria-pressed={isPlaying}
                      onClick={() => props.onPlay(f.url)}
                      className={`flex items-center gap-1 rounded-full px-4 py-2 text-sm font-extrabold ${isPlaying ? "bg-[var(--ink)] text-white" : "bg-[var(--theme)] text-[var(--ink)]"}`}
                    >
                      <Play size={14} aria-hidden /> {isPlaying ? "正在播" : "播放这个"}
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={`下载格式 ${f.label}`}
                    onClick={() =>
                      props.guardedDownload(
                        f.url,
                        mediaFilename({
                          platform: props.platform, author: props.author, title: props.title,
                          fallback: "拾袋视频", url: f.url,
                          fallbackExt: f.protocol === "m3u8" ? "m3u8" : f.ext,
                          suffix: `_${f.label.replace(/[^\w\u4e00-\u9fa5]+/g, "")}`,
                        }),
                        f.label,
                      )
                    }
                    className="flex items-center gap-1 rounded-full border-2 border-[var(--ink)] bg-white px-4 py-2 text-sm font-extrabold"
                  >
                    <Download size={14} aria-hidden /> {f.protocol === "m3u8" ? "下载播放列表" : "下载这个"}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------- 背景音乐试听 ----------

/** 背景音乐试听：应用版直链播放（no-referrer 过防盗链）；播不出来时
 * 点「重新加载」换个地址再试，仍不行如实提示下载后听。 */
function MusicPreview({ url }: { url: string; filename: string }) {
  const [src, setSrc] = useState(url);
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState("");
  const metadataLoaded = useRef(false);

  const reload = useCallback(() => {
    const sep = url.includes("?") ? "&" : "?";
    metadataLoaded.current = false;
    setFailed(false);
    setStatus("正在重新加载音乐…");
    setSrc(`${url}${sep}_retry=${Date.now()}`);
  }, [url]);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (!metadataLoaded.current) {
        setStatus("音乐加载有点慢，播不出来点下面「重新加载」，或直接下载保存后听。");
      }
    }, 6000);
    return () => clearTimeout(timer);
  }, [src]);

  if (failed) {
    return (
      <p role="alert" className="pb-3 text-sm leading-relaxed text-[var(--dim)]">
        音乐在这里试听不了（直链被防盗链拦了）。点上面的「下载」保存后再听，或复制直链到浏览器打开。{" "}
        <button type="button" onClick={reload} className="font-bold text-[var(--theme-deep)] underline">
          重新加载
        </button>
      </p>
    );
  }
  return (
    <div className="pb-3">
      <audio
        key={src}
        ref={(el) => {
          if (el) {
            (el as HTMLAudioElement & { referrerPolicy?: string }).referrerPolicy = "no-referrer";
          }
        }}
        src={src}
        controls
        preload="metadata"
        aria-label="背景音乐试听"
        className="w-full"
        onLoadedMetadata={(e) => {
          if (e.currentTarget.duration > 0) {
            metadataLoaded.current = true;
            setStatus("");
          }
        }}
        onError={() => setFailed(true)}
      />
      {status && (
        <p role="status" className="mt-1 text-sm text-[var(--dim)]">
          {status}
        </p>
      )}
      <button
        type="button"
        onClick={reload}
        className="mt-1 text-sm font-bold text-[var(--theme-deep)] underline"
      >
        播不出声？点这里重新加载
      </button>
    </div>
  );
}

// ---------- 视频信息详情 ----------

function DetailSheet(props: {
  result: ParseResult;
  sessionCount: number;
  todayCount: number;
  totalCount: number;
  onClose: () => void;
  onReparse: () => void;
  reparsing: boolean;
  guardedDownload: (url: string, filename: string, label: string) => void;
  copyText: (text: string, label: string) => void;
  wifiOnly: boolean;
  showComments: boolean;
  onToggleComments: (v: boolean) => void;
  setConfirm: (c: { title: string; body: string; confirmLabel: string; action: () => void } | null) => void;
  showToast: (msg: string) => void;
  queueBar: {
    index: number;
    total: number;
    remaining: number;
    failed: boolean;
    nextStatus: "parsing" | "done" | "failed" | null;
    onNext: () => void;
    onRetry: () => void;
  } | null;
}) {
  const r = props.result;
  const qb = props.queueBar;
  const [oneClickSteps, setOneClickSteps] = useState<DownloadStep[]>([]);
  const [oneClickBusy, setOneClickBusy] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [playingFormatUrl, setPlayingFormatUrl] = useState("");
  const [preferEmbed, setPreferEmbed] = useState(false);
  // 图集选择性下载：默认全选，换一条结果时重置；背景音乐默认一起下。
  const [selectedImages, setSelectedImages] = useState<Set<number>>(
    () => new Set(r.images.map((_, i) => i)),
  );
  const [includeMusic, setIncludeMusic] = useState(true);
  // 图集多时默认折叠只显前 6 张，展开/收起不影响选择状态
  const [galleryExpanded, setGalleryExpanded] = useState(false);
  const imagesKey = r.images.join("\n");
  useEffect(() => {
    setSelectedImages(new Set(r.images.map((_, i) => i)));
    setIncludeMusic(true);
    setGalleryExpanded(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imagesKey, r.sourceUrl]);
  const selectedList = [...selectedImages].filter((i) => i < r.images.length).sort((a, b) => a - b);
  const toggleImage = (i: number) =>
    setSelectedImages((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  const isImages = r.kind === "images" || (!r.videoUrl && r.images.length > 0);
  function oneClickDownload(withMusic = false) {
    const doIt = async () => {
      setOneClickBusy(true);
      const { saved, failed } = isImages
        ? await downloadImagesAndMusic(
            {
              ...r,
              images: selectedList.map((i) => r.images[i] as string),
              imageNumbers: selectedList.map((i) => i + 1),
              imageTotal: r.images.length,
              musicUrl: withMusic ? r.musicUrl : "",
            },
            setOneClickSteps,
          )
        : await downloadVideoAndAudio(r, setOneClickSteps);
      setOneClickBusy(false);
      props.showToast(
        failed
          ? "有一项没下成，看下面每项的原因和直链。"
          : saved > 1
              ? isImages
                ? withMusic && r.musicUrl
                  ? "选中的图片和背景音乐都保存到手机啦。"
                  : "选中的图片都保存到手机啦。"
                : "视频和音频都保存到手机啦。"
              : "已保存到手机。",
      );
    };
    if (props.wifiOnly && onCellular()) {
      props.setConfirm({
        title: "现在是移动网络",
        body: `你开了「仅 WiFi 下载」。下载${isImages ? `选中的 ${selectedList.length} 张图片${withMusic && r.musicUrl ? "+音乐" : ""}` : "视频+音频"}会走不少流量，确定要下吗？`,
        confirmLabel: "用流量下载",
        action: doIt,
      });
    } else {
      doIt();
    }
  }
  const isHls = /\.m3u8(\?|$)/i.test(r.videoUrl);
  const statCells: Array<[string, number | null]> = [
    ["点赞", r.stats.like],
    ["评论", r.stats.comment],
    ["收藏", r.stats.collect],
    ["转发", r.stats.share],
    ["推荐", r.stats.recommend],
  ];
  const hasStats = statCells.some(([, v]) => v !== null);

  return (
    <div
      className="fixed inset-0 z-40 overflow-y-auto bg-black/50"
      role="dialog"
      aria-modal="true"
      aria-label={isImages ? "图集信息" : r.kind === "audio" ? "音乐信息" : "视频信息"}
    >
      <div className="mx-auto min-h-full w-full max-w-2xl bg-[var(--bg)] px-4 pb-16 pt-safe">
        <div className="flex items-center justify-between py-4">
          <h2 className="text-2xl font-extrabold">
            {isImages ? "图集信息" : r.kind === "audio" ? "音乐信息" : "视频信息"}
          </h2>
          <button
            type="button"
            aria-label={isImages ? "关闭图集信息" : "关闭视频信息"}
            onClick={props.onClose}
            className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-[var(--ink)] bg-white"
          >
            <X size={20} aria-hidden />
          </button>
        </div>

        {qb && (
          <section aria-label="队列进度" className="mb-3 rounded-3xl border-2 border-[var(--ink)] bg-[var(--theme-soft)] p-4 shadow-[5px_5px_0_var(--theme)]">
            <p className="text-sm font-extrabold">
              队列 {qb.index}/{qb.total}
              {qb.remaining > 0 ? `，还有 ${qb.remaining} 条待处理` : "，这是最后一条"}
              {qb.failed && <span className="text-[var(--danger)]"> · 这一条解析失败</span>}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
              {qb.failed
                ? "失败的不会卡住整队：可以重试这一条，或跳过先处理后面的，失败条目留在队列里。"
                : qb.nextStatus === "done"
                  ? "下一条已解析好，点「处理下一条」直接打开，不用等。先把这一条下载弄好。"
                  : qb.nextStatus === "parsing"
                    ? "下一条正在后台解析，你先看这一条、把下载弄好，弄完点「处理下一条」。"
                    : qb.nextStatus === "failed"
                      ? "下一条预解析失败，不影响这一条；点「处理下一条」过去后可以重试。"
                      : "先把这一条下载弄好，弄完点「处理下一条」，自动解析并打开下一条。"}
            </p>
            <div className="mt-3 flex gap-2">
              {qb.failed ? (
                <>
                  <button type="button" onClick={qb.onRetry} className="flex-1 rounded-full bg-[var(--ink)] px-4 py-3 font-extrabold text-white">
                    重试这一条
                  </button>
                  <button type="button" onClick={qb.onNext} className="flex-1 rounded-full border-2 border-[var(--ink)] bg-white px-4 py-3 font-bold">
                    {qb.remaining > 0 ? "跳过，处理下一条" : "跳过，完成回主页"}
                  </button>
                </>
              ) : (
                <>
                  <button type="button" onClick={qb.onNext} className="flex-1 rounded-full bg-[var(--ink)] px-4 py-3 font-extrabold text-white">
                    {qb.remaining > 0 ? "处理下一条" : "完成，回主页"}
                  </button>
                  {qb.remaining > 0 && (
                    <button type="button" onClick={qb.onNext} className="rounded-full border-2 border-[var(--ink)] bg-white px-4 py-3 font-bold">
                      跳过这条
                    </button>
                  )}
                </>
              )}
            </div>
          </section>
        )}

        {!r.ok ? (
          <div className="flex flex-col gap-3">
            {playingFormatUrl ? (
              <VideoPreview
                key={playingFormatUrl}
                src={playingFormatUrl}
                poster={r.cover}
                onFail={() => {
                  setPlayingFormatUrl("");
                  props.showToast("这个格式直链播不了，已切回官方播放器。");
                }}
              />
            ) : (
              r.embedUrl && <EmbedPreview src={r.embedUrl} platform={r.platform} />
            )}
            {!r.embedUrl && r.cover && (
              <img
                src={r.cover}
                alt="封面"
                referrerPolicy="no-referrer"
                className="max-h-[45vh] w-full rounded-3xl border-2 border-[var(--ink)] object-cover"
                onError={(e) => ((e.target as HTMLImageElement).style.display = "none")}
              />
            )}
            <section className="rounded-3xl border-2 border-[var(--ink)] bg-white p-5">
              <p className="flex flex-wrap items-center gap-2 text-sm font-bold">
                <span className="rounded-full bg-[var(--theme)] px-2 py-0.5">{r.platform}</span>
                <span className="text-[var(--danger)]">没拿到可下载直链</span>
                {r.author && <span>@{r.author}</span>}
              </p>
              {(r.desc || r.title) && (
                <p className="mt-3 whitespace-pre-wrap leading-relaxed">{r.desc || r.title}</p>
              )}
              {r.note && <p className="mt-2 text-sm text-[var(--dim)]">{r.note}</p>}
              <p className="mt-3 leading-relaxed text-[var(--dim)]">
                {r.error || "没解析出来，换一条链接试试。"}
              </p>
              <p className="mt-3 break-all text-xs text-[var(--dim)]">{r.sourceUrl}</p>
              {(r.formats?.length ?? 0) > 0 && (
                <div className="mt-4 border-t border-[var(--border)] pt-3">
                  <FormatList
                    formats={r.formats}
                    platform={r.platform}
                    author={r.author}
                    title={r.title}
                    playingUrl={playingFormatUrl}
                    onPlay={(url) => setPlayingFormatUrl(url)}
                    guardedDownload={props.guardedDownload}
                  />
                </div>
              )}
              <div className="mt-5 flex flex-col gap-2">
                <a
                  href={r.finalUrl || r.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--theme)] px-4 py-3 font-bold text-[var(--ink)]"
                >
                  打开原链接
                </a>
                {(r.desc || r.title) && (
                  <button
                    type="button"
                    onClick={() => props.copyText(r.desc || r.title, "文案")}
                    className="flex w-full items-center justify-center gap-2 rounded-full border-2 border-[var(--ink)] bg-white px-4 py-3 font-bold"
                  >
                    <Copy size={16} aria-hidden /> 复制文案
                  </button>
                )}
                <button
                  type="button"
                  onClick={props.onReparse}
                  disabled={props.reparsing}
                  className="w-full rounded-full bg-[var(--ink)] px-4 py-3 font-bold text-white disabled:opacity-50"
                >
                  {props.reparsing ? "重新解析中…" : "再试一次"}
                </button>
              </div>
            </section>
          </div>
        ) : (
          <>
            {isImages && r.images.length === 1 ? (
              <GalleryPreview images={r.images} onOpen={setLightboxIndex} />
            ) : isImages && r.images.length > 1 ? null : (
              <>
                {(() => {
                  const direct = playingFormatUrl || r.videoUrl;
                  const showDirect = Boolean(direct) && !preferEmbed &&
                    !(!playingFormatUrl && /\.m3u8(\?|$)/i.test(direct) && r.embedUrl);
                  return (
                    <>
                      {showDirect && (
                        <div>
                          <VideoPreview
                            key={direct}
                            src={direct}
                            poster={r.cover}
                            onFail={() => {
                              if (r.embedUrl) setPreferEmbed(true);
                            }}
                          />
                          {r.embedUrl && (
                            <button
                              type="button"
                              onClick={() => setPreferEmbed(true)}
                              className="mt-2 w-full rounded-full border-2 border-[var(--border)] bg-white px-4 py-2 text-sm font-bold text-[var(--dim)]"
                            >
                              直链播不了？切官方播放器
                            </button>
                          )}
                        </div>
                      )}
                      {!showDirect && r.embedUrl && (
                        <EmbedPreview src={r.embedUrl} platform={r.platform} />
                      )}
                    </>
                  );
                })()}
              </>
            )}
            {r.images.length > 1 && (
              <>
              <div className="mb-2 flex flex-nowrap items-center gap-2">
                <span className="shrink-0 whitespace-nowrap text-sm font-bold">已选 {selectedList.length} / {r.images.length} 张</span>
                <button type="button"
                  onClick={() => setSelectedImages(selectedList.length === r.images.length ? new Set() : new Set(r.images.map((_, i) => i)))}
                  className="shrink-0 whitespace-nowrap rounded-full border-2 border-[var(--ink)] bg-white px-3 py-1 text-sm font-bold">
                  {selectedList.length === r.images.length ? "全不选" : "全选"}
                </button>
                <span className="ml-auto hidden shrink-0 whitespace-nowrap text-xs text-[var(--dim)] min-[420px]:inline">点图预览 · 点↓只下这张</span>
              </div>
              <div className={`grid gap-2 ${r.images.length <= 6 ? "grid-cols-2" : "grid-cols-3"}`}>
                {(galleryExpanded ? r.images : r.images.slice(0, 6)).map((src, i) => {
                  const picked = selectedImages.has(i);
                  return (
                    <div key={src + i} className="relative">
                      <button
                        type="button"
                        aria-label={`查看图集第 ${i + 1} 张大图`}
                        onClick={() => setLightboxIndex(i)}
                        className="block w-full"
                      >
                        <img
                          src={src}
                          alt={`图集第 ${i + 1} 张`}
                          referrerPolicy="no-referrer"
                          className={`${r.images.length <= 6 ? "aspect-[3/4]" : "aspect-square"} w-full rounded-2xl border-2 object-cover ${
                            picked ? "border-[var(--ink)]" : "border-[var(--border)] opacity-45"
                          }`}
                          onError={(e) => ((e.target as HTMLImageElement).style.display = "none")}
                        />
                      </button>
                      <span className="absolute left-1.5 top-1.5 rounded-full bg-black/60 px-2 py-0.5 text-xs font-bold text-white">
                        {i + 1}
                      </span>
                      <button
                        type="button"
                        role="checkbox"
                        aria-checked={picked}
                        aria-label={`${picked ? "取消选择" : "选择"}第 ${i + 1} 张图片`}
                        onClick={() => toggleImage(i)}
                        style={{ width: 30, height: 30, minWidth: 30, minHeight: 30, padding: 0, flex: "none", boxSizing: "border-box", borderRadius: "50%" }}
                        className={`absolute right-1.5 top-1.5 flex items-center justify-center border-2 shadow ${
                          picked ? "border-white bg-[#2f7fd0] text-white" : "border-white/90 bg-black/35 text-transparent"
                        }`}
                      >
                        <Check size={16} strokeWidth={3.5} aria-hidden />
                      </button>
                      <button
                        type="button"
                        aria-label={`只下载第 ${i + 1} 张图片`}
                        onClick={() => props.guardedDownload(src, mediaFilename({ platform: r.platform, author: r.author, title: r.title, fallback: "图集", url: src, fallbackExt: "jpg", suffix: `_${i + 1}` }), "图片")}
                        className="absolute bottom-1.5 right-1.5 flex h-9 w-9 items-center justify-center rounded-full border-2 border-[var(--ink)] bg-white text-[var(--ink)]"
                      >
                        <Download size={17} aria-hidden />
                      </button>
                    </div>
                  );
                })}
              </div>
              {r.images.length > 6 && (
                <button type="button" onClick={() => setGalleryExpanded((v) => !v)}
                  aria-expanded={galleryExpanded}
                  className="mt-2 w-full whitespace-nowrap rounded-full border-2 border-[var(--ink)] bg-white px-4 py-2.5 text-sm font-extrabold text-[var(--ink)]">
                  {galleryExpanded ? "收起（只显示前 6 张）" : `展开全部 ${r.images.length} 张`}
                </button>
              )}
              </>
            )}
            {!r.videoUrl && r.images.length === 0 && r.cover && (
              <img src={r.cover} alt="封面" referrerPolicy="no-referrer" className="max-h-[50vh] w-full rounded-3xl border-2 border-[var(--ink)] object-cover" />
            )}

            <section className="mt-3 rounded-3xl border-2 border-[var(--ink)] bg-white p-4">
              {(r.videoUrl || r.musicUrl || r.images.length > 0) && (
                <div className="pb-3">
                  <button
                    type="button"
                    onClick={() => oneClickDownload(false)}
                    disabled={oneClickBusy || (isImages && selectedList.length === 0)}
                    className="flex w-full items-center justify-center gap-2 rounded-full bg-[var(--ink)] px-4 py-4 text-lg font-extrabold text-white disabled:opacity-50"
                  >
                    <Download size={20} aria-hidden />
                    {oneClickBusy
                      ? "正在下载…"
                      : isImages
                        ? selectedList.length === 0
                          ? "先勾选要下载的图片"
                          : selectedList.length === 1
                            ? "下载这张图片"
                            : `下载图片（${selectedList.length} 张）`
                        : r.videoUrl
                          ? "一键下载视频+音频"
                          : "一键下载音频"}
                  </button>
                  {isImages && r.musicUrl && includeMusic && selectedList.length > 0 && (
                    <button
                      type="button"
                      onClick={() => oneClickDownload(true)}
                      disabled={oneClickBusy}
                      className="mt-2 flex w-full items-center justify-center gap-2 rounded-full border-2 border-[var(--ink)] bg-white px-4 py-3 font-extrabold text-[var(--ink)] disabled:opacity-50"
                    >
                      <Download size={18} aria-hidden />
                      图片+音乐一起下
                    </button>
                  )}
                  <p className="mt-2 text-center text-xs leading-relaxed text-[var(--dim)]">
                    {isImages && r.images.length > 1 && "勾选要下的图，主按钮只下图片；有音乐时可点图片+音乐一起下。"}
                    {isImages && r.images.length <= 1 && r.musicUrl && "主按钮只下图片；想连背景音乐一起下，点下面那个按钮。"}
                    {isImages && r.images.length <= 1 && !r.musicUrl && "点一次把图片保存到手机。"}
                    {!isImages && r.videoUrl && r.musicUrl && "点一次，视频和背景音乐两个文件一起保存到手机。"}
                    {!isImages && r.videoUrl && !r.musicUrl && "这条没有背景音乐直链，点一次保存视频，并从视频里提取音频一起保存。"}
                    {!isImages && !r.videoUrl && r.musicUrl && "点一次把音频保存到手机。"}
                  </p>
                  <DownloadSteps steps={oneClickSteps} />
                </div>
              )}
              {r.videoUrl && (
                <div className="flex items-center justify-between gap-3 border-t border-[var(--border)] py-3">
                  <span className="font-semibold">{isHls ? "视频（m3u8 流）" : "视频"}</span>
                  <ThemeButton
                    label="下载视频"
                    icon={Download}
                    onClick={() =>
                      props.guardedDownload(
                        r.videoUrl,
                        mediaFilename({ platform: r.platform, author: r.author, title: r.title, fallback: "拾袋视频", url: r.videoUrl, fallbackExt: "mp4" }),
                        "视频",
                      )
                    }
                  />
                </div>
              )}
              {r.musicUrl && (
                <div className="flex items-center justify-between gap-3 border-t border-[var(--border)] py-3">
                  <span className="min-w-0">
                    <span className="block font-semibold">背景音乐</span>
                    {r.musicTitle && <span className="block truncate text-sm text-[var(--dim)]">{r.musicTitle}</span>}
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    {isImages && (
                      <button type="button" role="switch" aria-checked={includeMusic} aria-label="背景音乐一起下载"
                        onClick={() => setIncludeMusic((v) => !v)} className="flex items-center gap-1.5 text-sm font-bold">
                        一起下
                        <span aria-hidden className={`flex h-6 w-11 items-center rounded-full border-2 border-[var(--ink)] px-0.5 ${includeMusic ? "justify-end bg-[var(--theme)]" : "justify-start bg-white"}`}>
                          <span className="h-4 w-4 rounded-full bg-[var(--ink)]" />
                        </span>
                      </button>
                    )}
                    <ThemeButton label="复制" icon={Copy} onClick={() => props.copyText(r.musicUrl, "音乐直链")} />
                    <ThemeButton
                      label="下载"
                      icon={Download}
                      onClick={() =>
                        props.guardedDownload(
                          r.musicUrl,
                          mediaFilename({ platform: r.platform, author: r.author, title: r.musicTitle || r.title, fallback: "背景音乐", url: r.musicUrl, fallbackExt: "mp3" }),
                          "背景音乐",
                        )
                      }
                    />
                  </span>
                </div>
              )}
              {r.musicUrl && (
                <MusicPreview
                  key={r.musicUrl}
                  url={r.musicUrl}
                  filename={mediaFilename({ platform: r.platform, author: r.author, title: r.musicTitle || r.title, fallback: "背景音乐", url: r.musicUrl, fallbackExt: "mp3" })}
                />
              )}
              {!r.musicUrl && r.musicTitle && (
                <div className="border-t border-[var(--border)] py-3">
                  <span className="block font-semibold">背景音乐</span>
                  <span className="block truncate text-sm text-[var(--dim)]">{r.musicTitle}</span>
                  <span className="mt-1 block text-sm leading-relaxed text-[var(--dim)]">
                    {r.videoUrl
                      ? "平台没公开这首歌的直链，下不了原音乐；一键下载会从视频里提取音频。"
                      : "平台没公开这首歌的直链，暂时下不了原音乐。"}
                  </span>
                </div>
              )}
              {r.cover && !isImages && (
                <div className="flex items-center justify-between gap-3 border-t border-[var(--border)] py-3">
                  <span className="flex items-center gap-3 font-semibold">
                    视频封面
                    <img
                      src={r.cover}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="h-12 w-12 rounded-xl object-cover"
                      onError={(e) => ((e.target as HTMLImageElement).style.display = "none")}
                    />
                  </span>
                  <ThemeButton
                    label="保存"
                    icon={Download}
                    onClick={() =>
                      props.guardedDownload(r.cover, mediaFilename({ platform: r.platform, author: r.author, title: r.title, fallback: "封面", url: r.cover, fallbackExt: "jpg", suffix: "_封面" }), "封面")
                    }
                  />
                </div>
              )}
              <button
                type="button"
                onClick={() => props.copyText(r.desc || r.title, "文案")}
                className="mt-2 flex w-full items-center justify-center gap-2 rounded-full border-2 border-[var(--ink)] bg-white px-4 py-3 font-bold"
              >
                <Copy size={17} aria-hidden /> 复制文案
              </button>
              {r.videoUrl && (
                <button
                  type="button"
                  onClick={() => props.copyText(r.videoUrl, "视频直链")}
                  className="mt-2 w-full rounded-full border-2 border-[var(--ink)] px-4 py-3 font-bold"
                >
                  复制视频直链
                </button>
              )}
            </section>

            <section className="mt-4 rounded-3xl border-2 border-[var(--ink)] bg-white p-4">
              <p className="flex flex-wrap items-center gap-2 text-xs font-bold">
                <span className="rounded-full bg-[var(--theme)] px-2 py-0.5">{r.platform}</span>
                <span className="text-[var(--success)]">解析成功</span>
                {r.author && <span className="text-sm">@{r.author}</span>}
              </p>
              <p className="mt-2 whitespace-pre-wrap leading-relaxed">{r.desc || r.title}</p>
              {r.note && (
                <p className="mt-2 rounded-2xl bg-[var(--theme-soft)] px-3 py-2 text-sm leading-relaxed">
                  {r.note}
                </p>
              )}

              {(r.formats?.length ?? 0) > 0 && (
                <div className="mt-4 border-t border-[var(--border)] pt-3">
                  <FormatList
                    formats={r.formats}
                    platform={r.platform}
                    author={r.author}
                    title={r.title}
                    playingUrl={preferEmbed ? "" : playingFormatUrl || r.videoUrl}
                    onPlay={(url) => {
                      setPlayingFormatUrl(url);
                      setPreferEmbed(false);
                    }}
                    guardedDownload={props.guardedDownload}
                  />
                </div>
              )}

              {hasStats && (
                <div className="mt-4 grid grid-cols-5 border-y border-[var(--border)] py-3 text-center">
                  {statCells.map(([label, value]) => (
                    <div key={label}>
                      <p className="text-xs text-[var(--dim)]">{label}</p>
                      <p className="mt-0.5 font-extrabold">{fmtCount(value)}</p>
                    </div>
                  ))}
                </div>
              )}

              {(r.location || r.publishedAt) && (
                <div className="mt-3 space-y-1.5 text-sm">
                  {r.location && (
                    <p>
                      <span className="text-[var(--dim)]">发布地址：</span>
                      {r.location}
                    </p>
                  )}
                  {r.publishedAt && (
                    <p>
                      <span className="text-[var(--dim)]">发布时间：</span>
                      {r.publishedAt}
                    </p>
                  )}
                </div>
              )}
            </section>

            <CommentImagesSection
              result={r}
              guardedDownload={props.guardedDownload}
              wifiOnly={props.wifiOnly}
              showComments={props.showComments}
              onToggleComments={props.onToggleComments}
              setConfirm={props.setConfirm}
              showToast={props.showToast}
            />

            <section className="mt-3 rounded-3xl border-2 border-[var(--ink)] bg-white p-4 text-sm leading-loose text-[var(--dim)]">
              <p>本次已解析 {props.sessionCount} 条</p>
              <p>今天已解析 {props.todayCount} 条</p>
              <p>一共解析了 {props.totalCount} 条</p>
              <p className="text-xs">当前使用的数据源：公开页面直连 + 提取层格式接口</p>
            </section>

            <button
              type="button"
              onClick={props.onReparse}
              disabled={props.reparsing}
              className="mt-4 flex w-full items-center justify-center gap-2 rounded-full border-2 border-[var(--ink)] bg-white px-4 py-3 font-bold disabled:opacity-50"
            >
              <RefreshCw size={16} aria-hidden /> {props.reparsing ? "重新解析中…" : "重新解析这条"}
            </button>
          </>
        )}
      </div>
      {lightboxIndex !== null && r.images.length > 0 && (
        <ImageLightbox
          images={r.images}
          index={lightboxIndex}
          onIndex={setLightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onDownload={(src, i) =>
            props.guardedDownload(src, mediaFilename({ platform: r.platform, author: r.author, title: r.title, fallback: "图集", url: src, fallbackExt: "jpg", suffix: `_${i + 1}` }), "图片")
          }
        />
      )}
    </div>
  );
}


// ---------- 评论区图片（专页） ----------
// 详情页只有一个「评论区图片」按钮，点进去是拾袋自己的干净评论图片页：
// 不是播放页那种视频+评论列表，只有带照片的评论（大图网格卡片、作者、
// 少量文字），纯文字评论不加载不显示；点图放大保存，返回回详情。
// 「看评论区」开关在详情卡片和设置里，记住选择，关掉则不进入不加载。
function CommentImagesSection(props: {
  result: ParseResult;
  guardedDownload: (url: string, filename: string, label: string) => void;
  wifiOnly: boolean;
  showComments: boolean;
  onToggleComments: (v: boolean) => void;
  setConfirm: (c: { title: string; body: string; confirmLabel: string; action: () => void } | null) => void;
  showToast: (msg: string) => void;
}) {
  const r = props.result;
  const [pageOpen, setPageOpen] = useState(false);
  const [state, setState] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [data, setData] = useState<CommentImagesResult | null>(null);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [visibleCount, setVisibleCount] = useState(12);
  const [lightbox, setLightbox] = useState<number | null>(null);
  const [dlSteps, setDlSteps] = useState<DownloadStep[]>([]);
  const [dlBusy, setDlBusy] = useState(false);
  const [dyLoggedIn, setDyLoggedIn] = useState(() => douyinLoginState());
  const resetKey = `${r.platform}|${r.commentRef ?? ""}|${r.sourceUrl}`;
  useEffect(() => {
    setPageOpen(false);
    setState("idle");
    setData(null);
    setSelected(new Set());
    setVisibleCount(12);
    setDlSteps([]);
    setDyLoggedIn(douyinLoginState());
  }, [resetKey]);

  if (r.platform !== "抖音" && r.platform !== "B站" && r.platform !== "微博") return null;
  const images = data?.images ?? [];
  const selectedList = [...selected].filter((i) => i < images.length).sort((a, b) => a - b);
  const toggle = (i: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });

  async function load() {
    setState("loading");
    const got = await fetchCommentImages(r);
    setData(got);
    if (got.error) {
      setState("error");
      return;
    }
    setSelected(new Set(got.images.map((_, i) => i)));
    setVisibleCount(12);
    setState("done");
  }
  async function loginThenLoad() {
    const ok = await douyinOpenQrLogin();
    setDyLoggedIn(ok);
    if (ok) load();
    else props.showToast("还没登录抖音，登录后才能拿评论区图片。");
  }
  function enterPage() {
    setPageOpen(true);
    if (state === "idle") {
      if (r.platform === "抖音" && !dyLoggedIn) loginThenLoad();
      else load();
    }
  }
  function downloadSelected() {
    const doIt = async () => {
      setDlBusy(true);
      const { saved, failed } = await downloadImagesAndMusic(
        {
          platform: r.platform,
          author: r.author,
          title: `${r.title || "作品"} 评论区`,
          images: selectedList.map((i) => (images[i] as { url: string }).url),
          imageNumbers: selectedList.map((i) => i + 1),
          imageTotal: images.length,
          musicTitle: "",
          musicUrl: "",
        },
        setDlSteps,
      );
      setDlBusy(false);
      props.showToast(
        failed ? "有评论图片没下成，看下面每项的原因。" : saved > 1 ? "选中的评论图片都保存到手机啦。" : "已保存到手机。",
      );
    };
    if (props.wifiOnly && onCellular()) {
      props.setConfirm({
        title: "现在是移动网络",
        body: `你开了「仅 WiFi 下载」。下载选中的 ${selectedList.length} 张评论图片会走流量，确定要下吗？`,
        confirmLabel: "用流量下载",
        action: doIt,
      });
    } else {
      doIt();
    }
  }

  return (
    <>
      <section aria-label="评论区图片" className="mt-3 rounded-3xl border-2 border-[var(--ink)] bg-white p-4">
        <div className="flex items-center gap-2">
          <p className="flex flex-1 items-center gap-2 font-extrabold">
            <ImageIcon size={18} aria-hidden /> 评论区图片
            {props.showComments && state === "done" && (
              <span className="rounded-full bg-[var(--theme)] px-2 py-0.5 text-xs font-extrabold text-[var(--ink)]">
                {images.length} 张
              </span>
            )}
          </p>
          <span className="text-sm font-bold text-[var(--dim)]">看评论区</span>
          <Toggle label="看评论区" checked={props.showComments} onChange={props.onToggleComments} />
        </div>
        {props.showComments ? (
          <button
            type="button"
            onClick={enterPage}
            className="mt-3 flex w-full items-center justify-center gap-2 rounded-full bg-[var(--ink)] px-4 py-3.5 font-extrabold text-white"
          >
            <ImageIcon size={18} aria-hidden />
            {r.platform === "抖音" && !dyLoggedIn
              ? "登录抖音（二维码），进评论区"
              : state === "done"
                ? `进评论区看带照片的评论（${images.length} 张）`
                : "进评论区，只看带照片的评论"}
          </button>
        ) : (
          <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
            已关：解析时不加载评论区。打开开关后点按钮进评论区专页，只显示带照片的评论。
          </p>
        )}
      </section>

      {pageOpen && props.showComments && (
        <div className="fixed inset-0 z-[45] flex flex-col bg-[#f7f9fc]" role="dialog" aria-modal="true" aria-label="评论区图片专页">
          <header className="flex items-center gap-2 border-b-2 border-[var(--ink)] bg-white px-3 py-3 pt-safe">
            <button
              type="button"
              onClick={() => setPageOpen(false)}
              aria-label="返回详情"
              className="flex items-center gap-0.5 rounded-full border-2 border-[var(--ink)] bg-white px-3 py-1.5 text-sm font-extrabold"
            >
              <ChevronLeft size={17} aria-hidden /> 返回详情
            </button>
            <div className="min-w-0 flex-1">
              <p className="truncate font-extrabold">评论区图片</p>
              <p className="truncate text-xs text-[var(--dim)]">
                {r.platform} · 只显示带照片的评论，纯文字不显示
              </p>
            </div>
            {state === "done" && (
              <span className="shrink-0 rounded-full bg-[var(--theme)] px-2.5 py-1 text-xs font-extrabold text-[var(--ink)]">
                {images.length} 张
              </span>
            )}
          </header>

          <div className="flex-1 overflow-y-auto px-3 pb-4 pt-3">
            {state === "loading" && (
              <p className="rounded-3xl border-2 border-[var(--ink)] bg-white px-4 py-10 text-center text-sm font-bold">
                正在扫评论找照片…{r.platform === "抖音" ? "后台打开作品页读评论，稍等几秒" : "逐页读热门评论"}
              </p>
            )}
            {state === "error" && data && (
              <div className="rounded-3xl border-2 border-[var(--ink)] bg-white p-4">
                <p className="text-sm leading-relaxed">{data.error}</p>
                <button
                  type="button"
                  onClick={() => (data.needLogin ? loginThenLoad() : load())}
                  className="mt-3 w-full rounded-full bg-[var(--ink)] px-4 py-3 font-extrabold text-white"
                >
                  {data.needLogin ? "打开抖音二维码登录" : "再试一次"}
                </button>
              </div>
            )}
            {state === "done" && data && (
              <>
                <p className="px-1 text-sm text-[var(--dim)]">
                  扫了 {data.scanned} 条评论{data.total != null && data.total > data.scanned ? `（共 ${data.total} 条，只扫热门）` : ""}
                  {images.length ? `，${images.length} 张带照片` : "，没有带照片的"}
                </p>
                {data.note && <p className="mt-1 px-1 text-sm leading-relaxed text-[var(--dim)]">{data.note}</p>}
                {images.length === 0 && (
                  <p className="mt-3 rounded-3xl border-2 border-[var(--ink)] bg-white px-4 py-10 text-center text-sm font-bold">
                    这条的热门评论里没有带照片的。
                  </p>
                )}
                {images.length > 0 && (
                  <>
                    <div className="mt-3 grid grid-cols-2 gap-3">
                      {images.slice(0, visibleCount).map((im, i) => {
                        const picked = selected.has(i);
                        return (
                          <article key={im.url + i} className="overflow-hidden rounded-3xl border-2 border-[var(--ink)] bg-white">
                            <div className="relative">
                              <button
                                type="button"
                                aria-label={`查看评论图片第 ${i + 1} 张大图`}
                                onClick={() => setLightbox(i)}
                                className="block w-full"
                              >
                                <img
                                  src={im.url}
                                  alt={`评论图片第 ${i + 1} 张`}
                                  loading="lazy"
                                  referrerPolicy="no-referrer"
                                  className={`aspect-[4/3] w-full object-cover ${picked ? "" : "opacity-45"}`}
                                  onError={(e) => ((e.target as HTMLImageElement).style.display = "none")}
                                />
                              </button>
                              <span className="absolute left-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-xs font-bold text-white">
                                {i + 1}
                              </span>
                              <button
                                type="button"
                                role="checkbox"
                                aria-checked={picked}
                                aria-label={`${picked ? "取消选择" : "选择"}评论图片第 ${i + 1} 张`}
                                onClick={() => toggle(i)}
                                style={{ width: 30, height: 30, minWidth: 30, minHeight: 30, padding: 0, flex: "none", boxSizing: "border-box", borderRadius: "50%" }}
                                className={`absolute right-2 top-2 flex items-center justify-center border-2 shadow ${
                                  picked ? "border-white bg-[#2f7fd0] text-white" : "border-white/90 bg-black/35 text-transparent"
                                }`}
                              >
                                <Check size={16} strokeWidth={3.5} aria-hidden />
                              </button>
                              <button
                                type="button"
                                aria-label={`只下载评论图片第 ${i + 1} 张`}
                                onClick={() =>
                                  props.guardedDownload(
                                    im.url,
                                    mediaFilename({ platform: r.platform, author: im.author || r.author, title: "评论图片", fallback: "评论图片", url: im.url, fallbackExt: "jpg", suffix: `_${i + 1}` }),
                                    "评论图片",
                                  )
                                }
                                className="absolute bottom-2 right-2 flex h-9 w-9 items-center justify-center rounded-full border-2 border-[var(--ink)] bg-white text-[var(--ink)]"
                              >
                                <Download size={17} aria-hidden />
                              </button>
                            </div>
                            <div className="px-3 py-2.5">
                              <p className="truncate text-sm font-bold">{im.author ? `@${im.author}` : "评论者"}</p>
                              {im.text && (
                                <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-[var(--dim)]">{im.text}</p>
                              )}
                            </div>
                          </article>
                        );
                      })}
                    </div>
                    {images.length > 12 && (
                      <button
                        type="button"
                        onClick={() => setVisibleCount((v) => (v >= images.length ? 12 : Math.min(images.length, v + 12)))}
                        className="mt-3 w-full whitespace-nowrap rounded-full border-2 border-[var(--ink)] bg-white px-4 py-3 text-sm font-extrabold text-[var(--ink)]"
                      >
                        {visibleCount >= images.length
                          ? "收起（只显示前 12 张）"
                          : `加载更多（已显示 ${Math.min(visibleCount, images.length)} / ${images.length} 张）`}
                      </button>
                    )}
                  </>
                )}
                <button
                  type="button"
                  onClick={load}
                  className="mt-3 w-full rounded-full border-2 border-[var(--ink)] bg-white px-4 py-2.5 text-sm font-bold"
                >
                  重新扫一次
                </button>
              </>
            )}
          </div>

          {state === "done" && images.length > 0 && (
            <footer className="border-t-2 border-[var(--ink)] bg-white px-3 py-3 pb-safe">
              <div className="flex items-center gap-2">
                <span className="shrink-0 whitespace-nowrap text-sm font-bold">
                  已选 {selectedList.length} / {images.length} 张
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setSelected(selectedList.length === images.length ? new Set() : new Set(images.map((_, i) => i)))
                  }
                  className="shrink-0 whitespace-nowrap rounded-full border-2 border-[var(--ink)] bg-white px-3 py-1.5 text-sm font-bold"
                >
                  {selectedList.length === images.length ? "全不选" : "全选"}
                </button>
                <button
                  type="button"
                  onClick={downloadSelected}
                  disabled={dlBusy || selectedList.length === 0}
                  className="flex flex-1 items-center justify-center gap-2 rounded-full bg-[var(--ink)] px-4 py-3 font-extrabold text-white disabled:opacity-50"
                >
                  <Download size={18} aria-hidden />
                  {dlBusy ? "正在下载…" : selectedList.length === 0 ? "先勾选图片" : `下载选中（${selectedList.length} 张）`}
                </button>
              </div>
              <DownloadSteps steps={dlSteps} />
            </footer>
          )}
        </div>
      )}

      {pageOpen && lightbox !== null && images.length > 0 && (
        <ImageLightbox
          images={images.map((im) => im.url)}
          index={lightbox}
          onIndex={setLightbox}
          onClose={() => setLightbox(null)}
          onDownload={(src, i) =>
            props.guardedDownload(
              src,
              mediaFilename({ platform: r.platform, author: images[i]?.author || r.author, title: "评论图片", fallback: "评论图片", url: src, fallbackExt: "jpg", suffix: `_${i + 1}` }),
              "评论图片",
            )
          }
        />
      )}
    </>
  );
}

// ---------- 设置 ----------

function SettingRow(props: {
  icon: LucideIcon;
  title: string;
  desc: string;
  right: React.ReactNode;
}) {
  const Icon = props.icon;
  return (
    <div className="flex items-start gap-3 py-4">
      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border-2 border-[var(--ink)] bg-[var(--theme-soft)]">
        <Icon size={19} aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-bold">{props.title}</p>
        <p className="mt-0.5 text-sm leading-relaxed text-[var(--dim)]">{props.desc}</p>
      </div>
      <div className="shrink-0 pt-1">{props.right}</div>
    </div>
  );
}

/** 平台登录独立页：抖音/微博登录集中管理，B站无需登录。
 * 登录态只存手机本地 WebView Cookie，不上传；退出即清本地状态。 */
function PlatformLoginPage(props: {
  showToast: (msg: string) => void;
  onBack: () => void;
}) {
  const [dyLoggedIn, setDyLoggedIn] = useState(() => douyinLoginState());
  const [wbLoggedIn, setWbLoggedIn] = useState(() => weiboLoginState());
  const [confirmLogout, setConfirmLogout] = useState<"" | "douyin" | "weibo">("");

  const card = (
    name: string,
    desc: string,
    loggedIn: boolean | null,
    onLogin: () => Promise<void>,
    onQrLogin: (() => Promise<void>) | null,
    onLogout: () => void,
    key: "douyin" | "weibo" | "bilibili",
  ) => (
    <section key={key} className="mt-3 rounded-3xl border-2 border-[var(--ink)] bg-white p-4">
      <p className="flex items-center gap-2 font-extrabold">
        {name}
        {loggedIn === null ? (
          <span className="rounded-full bg-[var(--theme-soft)] px-2 py-0.5 text-xs font-extrabold">无需登录</span>
        ) : loggedIn ? (
          <span className="rounded-full bg-[var(--theme)] px-2 py-0.5 text-xs font-extrabold text-[var(--ink)]">已登录</span>
        ) : (
          <span className="rounded-full bg-[var(--theme-soft)] px-2 py-0.5 text-xs font-extrabold text-[var(--dim)]">未登录</span>
        )}
      </p>
      <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
        {loggedIn ? `已登录${name}，登录态只存在这台手机本地。点「查看${name}」打开已登录网页确认状态，详情页点「评论区图片」即可扫评论图；不用时可退出登录清除。` : desc}
      </p>
      {loggedIn !== null && (
        <div className="mt-3 flex items-center gap-2">
          <button
            type="button"
            onClick={() => void (loggedIn ? onLogin() : (onQrLogin ?? onLogin)())}
            className="flex-1 rounded-full bg-[var(--ink)] px-4 py-3 font-extrabold text-white"
          >
            {loggedIn ? `查看${name}` : `登录${name}`}
          </button>
          {!loggedIn && onQrLogin && (
            <button
              type="button"
              onClick={() => void onLogin()}
              className="shrink-0 rounded-full border-2 border-[var(--ink)] bg-[var(--theme-soft)] px-3 py-2 text-sm font-bold"
            >
              网页登录
            </button>
          )}
          {loggedIn && (
            <button
              type="button"
              onClick={() => {
                if (confirmLogout !== key) {
                  setConfirmLogout(key as "douyin" | "weibo");
                  return;
                }
                onLogout();
                setConfirmLogout("");
              }}
              className="flex-1 rounded-full border-2 border-[var(--danger)] px-4 py-3 font-bold text-[var(--danger)]"
            >
              {confirmLogout === key ? "确认退出并清除" : "退出登录"}
            </button>
          )}
        </div>
      )}
    </section>
  );

  return (
    <div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-label="返回设置"
          onClick={props.onBack}
          className="flex h-10 w-10 items-center justify-center rounded-full border-2 border-[var(--ink)] bg-white"
        >
          <ChevronLeft size={20} aria-hidden />
        </button>
        <h2 className="text-2xl font-extrabold">平台登录</h2>
      </div>
      <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">
        登录只为了拿评论区图片：抖音不登录拿不到评论图，微博登录后能翻更多页评论。登录状态只存在这台手机本地，不上传；拾袋只在你主动点「评论区图片」时读评论，不会拿你的账号做别的。退出登录会清掉本地状态。
      </p>
      {card(
        "抖音",
        "评论图片要登录态才给。点「网页登录」在网页里扫码或验证码登录，登录好点右上角「保存」把登录态存到手机本地，之后详情页点「评论区图片」就能扫；二维码登录也可以。",
        dyLoggedIn,
        async () => {
          const ok = await douyinOpenLogin();
          setDyLoggedIn(ok);
          setConfirmLogout("");
          props.showToast(ok ? (dyLoggedIn ? "已回到拾袋，抖音仍是登录状态。" : "抖音登录态已保存。") : "还没登录抖音。");
        },
        async () => {
          const ok = await douyinOpenQrLogin();
          setDyLoggedIn(ok);
          setConfirmLogout("");
          props.showToast(ok ? "抖音二维码登录成功。" : "还没登录抖音。");
        },
        () => {
          const still = douyinLogout();
          setDyLoggedIn(still);
          props.showToast(still ? "退出没清干净，再试一次。" : "已退出抖音登录，本地状态已清除。");
        },
        "douyin",
      )}
      {card(
        "微博",
        "不登录也能扫前几页评论；登录微博后评论区图片能翻更多页。",
        wbLoggedIn,
        async () => {
          const ok = await weiboOpenLogin();
          setWbLoggedIn(ok);
          setConfirmLogout("");
          props.showToast(ok ? (wbLoggedIn ? "已回到拾袋，微博仍是登录状态。" : "微博登录成功。") : "还没登录微博。");
        },
        async () => {
          const ok = await weiboOpenQrLogin();
          setWbLoggedIn(ok);
          setConfirmLogout("");
          props.showToast(ok ? "微博二维码登录成功。" : "还没登录微博。");
        },
        () => {
          const still = weiboLogout();
          setWbLoggedIn(still);
          props.showToast(still ? "退出没清干净，再试一次。" : "已退出微博登录，本地状态已清除。");
        },
        "weibo",
      )}
      {card(
        "B站",
        "公开接口直接拿评论区图片，不用登录。",
        null,
        async () => undefined,
        null,
        () => undefined,
        "bilibili",
      )}
    </div>
  );
}

function SettingsTab(props: {
  settings: Settings;
  themeColor: string;
  onPickTheme: (color: string) => void;
  onChange: (next: Settings) => Promise<void>;
  showToast: (msg: string) => void;
  onClearAll: () => void;
}) {
  const s = props.settings;
  const [checking, setChecking] = useState(false);
  const [showPlatformLogin, setShowPlatformLogin] = useState(false);
  const [, setLoginTick] = useState(0);
  // 更新日志折叠：默认只展开当前版（数组第一条），每版可单独展开/收起
  const [expandedChangelog, setExpandedChangelog] = useState<Set<string>>(
    () => new Set(CHANGELOG.length ? [CHANGELOG[0].version] : []),
  );
  const toggleChangelog = (version: string) =>
    setExpandedChangelog((prev) => {
      const next = new Set(prev);
      if (next.has(version)) next.delete(version);
      else next.add(version);
      return next;
    });
  const hsl = hexToHsl(props.themeColor);
  const sliderSat = hsl.s < 12 ? 75 : Math.round(hsl.s);

  if (showPlatformLogin) {
    return (
      <PlatformLoginPage
        showToast={props.showToast}
        onBack={() => {
          setShowPlatformLogin(false);
          setLoginTick((t) => t + 1); // 回设置页刷新入口处登录状态摘要
        }}
      />
    );
  }

  return (
    <div>
      <h2 className="text-2xl font-extrabold">设置</h2>

      <h3 className="mt-5 flex items-center gap-1.5 text-base font-extrabold text-[var(--dim)]">
        <Palette size={17} aria-hidden /> 主题色
      </h3>
      <section className="mt-2 rounded-3xl border-2 border-[var(--ink)] bg-white p-4">
        <p className="text-sm leading-relaxed text-[var(--dim)]">
          点一套预设，或拖滑杆任选颜色——按钮、标签、进度条、选中态会整套跟着换，选好自动保存，下次打开还是它。
        </p>
        <div className="mt-3 grid grid-cols-4 gap-2" role="group" aria-label="预设主题色">
          {THEME_PRESETS.map((preset) => {
            const selected = props.themeColor === preset.color;
            const p = hexToHsl(preset.color);
            return (
              <button
                key={preset.color}
                type="button"
                aria-label={`主题色 ${preset.name}`}
                aria-pressed={selected}
                onClick={() => props.onPickTheme(preset.color)}
                className={`flex flex-col items-center gap-1.5 rounded-2xl border-2 px-1 py-2.5 ${
                  selected ? "border-[var(--ink)] bg-[var(--theme-soft)]" : "border-[var(--border)] bg-white"
                }`}
              >
                <span
                  aria-hidden
                  className="flex h-9 w-9 items-center justify-center rounded-full border-2 border-[var(--ink)]"
                  style={{
                    background: `linear-gradient(135deg, ${hslToHex(p.h, p.s < 12 ? p.s : Math.min(85, Math.max(35, p.s)), 80)} 0 55%, ${preset.color} 55% 100%)`,
                  }}
                >
                  {selected && <Check size={16} strokeWidth={3.5} aria-hidden />}
                </span>
                <span className="text-xs font-bold">{preset.name}</span>
              </button>
            );
          })}
        </div>

        <label className="mt-4 block text-sm font-bold" htmlFor="theme-hue">
          色相 <span className="font-normal text-[var(--dim)]">拖到喜欢的颜色</span>
        </label>
        <input
          id="theme-hue"
          type="range"
          min={0}
          max={360}
          step={1}
          value={Math.round(hsl.h)}
          aria-label="主题色相"
          onChange={(e) => props.onPickTheme(hslToHex(Number(e.target.value), sliderSat, 50))}
          className="theme-range mt-1.5 w-full"
          style={{
            background:
              "linear-gradient(to right,#f00 0%,#ff0 17%,#0f0 33%,#0ff 50%,#00f 67%,#f0f 83%,#f00 100%)",
          }}
        />
        <label className="mt-3 block text-sm font-bold" htmlFor="theme-sat">
          鲜艳度 <span className="font-normal text-[var(--dim)]">越左越淡，越右越浓</span>
        </label>
        <input
          id="theme-sat"
          type="range"
          min={0}
          max={100}
          step={1}
          value={Math.round(hsl.s)}
          aria-label="主题鲜艳度"
          onChange={(e) => props.onPickTheme(hslToHex(hsl.h, Number(e.target.value), 50))}
          className="theme-range mt-1.5 w-full"
          style={{
            background: `linear-gradient(to right, ${hslToHex(hsl.h, 0, 50)}, ${hslToHex(hsl.h, 100, 50)})`,
          }}
        />

        <div className="mt-4 flex items-center gap-3">
          <label className="flex shrink-0 cursor-pointer items-center gap-2 rounded-full border-2 border-[var(--ink)] px-4 py-2 text-sm font-bold">
            精确选色
            <input
              type="color"
              value={props.themeColor}
              aria-label="精确选主题色"
              onChange={(e) => props.onPickTheme(e.target.value)}
              className="h-7 w-9 cursor-pointer rounded-md border border-[var(--border)] bg-white p-0"
            />
          </label>
          <span className="min-w-0 truncate text-sm tabular-nums text-[var(--dim)]">
            当前主色 {props.themeColor.toUpperCase()}
          </span>
        </div>

        <div aria-hidden className="mt-4 rounded-2xl bg-[var(--theme-soft)] p-3">
          <div className="flex items-center gap-2">
            <span className="rounded-full bg-[var(--theme)] px-2.5 py-0.5 text-xs font-extrabold text-[var(--ink)]">
              抖音
            </span>
            <span className="text-sm font-bold">预览效果</span>
            <span className="ml-auto rounded-full bg-[var(--theme)] px-4 py-1.5 text-sm font-bold text-[var(--ink)]">
              下载视频
            </span>
          </div>
          <span className="mt-3 block h-2.5 overflow-hidden rounded-full bg-white">
            <span className="block h-full w-2/3 rounded-full bg-[var(--theme-deep)]" />
          </span>
        </div>
      </section>

      <h3 className="mt-6 text-base font-extrabold text-[var(--dim)]">后台下载</h3>
      <section className="mt-2 divide-y divide-[var(--border)] rounded-3xl border-2 border-[var(--ink)] bg-white px-4">
        <div className="py-4">
          <p className="font-bold">后台继续下载</p>
          <p className="mt-0.5 text-sm leading-relaxed text-[var(--dim)]">
            下载在拾袋里直接保存到手机：应用带正确请求头直连下载，落盘到 Movies / Pictures / Music 的「拾袋」文件夹，不会跳到播放页让你点没反应的下载菜单。下载进度在页面底部卡片实时显示，批量下载逐条进行。
          </p>
        </div>
        <SettingRow
          icon={Wifi}
          title="仅 WiFi 下载"
          desc="开着时用移动网络下载会先问你一句，省流量。"
          right={<Toggle label="仅 WiFi 下载" checked={s.wifiOnly} onChange={(v) => props.onChange({ ...s, wifiOnly: v })} />}
        />
        <SettingRow
          icon={ImageIcon}
          title="看评论区"
          desc="解析详情里显示评论区，只显示带照片的评论，纯文字不加载不显示；关掉则完全不加载评论区。选择会记住。"
          right={<Toggle label="看评论区" checked={s.showComments !== false} onChange={(v) => props.onChange({ ...s, showComments: v })} />}
        />
        <SettingRow
          icon={Bell}
          title="下载通知"
          desc="下载进度在拾袋页面底部的卡片里实时显示；系统通知由手机管，去手机设置里给拾袋打开通知即可。"
          right={
            <button
              type="button"
              onClick={() => props.showToast("在手机「设置 → 应用 → 拾袋 → 通知」里打开即可。")}
              className="rounded-full border-2 border-[var(--ink)] px-4 py-2 text-sm font-bold"
            >
              怎么开
            </button>
          }
        />
        <SettingRow
          icon={BatteryCharging}
          title="电池优化白名单"
          desc="有些手机会杀后台：把拾袋设为「不优化 / 允许后台运行」，锁屏下载更稳。拾袋自己改不了系统设置，按右边提示去手机设置里改。"
          right={
            <button
              type="button"
              onClick={() => props.showToast("手机「设置 → 电池 → 应用耗电管理 → 拾袋」选不优化。")}
              className="rounded-full border-2 border-[var(--ink)] px-4 py-2 text-sm font-bold"
            >
              怎么设
            </button>
          }
        />
      </section>

      <h3 className="mt-6 text-base font-extrabold text-[var(--dim)]">在线更新</h3>
      <section className="mt-2 divide-y divide-[var(--border)] rounded-3xl border-2 border-[var(--ink)] bg-white px-4">
        <SettingRow
          icon={RefreshCw}
          title="自动检查更新"
          desc="打开拾袋时偶尔看一眼有没有新版，有的话弹窗提醒，不会偷偷下载。"
          right={<Toggle label="自动检查更新" checked={s.autoUpdate} onChange={(v) => props.onChange({ ...s, autoUpdate: v })} />}
        />
        <div className="flex items-center justify-between py-4">
          <p className="font-bold">检查更新</p>
          <button
            type="button"
            disabled={checking}
            onClick={() => {
              setChecking(true);
              setTimeout(() => {
                setChecking(false);
                props.showToast(`已是最新版本（${VERSION}）。`);
              }, 700);
            }}
            className="rounded-full border-2 border-[var(--ink)] px-5 py-2 text-sm font-bold disabled:opacity-50"
          >
            {checking ? "检查中…" : "检查"}
          </button>
        </div>
      </section>

      <h3 className="mt-6 text-base font-extrabold text-[var(--dim)]">隐私</h3>
      <section className="mt-2 rounded-3xl border-2 border-[var(--ink)] bg-white px-4">
        <SettingRow
          icon={ShieldCheck}
          title="匿名使用统计"
          desc="默认关。就算打开，这个版本也不会向外发送任何数据——开关只是先记下你的选择。解析记录只存在你自己的拾袋里。"
          right={<Toggle label="匿名使用统计" checked={s.anonStats} onChange={(v) => props.onChange({ ...s, anonStats: v })} />}
        />
      </section>

      <h3 className="mt-6 text-base font-extrabold text-[var(--dim)]">平台登录</h3>
      <button
        type="button"
        onClick={() => setShowPlatformLogin(true)}
        className="mt-2 flex w-full items-center gap-2 rounded-3xl border-2 border-[var(--ink)] bg-white p-4 text-left"
      >
        <span className="flex-1">
          <span className="block font-extrabold">抖音、微博登录管理</span>
          <span className="mt-0.5 block text-sm text-[var(--dim)]">
            抖音{douyinLoginState() ? "已登录" : "未登录"} · 微博{weiboLoginState() ? "已登录" : "未登录"} · B站无需登录。登录态只存手机本地。
          </span>
        </span>
        <ChevronRight size={20} aria-hidden />
      </button>

      <h3 className="mt-6 text-base font-extrabold text-[var(--dim)]">关于</h3>
      <section className="mt-2 rounded-3xl border-2 border-[var(--ink)] bg-white p-4">
        <p className="font-bold">支持的平台（2026-12-26 逐平台实测）</p>
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          应用版不做影视剧集解析：爱奇艺/腾讯视频/优酷/芒果TV/搜狐的剧集链接粘进来会提示去空间版拾袋。会员/付费内容一律不绕，拾袋不破 DRM；除评论区图片需你自愿在应用内登录抖音/微博外，不碰账号 Cookie。
        </p>
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          实测能下视频/图片/音乐：抖音（视频、图集+背景音乐）、快手（视频+音乐）、B站（视频）、网易云音乐、QQ音乐、AcFun（m3u8 流媒体）、TikTok（视频、多图帖+背景音乐）、YouTube（360p 音画合一）、X、Facebook、Instagram、Threads、Pinterest（原图）、Vimeo（多为 m3u8 流媒体）、Twitch 片段、Dailymotion（m3u8 流媒体）、Telegram。还有任意视频/图片/音乐直链文件。
        </p>
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          只能试听/预览：Spotify 只有 30 秒试听片段；SoundCloud 多数曲目不给音频直链，只能用官方播放器试听。Instagram 个别 Reel 公开页不给视频直链时只能下封面，结果里会注明。
        </p>
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          解析在手机本地直连平台公开页：小红书、B站、网易云、QQ音乐等以手机网络实测为准；被登录墙/地区/风控拦下时失败会说明原因，不会假装成功。
        </p>
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          通用解析尝试（未逐一实测，不保证）：知乎、西瓜/头条、皮皮虾、小宇宙、喜马拉雅、微信公众号、豆瓣、百度贴吧、Tumblr、LinkedIn、Snapchat、Rumble、Kick、Niconico、VK，以及带公开媒体的普通网页。
        </p>
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          全部自动识别、整段分享文本自动分解，不用选平台。只解析公开内容：私密帖子、登录墙、地区/年龄限制、付费或 DRM 内容拿不到直链时，拾袋会说明原因，能给官方播放器预览就给预览。Twitch 只下片段，直播和整场回放下不了。
        </p>
        <p className="mt-4 font-bold">隐私</p>
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          解析只读取公开分享页面和平台公开接口，不收集账号、密码和 Cookie。唯一例外是评论区图片：你自愿在应用内登录抖音/微博后，登录态只存在这台手机本地、可在设置「平台登录」里一键退出清除，拾袋只在你主动点时读该作品的公开评论图片。少数平台（如 X）公开页不给内容时，会走公开嵌入接口兜底，只传帖子编号，并在结果里标注。历史、统计和设置都存在这台手机本地，不上传、不与空间版同步，清空前会先问你。保存的内容请仅供个人收藏，转载请尊重原作者。
        </p>
        <p className="mt-4 font-bold">解析超时与中断</p>
        <p className="mt-1 text-sm leading-relaxed text-[var(--dim)]">
          单条和批量每条解析最多等 75 秒：超时还没成功就自动取消并明确提示，不会一直试下去，可以重新解析。解析过程中有显眼的「中断解析」按钮，点一下立即停下当前和剩余的、恢复界面；被你中断的解析不会记进历史。
        </p>
        <p className="mt-4 font-bold">版本</p>
        <p className="mt-1 text-sm text-[var(--dim)]">{VERSION} · 懒羊羊大王制作</p>
        <div className="mt-4 flex items-center justify-between gap-2">
          <p className="font-bold">更新日志</p>
          <button
            type="button"
            onClick={() =>
              setExpandedChangelog(
                expandedChangelog.size >= CHANGELOG.length
                  ? new Set(CHANGELOG.length ? [CHANGELOG[0].version] : [])
                  : new Set(CHANGELOG.map((e) => e.version)),
              )
            }
            className="rounded-full bg-[var(--theme-soft)] px-3 py-1 text-xs font-extrabold text-[var(--ink)]"
          >
            {expandedChangelog.size >= CHANGELOG.length ? "只看当前版" : "展开全部"}
          </button>
        </div>
        <div className="mt-2 flex flex-col gap-2">
          {CHANGELOG.map((entry, i) => {
            const open = expandedChangelog.has(entry.version);
            return (
              <div key={entry.version} className="rounded-2xl bg-[var(--theme-soft)] p-3">
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => toggleChangelog(entry.version)}
                  className="flex w-full items-center gap-2 text-left text-sm font-extrabold"
                >
                  <span>{entry.version}</span>
                  {i === 0 && (
                    <span className="rounded-full bg-[var(--theme)] px-2 py-0.5 text-xs font-extrabold text-[var(--ink)]">当前</span>
                  )}
                  <span className="ml-auto flex items-center gap-1 text-xs font-bold text-[var(--dim)]">
                    {open ? "收起" : "展开"}
                    <ChevronDown
                      size={16}
                      aria-hidden
                      className={`transition-transform duration-200 ${open ? "rotate-180" : ""}`}
                    />
                  </span>
                </button>
                {open && (
                  <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm leading-relaxed text-[var(--dim)]">
                    {entry.items.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
        <details className="mt-4">
          <summary className="cursor-pointer font-bold">免责声明</summary>
          <p className="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-[var(--dim)]">
            {hasAndroid && Android ? Android.getDisclaimerText() : "《拾袋》使用须知与免责声明\n懒羊羊大王制作\n\n1. 本应用永久免费，无广告。"}
          </p>
        </details>
        <button
          type="button"
          onClick={props.onClearAll}
          className="mt-5 flex w-full items-center justify-center gap-2 rounded-full border-2 border-[var(--danger)] px-4 py-3 font-bold text-[var(--danger)]"
        >
          <Trash2 size={16} aria-hidden /> 清空全部数据
        </button>
      </section>

      <p className="mt-6 flex items-center justify-center gap-1 text-center text-sm text-[var(--dim)]">
        懒羊羊大王制作
      </p>
    </div>
  );
}
