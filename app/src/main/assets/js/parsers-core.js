/*
* 拾袋 · 核心调度
* UMD：WebView 里挂全局 ShiDaiParsers.core（同时把工具函数挂到 ShiDaiParsers 上），
* Node 里 module.exports = core 对象。
* 契约见 CONTRACT（解析器契约，见 parsers-core.js 头部说明）。
*
* 导出：
* - extractUrls(text) 从整段分享口令提取全部 http(s) 链接（去重、保序）
* - identifyPlatform(url) 平台名（影视域名返回「影视」，未知返回「通用」）
* - isFilmUrl(url) 是否影视域名（爱奇艺/腾讯视频/优酷/芒果TV/搜狐）
* - filmResult(url) 影视提示结果（type:'film'，不解析）
* - genericParser 通用兜底解析器 {platform:'通用', match, parse}
* - parseUrl(url, ctx, opts) 调度：影视→提示；依次匹配 domestic+foreign；无匹配走通用。
* 75 秒超时由调用方控制；ctx.signal.cancelled 时尽快中止。
* - probe(ctx, url, headers) 直链探活工具
*/
(function (root, factory) {
var api = factory(root);
if (typeof module === 'object' && module.exports) {
module.exports = api;
}
if (root) {
root.ShiDaiParsers = root.ShiDaiParsers || {};
root.ShiDaiParsers.core = api;
// 方便界面层直接 ShiDaiParsers.parseUrl(...) 调用
Object.keys(api).forEach(function (k) {
if (root.ShiDaiParsers[k] === undefined) root.ShiDaiParsers[k] = api[k];
});
}
})(typeof self!== 'undefined'? self: this, function (root) {
'use strict';

var UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
var UA_MOBILE = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';

function isObj(v) { return!!v && typeof v === 'object' &&!Array.isArray(v);}
function str(v) { return typeof v === 'string'? v: (v == null? '': String(v));}
function num(v) {
if (typeof v === 'number' && isFinite(v)) return v;
if (typeof v === 'string' && v.trim()!== '' && isFinite(Number(v))) return Number(v);
return null;
}
function hostOf(url) {
try { return new URL(url).hostname.toLowerCase();} catch (e) { return '';}
}
function hostIs(url, domains) {
var h = hostOf(url);
for (var i = 0; i < domains.length; i++) {
if (h === domains[i] || h.slice(-(domains[i].length + 1)) === '.' + domains[i]) return true;
}
return false;
}
function unescapeHtml(s) {
return str(s)
.replace(/&quot;/g, '"').replace(/&#0?34;/g, '"')
.replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
.replace(/&lt;/g, '<').replace(/&gt;/g, '>')
.replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCodePoint(parseInt(h, 16));})
.replace(/&#(\d+);/g, function (_, d) { return String.fromCodePoint(Number(d));})
.replace(/&amp;/g, '&');
}
function unescapeDeep(s) {
var out = str(s);
for (var i = 0; i < 3; i++) {
var next = unescapeHtml(out)
.replace(/\\u002[fF]/g, '/')
.replace(/\\u0026/g, '&')
.replace(/\\\//g, '/');
if (next === out) break;
out = next;
}
return out;
}
function metaContent(html, prop) {
if (!html) return '';
var escaped = prop.replace(/[:]/g, '\\:');
var re1 = new RegExp('<meta[^>]+(?:property|name)=["\']' + escaped + '["\'][^>]+content=["\']([^"\']*)["\']', 'i');
var re2 = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']' + escaped + '["\']', 'i');
var m = html.match(re1) || html.match(re2);
return m? unescapeHtml(m[1]): '';
}
function checkCancel(ctx) {
if (ctx && ctx.signal && ctx.signal.cancelled) {
var e = new Error('已取消');
e.cancelled = true;
throw e;
}
}
function log(ctx, stage) {
if (ctx && typeof ctx.log === 'function') {
try { ctx.log(stage);} catch (e) { /* ignore */}
}
}
function baseResult(platform, sourceUrl) {
return {
platform: platform,
type: 'video',
title: '',
author: '',
desc: '',
cover: '',
publishedAt: '',
stats: { likes: null, comments: null, shares: null, collects: null},
videos: [],
images: [],
audio: null,
sourceUrl: sourceUrl,
note: ''
};
}

/* ---------------- 链接提取 ---------------- */

// 从整段分享口令里提取全部 http(s) 链接：处理中文标点粘连、括号包裹、&amp; 转义
function extractUrls(text) {
if (!text) return [];
var cleaned = str(text).replace(/&amp;/g, '&');
var re = /https?:\/\/[^\s<>"'“”‘’《》【】「」『』，。；：！？、）］｝·…—]+/gi;
var out = [];
var seen = new Set();
var m;
while ((m = re.exec(cleaned))!== null) {
var u = m[0];
// 去掉尾部粘连的标点/括号（分享口令常见：链接后面跟 。，）等）
u = u.replace(/[，。；：！？、·…—]+$/g, '');
u = u.replace(/[.,;:!?]+$/g, '');
// 括号配平：尾部)]} 若在链接内没有对应的开括号就去掉
var pairs = { ')': '(', ']': '[', '}': '{'};
while (u.length && pairs[u[u.length - 1]]) {
var close = u[u.length - 1];
var opens = u.split(pairs[close]).length - 1;
var closes = u.split(close).length - 1;
if (closes > opens) u = u.slice(0, -1);
else break;
}
u = u.replace(/[，。；：！？、]+$/g, '');
if (!/^https?:\/\/[^\s/]+/.test(u)) continue;
try { new URL(u);} catch (e) { continue;}
if (!seen.has(u)) { seen.add(u); out.push(u);}
}
return out;
}

/* ---------------- 平台识别 / 影视域名 ---------------- */

var FILM_DOMAINS = ['iqiyi.com', 'v.qq.com', 'youku.com', 'mgtv.com', 'tv.sohu.com'];
function isFilmUrl(url) {
return hostIs(url, FILM_DOMAINS);
}

// 顺序即优先级；pinterest 多国域名用正则单独处理
var PLATFORM_HOSTS = [
['抖音', ['douyin.com', 'iesdouyin.com']],
['小红书', ['xiaohongshu.com', 'xhslink.com']],
['快手', ['kuaishou.com', 'gifshow.com']],
['B站', ['bilibili.com', 'b23.tv']],
['微博', ['weibo.com', 'weibo.cn']],
['AcFun', ['acfun.cn']],
['西瓜视频', ['ixigua.com']],
['网易云音乐', ['music.163.com', 'y.music.163.com']],
['QQ音乐', ['y.qq.com']],
['TikTok', ['tiktok.com']],
['X', ['x.com', 'twitter.com', 'fixupx.com', 'fxtwitter.com', 'vxtwitter.com']],
['YouTube', ['youtube.com', 'youtu.be', 'youtube-nocookie.com']],
['Instagram', ['instagram.com', 'instagr.am']],
['Facebook', ['facebook.com', 'fb.watch', 'fb.com']],
['Threads', ['threads.net', 'threads.com']],
['Reddit', ['reddit.com', 'redd.it']],
['Vimeo', ['vimeo.com']],
['Telegram', ['t.me', 'telegram.me', 'telegram.dog']],
['Dailymotion', ['dailymotion.com', 'dai.ly']],
['Twitch', ['twitch.tv']]
];
function identifyPlatform(url) {
if (!url ||!hostOf(url)) return '通用';
if (isFilmUrl(url)) return '影视';
if (/(^|\.)pinterest\.[a-z.]+$/.test(hostOf(url)) || hostIs(url, ['pin.it'])) return 'Pinterest';
for (var i = 0; i < PLATFORM_HOSTS.length; i++) {
if (hostIs(url, PLATFORM_HOSTS[i][1])) return PLATFORM_HOSTS[i][0];
}
return '通用';
}

function filmResult(url) {
var result = baseResult('影视', url);
result.type = 'film';
result.title = '影视链接';
result.desc = '这是爱奇艺/腾讯视频/优酷/芒果TV/搜狐的影视链接';
result.note = '应用版不做影视解析（不碰会员/DRM），请去空间版拾袋看影视，或打开原链接在官方 App 里看';
return result;
}

/* ---------------- 探活工具 ---------------- */

/*
* probe(ctx, url, headers) -> Promise<{ok,status,contentType,contentLength,finalUrl,url}>
* 判定可用：状态 2xx/3xx 且 content-type 是媒体（video/audio/image/m3u8/mpd/octet-stream），
* 或 URL 本身是.m3u8/.mpd 清单且返回的不是 HTML。403/HTML 不算直链。
*/
function probe(ctx, url, hdrs) {
checkCancel(ctx);
if (!url ||!/^https?:\/\//.test(url)) {
return Promise.resolve({ ok: false, status: 0, contentType: '', contentLength: null, finalUrl: url, url: url});
}
var headers = hdrs || { 'User-Agent': UA_DESKTOP, 'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8'};
return ctx.http.head(url, headers).then(function (r) {
checkCancel(ctx);
r = r || {};
var ct = str(r.contentType).toLowerCase();
var status = num(r.status) || 0;
var isPlaylist = /\.(m3u8|mpd)(\?|$)/i.test(url) || /mpegurl|dash\+xml/.test(ct);
var isMedia = /^(video|audio|image)\//.test(ct) ||
/mpegurl|dash\+xml|octet-stream/.test(ct) ||
(isPlaylist && ct.indexOf('text/html') < 0);
return {
ok: status >= 200 && status < 400 && isMedia,
status: status,
contentType: ct,
contentLength: num(r.contentLength),
finalUrl: r.finalUrl || url,
url: url
};
}).catch(function (e) {
if (e && e.cancelled) throw e;
return { ok: false, status: 0, contentType: '', contentLength: null, finalUrl: url, url: url};
});
}

/* ---------------- 通用兜底解析器 ---------------- */

function mimeOf(url, fallback) {
if (/\.m3u8(\?|$)/i.test(url)) return 'application/x-mpegurl';
if (/\.mpd(\?|$)/i.test(url)) return 'application/dash+xml';
if (/\.webm(\?|$)/i.test(url)) return 'video/webm';
if (/\.mov(\?|$)/i.test(url)) return 'video/quicktime';
return fallback || 'video/mp4';
}
function deepFind(rootObj, predicate, limit) {
var out = [];
var queue = [rootObj];
var seen = new Set();
var guard = 0;
while (queue.length && out.length < (limit || 5) && guard < 100000) {
var cur = queue.shift();
guard++;
if (!cur || typeof cur!== 'object' || seen.has(cur)) continue;
seen.add(cur);
if (isObj(cur) && predicate(cur)) out.push(cur);
if (Array.isArray(cur)) {
for (var i = 0; i < cur.length; i++) queue.push(cur[i]);
} else {
for (var k in cur) {
if (Object.prototype.hasOwnProperty.call(cur, k)) queue.push(cur[k]);
}
}
}
return out;
}

var genericParser = {
platform: '通用',
match: function () { return true;},
parse: function (ctx) {
var url = ctx.url;
var result = baseResult('通用', url);
log(ctx, '没有专用解析器，正在用通用解析读页面…');
checkCancel(ctx);
var headers = { 'User-Agent': UA_DESKTOP, 'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8'};
return ctx.http.get(url, headers).then(function (r) {
checkCancel(ctx);
r = r || {};
var finalUrl = r.finalUrl || url;
result.sourceUrl = finalUrl;
var ct = str(r.contentType).toLowerCase();
// 链接本身就是媒体文件
if (/^(video|audio|image)\//.test(ct) && r.status >= 200 && r.status < 400) {
result.title = decodeURIComponent(finalUrl.split('/').pop().split('?')[0] || '媒体文件');
result.note = '通用解析：链接本身就是媒体文件';
if (ct.indexOf('video/') === 0) {
result.videos = [{ url: finalUrl, quality: '', label: '直链视频', mime: ct.split(';')[0]}];
result.type = 'video';
} else if (ct.indexOf('audio/') === 0) {
result.audio = { url: finalUrl, title: result.title, author: ''};
result.type = 'audio';
} else {
result.images = [finalUrl];
result.cover = finalUrl;
result.type = 'images';
}
return result;
}
var html = r.body || '';
if (!html || r.status >= 400) {
throw new Error('被平台拦截：通用解析没打开这个页面（HTTP ' + (r.status || 0) + '），可能是登录墙或地区限制');
}
result.title = metaContent(html, 'og:title');
result.desc = metaContent(html, 'og:description') || metaContent(html, 'description');
result.cover = metaContent(html, 'og:image') || metaContent(html, 'twitter:image');
result.author = metaContent(html, 'og:site_name') || metaContent(html, 'author');
if (!result.title) {
var tm = html.match(/<title[^>]*>([^<]+)<\/title>/i);
result.title = tm? unescapeHtml(tm[1]).trim(): '';
}
if (!result.desc) result.desc = result.title;
result.publishedAt = str(metaContent(html, 'article:published_time')).replace('T', ' ').slice(0, 19);

var videoUrls = [], imageUrls = [], audioUrls = [];
function addVideo(u, label) {
if (u && /^https?:\/\//.test(u) && videoUrls.indexOf(u) < 0) {
videoUrls.push({ url: u, label: label});
}
}
// 1) og:video / twitter:player:stream
addVideo(metaContent(html, 'og:video:secure_url') || metaContent(html, 'og:video'), 'og:video');
addVideo(metaContent(html, 'twitter:player:stream'), 'twitter:stream');
// 2) JSON-LD VideoObject/AudioObject/ImageObject
var ldRe = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
var lm;
while ((lm = ldRe.exec(html))!== null) {
var data = null;
try { data = JSON.parse(lm[1].trim());} catch (e) { data = null;}
if (!data) continue;
var nodes = deepFind(data, function (o) {
return typeof o['@type'] === 'string' &&
/VideoObject|AudioObject|ImageObject/.test(o['@type']) &&
(typeof o.contentUrl === 'string' || typeof o.url === 'string');
}, 10);
nodes.forEach(function (node) {
var content = str(node.contentUrl) || str(node.url);
if (!content) return;
if (/VideoObject/.test(node['@type'])) addVideo(content, 'JSON-LD 视频');
else if (/AudioObject/.test(node['@type'])) audioUrls.push(content);
else imageUrls.push(content);
if (!result.title && node.name) result.title = str(node.name);
if (!result.cover && node.thumbnailUrl) {
result.cover = Array.isArray(node.thumbnailUrl)? str(node.thumbnailUrl[0]): str(node.thumbnailUrl);
}
if (!result.publishedAt && node.uploadDate) {
result.publishedAt = str(node.uploadDate).replace('T', ' ').slice(0, 19);
}
});
}
// 3) 页面内 mp4/m3u8/webm 直链（过滤静态资源与脚本）
var plain = unescapeDeep(html);
plain.replace(/(https?:\/\/[^\s"'<>\\]+?\.(?:mp4|m3u8|webm|mov)(?:\?[^\s"'<>\\]*)?)/gi,
function (_, u) {
if (!/\.js(\?|$)|analytics|tracker/.test(u)) addVideo(u, '页面直链');
return _;
});
if (result.cover) imageUrls.push(result.cover);

var videos = videoUrls.slice(0, 6).map(function (v) {
return {
url: v.url,
quality: '',
label: v.label + (/\.m3u8(\?|$)/i.test(v.url)? ' · 流媒体清单': ''),
mime: mimeOf(v.url)
};
});
var images = [];
imageUrls.forEach(function (u) {
if (u && images.indexOf(u) < 0) images.push(u);
});
images = images.slice(0, 10);
var audio = audioUrls.length
? { url: audioUrls[0], title: result.title || '音频', author: result.author}
: null;

log(ctx, '通用解析正在探活直链…');
return Promise.all([
Promise.all(videos.map(function (v) {
return probe(ctx, v.url, headers).then(function (p) { return p.ok? v: null;});
})),
Promise.all(images.map(function (u) {
return probe(ctx, u, headers).then(function (p) { return p.ok? u: null;});
})),
audio? probe(ctx, audio.url, headers).then(function (p) { return p.ok? audio: null;})
: Promise.resolve(null)
]).then(function (res) {
result.videos = res[0].filter(Boolean);
result.images = res[1].filter(Boolean);
result.audio = res[2];
var removed = (videos.length - result.videos.length) +
(images.length - result.images.length);
var notes = ['通用解析：从页面公开标签（og:video/JSON-LD 等）和页面直链提取，不保证完整'];
if (!result.videos.length && result.images.length) {
notes.push('只拿到封面/图片，没找到可下载的视频直链');
}
if (removed > 0) notes.push('有 ' + removed + ' 条直链探活失败（403 或不是媒体文件），已剔除');
result.note = notes.join('；');
if (!result.cover) result.cover = result.images[0] || '';
if (!result.videos.length &&!result.images.length &&!result.audio) {
throw new Error('通用解析没找到可下载的视频或图片，这个页面可能需要登录或用脚本加载媒体');
}
// 只有封面图时不要把视频帖误报成图集之外的类型；分类如实
if (result.videos.length && result.images.length > 1) result.type = 'mixed';
else if (result.videos.length) { result.type = 'video'; result.images = [];}
else if (result.images.length) result.type = 'images';
else result.type = 'audio';
return result;
});
});
}
};

/* ---------------- 调度 ---------------- */

function normalizeParsers(mod) {
if (Array.isArray(mod)) return mod;
if (isObj(mod)) {
if (Array.isArray(mod.domestic)) return mod.domestic;
if (Array.isArray(mod.foreign)) return mod.foreign;
if (Array.isArray(mod.parsers)) return mod.parsers;
if (Array.isArray(mod.default)) return mod.default;
}
return [];
}
function collectParsers(opts) {
if (opts && Array.isArray(opts.parsers)) return opts.parsers;
var list = [];
// WebView：读全局（与加载顺序无关，调用时才取）
var globalParsers = root && root.ShiDaiParsers? root.ShiDaiParsers: null;
if (globalParsers) {
list = list.concat(normalizeParsers(globalParsers.domestic));
list = list.concat(normalizeParsers(globalParsers.foreign));
}
// Node：require 同目录的 domestic/foreign（文件不存在就跳过）
if (!list.length && typeof module === 'object' && typeof require === 'function') {
try { list = list.concat(normalizeParsers(require('./parsers-domestic.js')));} catch (e) { /* 未就绪 */}
try { list = list.concat(normalizeParsers(require('./parsers-foreign.js')));} catch (e) { /* 未就绪 */}
}
return list;
}

/*
* parseUrl(url, ctx, opts?)
* - 影视域名直接返回 film 提示结果，不解析
* - 依次用 domestic + foreign 解析器 match，命中就用它（报错如实抛出，不悄悄降级通用）
* - 无命中走通用兜底
* - 75 秒超时由调用方控制（到点置 ctx.signal.cancelled = true 并放弃等待）；
* 本函数在每个阶段检查 cancelled，尽快中止并抛 err.cancelled = true 的错误。
* - opts.parsers 可注入自定义解析器数组（测试用）。
*/
function parseUrl(url, ctx, opts) {
ctx = ctx || {};
var runCtx = {};
Object.keys(ctx).forEach(function (k) { runCtx[k] = ctx[k];});
runCtx.url = url;
if (!runCtx.signal) runCtx.signal = { cancelled: false};
return Promise.resolve().then(function () {
checkCancel(runCtx);
if (!url ||!/^https?:\/\//i.test(url)) {
throw new Error('这不是有效的 http 链接，复制完整链接再粘');
}
if (isFilmUrl(url)) {
log(runCtx, '这是影视链接，应用版不解析');
return filmResult(url);
}
var parsers = collectParsers(opts);
for (var i = 0; i < parsers.length; i++) {
var parser = parsers[i];
if (!parser || typeof parser.match!== 'function' || typeof parser.parse!== 'function') continue;
var matched = false;
try { matched =!!parser.match(url);} catch (e) { matched = false;}
if (matched) {
log(runCtx, '已识别为 ' + (parser.platform || identifyPlatform(url)) + '，开始解析…');
return Promise.resolve(parser.parse(runCtx)).then(function (result) {
checkCancel(runCtx);
return result;
});
}
}
log(runCtx, '未识别平台，使用通用解析…');
return genericParser.parse(runCtx);
});
}

return {
extractUrls: extractUrls,
identifyPlatform: identifyPlatform,
isFilmUrl: isFilmUrl,
filmResult: filmResult,
genericParser: genericParser,
parseUrl: parseUrl,
probe: probe
};
});
