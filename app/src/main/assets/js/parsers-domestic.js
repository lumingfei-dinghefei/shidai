/*
 * 拾袋 · 国内平台解析器（parsers-domestic.js）
 * UMD：WebView 里挂全局 ShiDaiParsers.domestic（数组），Node 里 module.exports = 同一数组。
 * 契约见 ~/workspace/shi-dai-app/CONTRACT.md。
 *
 * 规矩：
 * - 只抓公开页面 / 公开接口，不带账号 Cookie，不绕会员 / DRM / 付费墙。
 *   （例外：抖音评论区图片走原生 WebView，用户自愿在应用内登录，登录态只存手机本地，
 *   不经过本文件；B站/微博评论图仍是公开接口匿名获取。）
 * - 先分类（视频 / 图集+背景音乐 / 音频）再提取；封面+音频当图集，绝不把音频当视频直链。
 * - 每条直链都用 ctx.http.head 探活，确认 content-type 是媒体才保留；403 / HTML 剔除并写进 note。
 * - 被登录墙 / 地区 / 风控拦时 throw new Error('被平台拦截：具体原因')，界面如实显示。
 * - 解析逻辑按「手机国内网络直连」设计；海外机房 IP 被拦的路径在错误信息里注明。
 */
(function (root, factory) {
  var parsers = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = parsers;
  } else {
    root.ShiDaiParsers = root.ShiDaiParsers || {};
    root.ShiDaiParsers.domestic = parsers;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var UA_MOBILE = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
  var UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

  /* ---------------- 通用小工具 ---------------- */

  function hostOf(url) {
    var m = String(url || '').match(/^https?:\/\/([^\/:?#]+)/i);
    return m ? m[1].toLowerCase() : '';
  }
  function hostIs(url, domains) {
    var h = hostOf(url);
    for (var i = 0; i < domains.length; i++) {
      if (h === domains[i] || h.slice(-(domains[i].length + 1)) === '.' + domains[i]) return true;
    }
    return false;
  }
  function checkCancel(ctx) {
    if (ctx && ctx.signal && ctx.signal.cancelled) throw new Error('已取消');
  }
  function log(ctx, text) {
    if (ctx && typeof ctx.log === 'function') { try { ctx.log(text); } catch (e) {} }
  }
  function get(ctx, url, headers) {
    checkCancel(ctx);
    return ctx.http.get(url, headers || {}).then(function (r) {
      checkCancel(ctx);
      return r || { status: 0, finalUrl: url, contentType: '', body: '' };
    });
  }
  function httpsify(u) {
    if (!u) return '';
    u = String(u).replace(/&amp;/g, '&').trim();
    if (u.indexOf('//') === 0) u = 'https:' + u;
    if (u.indexOf('http://') === 0) u = 'https://' + u.slice(7);
    return u;
  }
  function decodeEntities(s) {
    return String(s == null ? '' : s)
      .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&')
      .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(parseInt(n, 10)); })
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, n) { return String.fromCharCode(parseInt(n, 16)); });
  }
  function stripHtml(s) {
    return decodeEntities(String(s == null ? '' : s)
      .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, '')).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  function parseCount(v) {
    if (v == null) return 0;
    if (typeof v === 'number') return Math.round(v);
    var s = String(v).replace(/,/g, '').trim();
    var m = s.match(/([\d.]+)\s*(万|亿|w|k)?/i);
    if (!m) return 0;
    var n = parseFloat(m[1]);
    if (m[2] === '万' || m[2] === 'w' || m[2] === 'W') n *= 10000;
    else if (m[2] === '亿') n *= 100000000;
    else if (m[2] === 'k' || m[2] === 'K') n *= 1000;
    return Math.round(n) || 0;
  }
  function isoTime(v) {
    if (!v) return '';
    var t;
    if (typeof v === 'number' || /^\d+$/.test(String(v))) {
      t = Number(v);
      if (t < 100000000000) t *= 1000; // 秒 -> 毫秒
    } else {
      t = Date.parse(String(v).replace(/\+0800/, '+08:00'));
    }
    if (!t || isNaN(t)) return '';
    try { return new Date(t).toISOString(); } catch (e) { return ''; }
  }
  function uniq(arr) {
    var seen = {}, out = [];
    (arr || []).forEach(function (x) { if (x && !seen[x]) { seen[x] = 1; out.push(x); } });
    return out;
  }
  function firstUrl(list) {
    if (!list) return '';
    if (typeof list === 'string') return httpsify(list);
    for (var i = 0; i < list.length; i++) if (list[i]) return httpsify(list[i]);
    return '';
  }
  // 深度找第一个满足 pred 的对象（防环、限深）
  function findDeep(obj, pred, depth, seen) {
    if (!obj || typeof obj !== 'object') return null;
    depth = depth || 0; seen = seen || [];
    if (depth > 14 || seen.indexOf(obj) >= 0) return null;
    seen.push(obj);
    try { if (!Array.isArray(obj) && pred(obj)) return obj; } catch (e) {}
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
      var r = findDeep(obj[keys[i]], pred, depth + 1, seen);
      if (r) return r;
    }
    return null;
  }
  // 从 HTML 里抠 window.NAME = {...} / var NAME = {...} 的 JSON（括号配平，尊重字符串）
  function extractAssignedJson(html, name) {
    if (!html) return null;
    var re = new RegExp('(?:window\\.|var\\s+|let\\s+|const\\s+)?' + name.replace(/\$/g, '\\$') + '\\s*=\\s*');
    var m = re.exec(html);
    if (!m) return null;
    var start = m.index + m[0].length;
    // 微博 $render_data 形如 [{...}][0]，抖音/小红书是 {...}
    var open = html[start];
    if (open !== '{' && open !== '[') return null;
    var close = open === '{' ? '}' : ']';
    var depth = 0, inStr = false, esc = false;
    for (var i = start; i < html.length; i++) {
      var c = html[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          var text = html.slice(start, i + 1);
          return tryParseJson(text);
        }
      }
    }
    return null;
  }
  function tryParseJson(text) {
    if (!text) return null;
    var t = String(text).trim();
    try { return JSON.parse(t); } catch (e) {}
    // 小红书 __INITIAL_STATE__ 里有裸 undefined
    try { return JSON.parse(t.replace(/:undefined/g, ':null').replace(/,undefined/g, ',null')); } catch (e) {}
    // 抖音 RENDER_DATA 是 URL 编码的 JSON
    try { return JSON.parse(decodeURIComponent(t)); } catch (e) {}
    return null;
  }
  function extractScriptJson(html, id) {
    if (!html) return null;
    var re = new RegExp('<script[^>]*id=["\']' + id + '["\'][^>]*>([\\s\\S]*?)</script>', 'i');
    var m = html.match(re);
    return m ? tryParseJson(m[1].trim()) : null;
  }
  function metaContent(html, prop) {
    if (!html) return '';
    var re = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]+content=["\']([^"\']*)["\']', 'i');
    var m = html.match(re);
    if (!m) {
      re = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']' + prop + '["\']', 'i');
      m = html.match(re);
    }
    return m ? decodeEntities(m[1]) : '';
  }
  function blocked(reason) { return new Error('被平台拦截：' + reason); }
  var OVERSEAS = '（当前为机房/海外 IP 时常见，手机国内网络直连可能可用）';

  function mkResult(platform, sourceUrl) {
    return {
      platform: platform, type: 'mixed', title: '', author: '', desc: '', cover: '',
      publishedAt: '', stats: { likes: 0, comments: 0, shares: 0, collects: 0 },
      videos: [], images: [], audio: null, sourceUrl: sourceUrl, note: ''
    };
  }
  function addNote(result, note) {
    if (!note) return;
    result.note = result.note ? result.note + '；' + note : note;
  }

  /* ---------------- 直链探活 ---------------- */
  // kind: 'video' | 'audio' | 'image'。确认 status 200/206 且 content-type 是媒体。
  function probe(ctx, url, headers, kind) {
    checkCancel(ctx);
    return ctx.http.head(url, headers || {}).then(function (r) {
      r = r || {};
      var ct = String(r.contentType || '').toLowerCase().split(';')[0].trim();
      var okStatus = r.status === 200 || r.status === 206;
      var okType = false;
      if (kind === 'video') okType = ct.indexOf('video/') === 0 || ct === 'application/vnd.apple.mpegurl' || ct === 'application/x-mpegurl';
      else if (kind === 'audio') okType = ct.indexOf('audio/') === 0 || ct === 'video/mp4'; // B站 DASH 音轨是 audio/mp4，个别 CDN 报 video/mp4
      else if (kind === 'image') okType = ct.indexOf('image/') === 0;
      if (ct === 'application/octet-stream' && okStatus) okType = true; // 个别 CDN 不给具体类型，靠状态码+大小
      return {
        ok: !!(okStatus && okType), status: r.status || 0, contentType: ct,
        contentLength: r.contentLength || 0, finalUrl: r.finalUrl || url
      };
    }).catch(function (e) {
      return { ok: false, status: 0, contentType: '', contentLength: 0, finalUrl: url, error: String(e && e.message || e) };
    });
  }

  // 统一收尾：探活直链，剔除 403/HTML，定 type。headers 为该平台探活/下载所需请求头。
  // 视频按顺序探：同一清晰度已有一条探活通过，就不再探它的备用线路（省时，也避免把未探的备用链留下）。
  // 图片 ≤12 张全探；>12 张抽探首尾共 5 张（同图集同 CDN 签名规则），其余同源保留并在 note 注明，
  // 避免几十张图在 WebView 同步桥里串行探活把 75 秒超时耗光；下载时逐张仍会校验成败。
  function finalize(ctx, result, headers) {
    headers = headers || {};
    log(ctx, '探活直链');
    var hadMedia = result.videos.length || result.images.length || result.audio;
    var removed = [];

    var okQuality = {};
    var keptVideos = [];
    var videoChain = Promise.resolve();
    result.videos.slice(0, 8).forEach(function (v) {
      videoChain = videoChain.then(function () {
        if (okQuality[v.quality]) return null; // 同清晰度已有可用直链，备用线路直接丢弃
        return probe(ctx, v.url, v.headers || headers, 'video').then(function (p) {
          if (p.ok) {
            v.mime = p.contentType; v.size = p.contentLength;
            if (p.finalUrl) v.url = p.finalUrl;
            okQuality[v.quality] = 1;
            keptVideos.push(v);
          } else {
            removed.push('视频直链探活失败（HTTP ' + p.status + (p.contentType ? ' ' + p.contentType : '') + '）');
          }
        });
      });
    });

    var allImages = result.images.slice(0, 40);
    if (result.images.length > 40) addNote(result, '图片超过 40 张，只保留前 40 张');
    var probeIdx = {};
    if (allImages.length <= 12) {
      allImages.forEach(function (_, i) { probeIdx[i] = 1; });
    } else {
      [0, 1, 2, 3, allImages.length - 1].forEach(function (i) { probeIdx[i] = 1; });
      addNote(result, '图集共 ' + allImages.length + ' 张，抽探 5 张确认同源直链可用，其余同源保留');
    }
    var imageJobs = allImages.map(function (u, i) {
      if (!probeIdx[i]) return Promise.resolve(u);
      // 图片先按无 Referer 探（应用下载图片只带 URL）；不行再带平台 Referer 探，保留但注明
      return probe(ctx, u, {}, 'image').then(function (p) {
        if (p.ok) return p.finalUrl || u;
        if (!headers.Referer) { removed.push('图片直链探活失败（HTTP ' + p.status + '）'); return null; }
        return probe(ctx, u, headers, 'image').then(function (p2) {
          if (p2.ok) { addNote(result, '部分图片需带平台 Referer 才能下载'); return p2.finalUrl || u; }
          removed.push('图片直链探活失败（HTTP ' + p2.status + '）');
          return null;
        });
      });
    });
    var audioJob = result.audio
      ? probe(ctx, result.audio.url, result.audio.headers || headers, 'audio').then(function (p) {
          if (p.ok) {
            result.audio.mime = p.contentType; result.audio.size = p.contentLength;
            if (p.finalUrl) result.audio.url = p.finalUrl;
            return null;
          }
          // 探活没过先去掉平台请求头直连重试一次（个别 CDN 带 Referer 反而 403）
          return probe(ctx, result.audio.url, {}, 'audio').then(function (p2) {
            if (p2.ok) {
              result.audio.mime = p2.contentType; result.audio.size = p2.contentLength;
              if (p2.finalUrl) result.audio.url = p2.finalUrl;
              return;
            }
            // 仍没过也不要把音乐整块丢掉（空间版保留直链给试听/下载直连重试）：
            // 保留并如实标注，下载/试听时由手机网络直连再试。
            result.audio.unverified = true;
            addNote(result, '背景音乐直链探活未通过（HTTP ' + (p2.status || p.status) +
              '），试听/下载时会直连重试，手机国内网络可能可用');
          });
        })
      : Promise.resolve();

    return videoChain.then(function () {
      result.videos = keptVideos;
      return Promise.all(imageJobs);
    }).then(function (images) {
      result.images = uniq(images.filter(Boolean));
      return audioJob;
    }).then(function () {
      if (removed.length) addNote(result, uniq(removed).join('；'));
      // 分类：有真视频流才算视频；封面+音频（无视频流）是图集
      if (!result.type || result.type === 'mixed') {
        if (result.videos.length && result.images.length > 1) result.type = 'mixed';
        else if (result.videos.length) result.type = 'video';
        else if (result.images.length) result.type = 'images';
        else if (result.audio) result.type = 'audio';
      }
      if (result.type === 'video' && !result.videos.length && result.images.length) result.type = 'images';
      if (result.type === 'images' && !result.images.length && result.audio) result.type = 'audio';
      if (hadMedia && !result.videos.length && !result.images.length && !result.audio) {
        throw blocked('拿到了作品信息，但直链探活全部失败（403/地区限制）' + OVERSEAS + '。' + (result.note || ''));
      }
      if (!result.cover && result.images.length) result.cover = result.images[0];
      return result;
    });
  }

  /* ================= 抖音 ================= */
  // 路径：短链/分享页 iesdouyin.com/share/video|note/{id}/ 的 SSR 数据
  // （_ROUTER_DATA / RENDER_DATA），含 aweme 详情：视频流、图集、背景音乐、统计。
  function douyinAwemeFromHtml(html, awemeId) {
    var blobs = [
      extractAssignedJson(html, 'window._ROUTER_DATA'),
      extractAssignedJson(html, '_ROUTER_DATA'),
      extractScriptJson(html, 'RENDER_DATA'),
      extractScriptJson(html, '__NEXT_DATA__')
    ];
    for (var i = 0; i < blobs.length; i++) {
      if (!blobs[i]) continue;
      var hit = findDeep(blobs[i], function (o) {
        var id = o.aweme_id || o.awemeId;
        return id && String(id) === String(awemeId) && (o.video || o.images || o.desc != null);
      });
      if (hit) return hit;
      hit = findDeep(blobs[i], function (o) {
        return o.aweme_id && o.author && (o.video || o.images) && o.statistics;
      });
      if (hit) return hit;
    }
    return null;
  }

  // 从任意抖音链接提取作品 id 与类型：iesdouyin.com/share/note|video/{id}（可带
  // 一大串分享参数）、douyin.com/video|note/{id}、?modal_id={id}。
  // 关键：带长查询参数的分享长链不能原样去请求——参数里的签名/设备标识过期或
  // 校验不过时分享页直接不给数据（真机实测长链失败、短链正常）。先规范化成
  // 干净的 iesdouyin.com/share/{kind}/{id}/ 再走与短链相同的公开解析路径。
  function douyinIdFromUrl(url) {
    var u = String(url || '');
    var m = u.match(/\/(?:share\/)?(video|note)\/(\d{6,})/);
    if (m) return { kind: m[1], id: m[2] };
    var modal = u.match(/[?&]modal_id=(\d{6,})/);
    if (modal) return { kind: '', id: modal[1] };
    return { kind: '', id: '' };
  }
  function douyinSharePage(ctx, kind, awemeId) {
    log(ctx, '打开抖音分享页');
    return get(ctx, 'https://www.iesdouyin.com/share/' + kind + '/' + awemeId + '/',
      { 'User-Agent': UA_MOBILE }).then(function (resp) {
        return { aweme: douyinAwemeFromHtml(resp.body, awemeId), resp: resp };
      });
  }

  var douyin = {
    platform: '抖音',
    match: function (url) { return hostIs(url, ['douyin.com', 'iesdouyin.com']); },
    parse: function (ctx) {
      var fromUrl = douyinIdFromUrl(ctx.url);
      var awemeId = fromUrl.id;
      var kindHint = fromUrl.kind;
      var chain;
      if (awemeId) {
        // 长链/直达链：丢掉全部查询参数，规范化分享页直达（图文 note 优先 note）
        var firstKind = kindHint === 'note' ? 'note' : 'video';
        chain = douyinSharePage(ctx, firstKind, awemeId).then(function (got) {
          if (got.aweme) { kindHint = kindHint || firstKind; return got; }
          var other = firstKind === 'note' ? 'video' : 'note';
          return douyinSharePage(ctx, other, awemeId).then(function (got2) {
            if (got2.aweme) kindHint = other;
            return got2.aweme ? got2 : got;
          });
        });
      } else {
        // 短链（v.douyin.com/xxxx）：先跟跳转拿到作品 id，再走规范化分享页
        log(ctx, '打开抖音短链');
        chain = get(ctx, ctx.url, { 'User-Agent': UA_MOBILE }).then(function (resp) {
          var finalUrl = resp.finalUrl || ctx.url;
          var found = douyinIdFromUrl(finalUrl);
          awemeId = found.id;
          kindHint = found.kind;
          if (!awemeId && /douyin\.com\/?($|\?)/.test(finalUrl)) {
            throw blocked('短链已失效，或作品已删除/设为私密（跳转到了抖音首页）');
          }
          var aweme = douyinAwemeFromHtml(resp.body, awemeId);
          if (aweme) return { aweme: aweme, resp: resp };
          if (!awemeId) return { aweme: null, resp: resp };
          var firstKind = kindHint === 'note' ? 'note' : 'video';
          return douyinSharePage(ctx, firstKind, awemeId).then(function (got) {
            if (got.aweme) return got;
            var other = firstKind === 'note' ? 'video' : 'note';
            return douyinSharePage(ctx, other, awemeId);
          });
        });
      }
      return chain.then(function (got) {
          var body = (got.resp && got.resp.body) || '';
          if (!got.aweme) {
            if (/验证码|captcha|verify/i.test(body)) throw blocked('抖音触发验证码/风控' + OVERSEAS);
            if (/因作品权限|已被删除|无法观看/.test(body)) throw blocked('作品已删除、设为私密或受限，公开页看不了');
            if (got.resp && (got.resp.status === 403 || got.resp.status === 429)) {
              throw blocked('抖音风控 HTTP ' + got.resp.status + OVERSEAS);
            }
            throw blocked('抖音公开分享页未给出作品数据（可能需登录或链接已失效）' + OVERSEAS);
          }
        return douyinBuild(ctx, got.aweme, kindHint);
      });
    }
  };

  // 抖音 play 接口 URL 里 video_id 参数若是 http 音频直链，取出它；本身就是
  // 音频直链也认（与空间版 audioUrlFromPlayEndpoint 同逻辑）。分享页的 music
  // 对象通常不带 play_url，图文帖背景音乐直链藏在 video.play_addr 里：
  // uri 就是 mp3 直链，url_list 把它塞进 play 接口的 video_id 参数。
  // 老图集音乐 uri 在 douyinstatic 上且无 .mp3 后缀，只认后缀会漏掉；
  // 真视频 play_addr.uri 是不透明 id、video_id 也不是 URL，不会误判。
  function douyinAudioFromPlayEndpoint(url) {
    if (!url) return '';
    function isAudioUrl(u) {
      if (!/^https?:\/\//.test(u)) return false;
      if (/\.(mp3|m4a|aac|wav|ogg)(\?|$)/i.test(u)) return true;
      var m = u.match(/^https?:\/\/([^\/:?#]+)([^?#]*)/i);
      if (!m) return false;
      return /(^|\.)douyinstatic\.com$/i.test(m[1]) &&
        !/\.(mp4|mov|webm|m3u8|jpe?g|png|webp)$/i.test(m[2]);
    }
    var vid = String(url).match(/[?&]video_id=([^&]+)/);
    if (vid) {
      var decoded = vid[1];
      try { decoded = decodeURIComponent(decoded); } catch (e) {}
      if (isAudioUrl(decoded)) return httpsify(decoded);
    }
    if (isAudioUrl(url) && url.indexOf('/aweme/v1/play') < 0) return httpsify(url);
    return '';
  }

  function douyinBuild(ctx, aweme, kindHint) {
    var result = mkResult('抖音', ctx.url);
    if (aweme.aweme_id) { result.workId = 'douyin:' + aweme.aweme_id; result.commentRef = String(aweme.aweme_id); }
    result.desc = aweme.desc || '';
    result.title = result.desc.split('\n')[0].slice(0, 80) || '抖音作品';
    result.author = (aweme.author && aweme.author.nickname) || '';
    result.publishedAt = isoTime(aweme.create_time);
    var st = aweme.statistics || {};
    result.stats = {
      likes: parseCount(st.digg_count), comments: parseCount(st.comment_count),
      shares: parseCount(st.share_count), collects: parseCount(st.collect_count),
      recommends: st.recommend_count != null ? parseCount(st.recommend_count) : null
    };
    result.location = (aweme.poi_info && aweme.poi_info.poi_name) || aweme.ip_location || '';
    // 图集
    var images = [];
    (aweme.images || []).forEach(function (im) {
      var u = firstUrl(im.url_list || (im.display_image && im.display_image.url_list));
      if (u) images.push(u);
    });
    if (!images.length && aweme.image_post_info && aweme.image_post_info.images) {
      aweme.image_post_info.images.forEach(function (im) {
        var u = firstUrl(im.display_image && im.display_image.url_list);
        if (u) images.push(u);
      });
    }
    // 背景音乐：分享页 music 对象通常只有标题/作者/封面、没有 play_url；
    // 图文帖的音乐直链在 video.play_addr（uri 或 url_list 的 video_id 参数）。
    var music = aweme.music || {};
    result.musicTitle = music.title || '';
    var video = aweme.video || {};
    var playAddr = video.play_addr || {};
    var audioInPlay = douyinAudioFromPlayEndpoint(playAddr.uri || '') ||
      douyinAudioFromPlayEndpoint(firstUrl(playAddr.url_list)) ||
      douyinAudioFromPlayEndpoint(firstUrl(video.play_addr_h264 && video.play_addr_h264.url_list));
    var musicUrl = firstUrl(music.play_url && music.play_url.url_list) ||
      firstUrl(music.play_url_lowbr && music.play_url_lowbr.url_list) ||
      audioInPlay;
    if (musicUrl) {
      result.audio = { url: musicUrl, title: music.title || '背景音乐', author: music.author || '' };
    }
    // 视频流（bit_rate 多档；playwm 是带水印版，同一公开流的 play 版无水印，探活不过再退回带水印版）
    var candidates = [];
    (video.bit_rate || []).forEach(function (br) {
      var u = firstUrl(br.play_addr && br.play_addr.url_list);
      if (u) candidates.push({ url: u, height: br.play_addr.height || video.height || 0, gear: br.gear_name || '' });
    });
    if (!candidates.length) {
      var pu = firstUrl(video.play_addr && video.play_addr.url_list);
      if (pu) candidates.push({ url: pu, height: video.height || 0, gear: '' });
    }
    candidates.sort(function (a, b) { return b.height - a.height; });
    var seenH = {};
    candidates.forEach(function (c) {
      var key = c.height || c.url;
      if (seenH[key]) return;
      seenH[key] = 1;
      var label = c.height ? c.height + 'p' : '原画';
      if (c.url.indexOf('playwm') >= 0) {
        result.videos.push({ url: c.url.replace('playwm', 'play'), quality: c.height || 0, label: label + ' 无水印', mime: '' });
        result.videos.push({ url: c.url, quality: c.height || 0, label: label + ' 带水印备用', mime: '' });
      } else {
        result.videos.push({ url: c.url, quality: c.height || 0, label: label, mime: '' });
      }
    });
    result.cover = firstUrl(video.cover && video.cover.url_list) ||
      firstUrl(video.origin_cover && video.origin_cover.url_list) || images[0] || '';

    // 先分类：图文作品（note / aweme_type 68 / 有图集无真视频流）按图集+音乐处理
    var isNote = kindHint === 'note' || aweme.aweme_type === 2 || aweme.aweme_type === 68 ||
      aweme.aweme_type === 150 || !!audioInPlay;
    if (images.length && (isNote || !result.videos.length)) {
      result.type = 'images';
      result.images = uniq(images);
      result.videos = []; // 图文的 video 字段多半只有封面/音乐，封面+音频不当视频
      // 浅蓝提示框文案与空间版一致
      addNote(result, result.audio
        ? '这是抖音图文/图集帖（共 ' + result.images.length + ' 张图），背景音乐已单独提取，在下面可以试听和下载。'
        : '这是抖音图文/图集帖（共 ' + result.images.length + ' 张图）。这条的背景音乐平台没公开直链，暂时只能下图片。');
    } else if (result.videos.length) {
      result.type = 'video';
      if (images.length) result.images = uniq(images);
      if (result.musicTitle && !result.audio) {
        addNote(result, '抖音没公开这条的背景音乐直链，一键下载时会从视频里提取音频。');
      }
    } else if (images.length) {
      result.type = 'images';
      result.images = uniq(images);
    }
    log(ctx, '已分类：' + result.type);
    return finalize(ctx, result, { Referer: 'https://www.douyin.com/' });
  }

  /* ================= 快手 ================= */
  // 路径：短链跳转到移动分享页 / 网页作品页，SSR 的 __APOLLO_STATE__
  // 里 visionVideoDetail.photo 含 photoUrl/mainMvUrls、图集 atlas、统计。
  function kuaishouPhotoFromHtml(html) {
    var blobs = [
      extractAssignedJson(html, 'window.INIT_STATE'), // 移动分享页 fw/photo 的 SSR 数据
      extractAssignedJson(html, 'INIT_STATE'),
      extractAssignedJson(html, 'window.__APOLLO_STATE__'), // 桌面作品页
      extractAssignedJson(html, '__APOLLO_STATE__'),
      extractAssignedJson(html, 'window.__INITIAL_STATE__'),
      extractScriptJson(html, '__NEXT_DATA__')
    ];
    function isPhoto(o) {
      return o && (o.photoUrl || o.mainMvUrls || o.coverUrls || o.coverUrl || o.manifest) &&
        (o.caption != null || o.userName || o.coverUrl || o.coverUrls);
    }
    for (var i = 0; i < blobs.length; i++) {
      if (!blobs[i]) continue;
      // 移动页结构：容器 {photo:{...}, single:{music...}, atlas:{...}}，音乐/图集在 photo 的兄弟字段里
      var container = findDeep(blobs[i], function (o) { return isPhoto(o.photo); });
      if (container) {
        var photo = container.photo;
        if (container.single) photo._single = container.single;
        if (container.atlas) photo._atlas = container.atlas;
        return photo;
      }
      var hit = findDeep(blobs[i], isPhoto);
      if (hit) return hit;
    }
    return null;
  }
  function kuaishouRegexFallback(html) {
    // 移动分享页有时只有 <video src> + og 标签
    var vm = html.match(/<video[^>]+src=["']([^"']+)["']/i) ||
      html.match(/"photoUrl"\s*:\s*"([^"]+)"/);
    if (!vm) return null;
    var unesc = function (s) { return s ? decodeEntities(s.replace(/\\u002F/gi, '/').replace(/\\\//g, '/')) : ''; };
    var cap = html.match(/"caption"\s*:\s*"([^"]*)"/);
    var user = html.match(/"userName"\s*:\s*"([^"]*)"/);
    var cover = html.match(/"coverUrl"\s*:\s*"([^"]+)"/);
    return {
      photoUrl: unesc(vm[1]),
      caption: cap ? unesc(cap[1]) : metaContent(html, 'og:title'),
      userName: user ? unesc(user[1]) : '',
      coverUrl: cover ? unesc(cover[1]) : metaContent(html, 'og:image')
    };
  }

  var kuaishou = {
    platform: '快手',
    match: function (url) {
      return hostIs(url, ['kuaishou.com', 'kuaishou.cn', 'chenzhongtech.com', 'gifshow.com']);
    },
    parse: function (ctx) {
      log(ctx, '打开快手分享页');
      return get(ctx, ctx.url, { 'User-Agent': UA_MOBILE }).then(function (resp) {
        var finalUrl = resp.finalUrl || ctx.url;
        var idm = finalUrl.match(/\/(?:short-video|fw\/photo|photo)\/([A-Za-z0-9_-]+)/) ||
          ctx.url.match(/\/(?:short-video|fw\/photo|photo)\/([A-Za-z0-9_-]+)/);
        var photoId = idm ? idm[1] : '';
        var photo = kuaishouPhotoFromHtml(resp.body) || kuaishouRegexFallback(resp.body || '');
        var chain = Promise.resolve({ photo: photo, resp: resp });
        if (!photo && photoId) {
          chain = get(ctx, 'https://www.kuaishou.com/short-video/' + photoId, { 'User-Agent': UA_DESKTOP })
            .then(function (r2) {
              var p2 = kuaishouPhotoFromHtml(r2.body) || kuaishouRegexFallback(r2.body || '');
              if (p2) return { photo: p2, resp: r2 };
              return get(ctx, 'https://v.m.chenzhongtech.com/fw/photo/' + photoId, { 'User-Agent': UA_MOBILE })
                .then(function (r3) {
                  return { photo: kuaishouPhotoFromHtml(r3.body) || kuaishouRegexFallback(r3.body || ''), resp: r3 };
                });
            });
        }
        return chain.then(function (got) {
          if (!got.photo) {
            var body = (got.resp && got.resp.body) || '';
            if (got.resp && (got.resp.status === 403 || got.resp.status === 429 || got.resp.status === 412)) {
              throw blocked('快手风控 HTTP ' + got.resp.status + OVERSEAS);
            }
            if (/登录|验证码|captcha/i.test(body)) throw blocked('快手要求登录/验证码' + OVERSEAS);
            throw blocked('快手公开分享页未给出作品数据（短链可能已失效）' + OVERSEAS);
          }
          return kuaishouBuild(ctx, got.photo);
        });
      });
    }
  };

  function kuaishouBuild(ctx, photo) {
    var result = mkResult('快手', ctx.url);
    result.desc = photo.caption || '';
    result.title = result.desc.split('\n')[0].slice(0, 80) || '快手作品';
    result.author = photo.userName || (photo.user && photo.user.name) || '';
    result.cover = httpsify(photo.coverUrl ||
      (photo.coverUrls && photo.coverUrls[0] && photo.coverUrls[0].url) || '');
    result.publishedAt = isoTime(photo.timestamp || photo.createTime);
    result.stats = {
      likes: parseCount(photo.likeCount), comments: parseCount(photo.commentCount),
      shares: parseCount(photo.shareCount || photo.forwardCount), collects: parseCount(photo.collectCount)
    };
    // 图集 atlas（cdnList 可能是字符串数组，也可能是 [{cdn}]）
    var atlas = photo._atlas || (photo.ext_params && photo.ext_params.atlas) || photo.atlas || null;
    var images = [];
    function cdnHost(c) { return typeof c === 'string' ? c : (c && c.cdn) || ''; }
    if (atlas && atlas.list && atlas.list.length) {
      var cdns = atlas.cdnList || atlas.cdn || [];
      atlas.list.forEach(function (p) {
        if (/^https?:\/\//.test(p)) images.push(httpsify(p));
        else if (cdns.length && cdnHost(cdns[0])) {
          images.push('https://' + cdnHost(cdns[0]) + '/' + String(p).replace(/^\//, ''));
        }
      });
    }
    if (!images.length && photo.singlePicture && result.cover) images = [result.cover];
    // 背景音乐：图集作品在 single.music（相对路径 + musicCdnList），其余看 audioUrl 等字段
    var musicUrl = photo.audioUrl || photo.musicUrl ||
      (photo.ext_params && (photo.ext_params.audioUrl || photo.ext_params.musicUrl)) || '';
    if (!musicUrl && photo.music) musicUrl = photo.music.audioUrl || photo.music.url || '';
    if (!musicUrl && photo._single && photo._single.music) {
      var sm = photo._single;
      musicUrl = /^https?:\/\//.test(sm.music) ? sm.music
        : 'https://' + cdnHost((sm.musicCdnList || [])[0]) + '/' + String(sm.music).replace(/^\//, '');
    }
    result.musicTitle = (photo.ext_params && photo.ext_params.musicName) ||
      (photo.music && (photo.music.title || photo.music.name)) || '';
    if (musicUrl) result.audio = { url: httpsify(musicUrl), title: result.musicTitle || '背景音乐', author: '' };
    // 视频：photoUrl / mainMvUrls / manifest 分档
    var urls = [];
    (photo.mainMvUrls || []).forEach(function (x) { if (x && x.url) urls.push(x.url); });
    if (photo.photoUrl) urls.unshift(photo.photoUrl);
    if (!urls.length && photo.manifest && photo.manifest.adaptationSet) {
      photo.manifest.adaptationSet.forEach(function (set) {
        (set.representation || []).forEach(function (rep) {
          if (rep.url) urls.push(rep.url);
          (rep.backupUrl || []).forEach(function (b) { urls.push(b); });
        });
      });
    }
    uniq(urls.map(httpsify)).forEach(function (u, i) {
      result.videos.push({ url: u, quality: 0, label: i === 0 ? '原画' : '备用线路', mime: '' });
    });

    if (images.length && !result.videos.length) {
      result.type = 'images';
      result.images = uniq(images);
      addNote(result, result.audio
        ? '这是快手图文/图集帖（共 ' + result.images.length + ' 张图），背景音乐已单独提取，在下面可以试听和下载。'
        : '这是快手图文/图集帖（共 ' + result.images.length + ' 张图）。这条的背景音乐平台没公开直链，暂时只能下图片。');
    } else if (result.videos.length) {
      result.type = images.length > 1 ? 'mixed' : 'video';
      result.images = uniq(images);
    } else if (images.length) {
      result.type = 'images';
      result.images = uniq(images);
    } else if (result.cover) {
      // 只有封面+音频也按图集，不把音频冒充视频
      result.type = 'images';
      result.images = [result.cover];
    }
    log(ctx, '已分类：' + result.type);
    return finalize(ctx, result, { Referer: 'https://www.kuaishou.com/' });
  }

  /* ================= 小红书 ================= */
  // 路径：xhslink 短链跳转到 xiaohongshu.com/explore|discovery/item/{noteId}?xsec_token=...
  // 页面 SSR 的 window.__INITIAL_STATE__ 里 noteDetailMap[noteId].note
  // 含 imageList（图集）或 video.media.stream（视频）。xsec_token 必须原样保留，
  // 国内网络公开页带 token 可达；缺 token / 机房 IP 常被登录墙拦。
  function xhsNoteFromHtml(html, noteId) {
    var state = extractAssignedJson(html, 'window.__INITIAL_STATE__') ||
      extractAssignedJson(html, '__INITIAL_STATE__');
    if (!state) return null;
    var map = state.note && state.note.noteDetailMap;
    if (map) {
      if (noteId && map[noteId] && map[noteId].note) return map[noteId].note;
      var keys = Object.keys(map);
      for (var i = 0; i < keys.length; i++) {
        if (map[keys[i]] && map[keys[i]].note && (map[keys[i]].note.imageList || map[keys[i]].note.video)) {
          return map[keys[i]].note;
        }
      }
    }
    return findDeep(state, function (o) {
      return (o.noteId || o.id) && (o.imageList || o.video) && (o.title != null || o.desc != null) && o.user;
    });
  }

  var xiaohongshu = {
    platform: '小红书',
    match: function (url) {
      return hostIs(url, ['xiaohongshu.com', 'xhslink.com', 'xhslink.cn', 'rednote.com']);
    },
    parse: function (ctx) {
      log(ctx, '打开小红书笔记页');
      return get(ctx, ctx.url, { 'User-Agent': UA_MOBILE }).then(function (resp) {
        // 被安全校验拦时 finalUrl 形如 /404/sec_xxx?originalUrl=<编码后的笔记地址>，解码后仍能拿到 noteId 与 xsec_token
        var finalUrl = resp.finalUrl || ctx.url;
        try { finalUrl = decodeURIComponent(finalUrl); } catch (e) {}
        var idm = finalUrl.match(/\/(?:explore|discovery\/item)\/([a-fA-F0-9]{16,})/) ||
          ctx.url.match(/\/(?:explore|discovery\/item)\/([a-fA-F0-9]{16,})/);
        var noteId = idm ? idm[1] : '';
        var tokenM = (finalUrl + ' ' + ctx.url).match(/xsec_token=([^&\s"']+)/);
        var token = tokenM ? tokenM[1] : '';
        var note = xhsNoteFromHtml(resp.body, noteId);
        var chain = Promise.resolve({ note: note, resp: resp });
        if (!note && noteId) {
          // 桌面页 SSR 同样带 __INITIAL_STATE__，且国内网络下带 xsec_token 的 explore 页可达
          var explore = 'https://www.xiaohongshu.com/explore/' + noteId +
            (token ? '?xsec_token=' + token + '&xsec_source=pc_share' : '');
          chain = get(ctx, explore, { 'User-Agent': UA_DESKTOP }).then(function (r2) {
            var n2 = xhsNoteFromHtml(r2.body, noteId);
            if (n2) return { note: n2, resp: r2 };
            if (/\/404\/sec_|xhs_sec_server/.test(r2.finalUrl || '')) return { note: null, resp: r2 }; // 已确认风控，不再试第三条，省超时
            var item = 'https://www.xiaohongshu.com/discovery/item/' + noteId +
              (token ? '?xsec_token=' + token : '');
            return get(ctx, item, { 'User-Agent': UA_MOBILE })
              .then(function (r3) { return { note: xhsNoteFromHtml(r3.body, noteId), resp: r3 }; });
          });
        }
        return chain.then(function (got) {
          if (!got.note) {
            var body = (got.resp && got.resp.body) || '';
            var fin = (got.resp && got.resp.finalUrl) || '';
            if (/\/404\/sec_|xhs_sec_server/.test(fin)) {
              throw blocked('小红书安全校验拦截（sec 风控页）' + OVERSEAS);
            }
            if (/\/login|passport/.test(fin) || /登录后查看|请先登录/.test(body)) {
              throw blocked('小红书登录墙（链接可能缺 xsec_token，请从 App 重新复制分享链接）' + OVERSEAS);
            }
            if (got.resp && (got.resp.status === 403 || got.resp.status === 461 || got.resp.status === 429)) {
              throw blocked('小红书风控 HTTP ' + got.resp.status + OVERSEAS);
            }
            if (!noteId) throw blocked('短链未跳转到笔记页（可能已失效），请从 App 重新复制分享链接');
            throw blocked('小红书公开页未给出笔记数据' + OVERSEAS);
          }
          return xhsBuild(ctx, got.note);
        });
      });
    }
  };

  function xhsBuild(ctx, note) {
    var result = mkResult('小红书', ctx.url);
    result.title = note.title || (note.desc || '').split('\n')[0].slice(0, 80) || '小红书笔记';
    result.desc = note.desc || '';
    result.author = (note.user && (note.user.nickname || note.user.nickName)) || '';
    result.publishedAt = isoTime(note.time || note.lastUpdateTime);
    var info = note.interactInfo || {};
    result.stats = {
      likes: parseCount(info.likedCount), comments: parseCount(info.commentCount),
      shares: parseCount(info.shareCount), collects: parseCount(info.collectedCount)
    };
    var images = [];
    (note.imageList || []).forEach(function (im) {
      var u = im.urlDefault || im.urlPre || im.url || '';
      if (u) images.push(httpsify(u));
    });
    // 视频流：h264 兼容最好；masterUrl 为主，backupUrls 备用
    var streams = [];
    var media = note.video && note.video.media;
    if (media && media.stream) {
      (media.stream.h264 || []).forEach(function (s) {
        if (s.masterUrl) streams.push({ url: httpsify(s.masterUrl), height: s.height || 0, quality: s.qualityType || '' });
        (s.backupUrls || []).forEach(function (b) {
          streams.push({ url: httpsify(b), height: s.height || 0, quality: (s.qualityType || '') + '备用' });
        });
      });
      if (!streams.length) {
        (media.stream.h265 || []).forEach(function (s) {
          if (s.masterUrl) streams.push({ url: httpsify(s.masterUrl), height: s.height || 0, quality: 'h265' });
        });
      }
    }
    streams.sort(function (a, b) { return b.height - a.height; });
    var seen = {};
    streams.forEach(function (s) {
      var key = s.height + '|' + s.quality;
      if (seen[key]) return;
      seen[key] = 1;
      result.videos.push({
        url: s.url, quality: s.height,
        label: (s.height ? s.height + 'p' : '原画') + (s.quality ? ' ' + s.quality : ''), mime: ''
      });
    });
    result.cover = images[0] || '';
    if (result.videos.length) {
      result.type = 'video';
      result.images = []; // 视频笔记的 imageList 只是封面帧，不当图集
      addNote(result, '小红书公开页不提供背景音乐直链');
    } else if (images.length) {
      result.type = 'images';
      result.images = uniq(images);
    }
    log(ctx, '已分类：' + result.type);
    return finalize(ctx, result, { Referer: 'https://www.xiaohongshu.com/' });
  }

  /* ================= B站 ================= */
  // 路径：公开接口 x/web-interface/view（元数据）+ x/player/playurl
  // （fnval=1 给带音轨的 mp4 durl；fnval=16 DASH 给独立音轨）。
  // 未登录清晰度以接口实际返回为准（常见 480p/720p），大会员档不绕。
  // CDN 直链需带 Referer: https://www.bilibili.com/ 探活与下载，写进 videos[].headers。
  var BILI_HEADERS = { Referer: 'https://www.bilibili.com/', 'User-Agent': UA_DESKTOP };
  var BILI_QN = { 16: '360P', 32: '480P', 64: '720P', 74: '720P60', 80: '1080P', 112: '1080P+', 116: '1080P60', 120: '4K' };

  function biliJson(ctx, url) {
    return get(ctx, url, BILI_HEADERS).then(function (r) {
      var j = tryParseJson(r.body);
      if (!j) return { code: -999, message: '接口未返回数据 HTTP ' + r.status };
      return j;
    });
  }

  var bilibili = {
    platform: 'B站',
    match: function (url) { return hostIs(url, ['bilibili.com', 'b23.tv', 'bili2233.cn']); },
    parse: function (ctx) {
      log(ctx, '解析B站链接');
      var url = ctx.url;
      var bv = url.match(/BV[0-9A-Za-z]{10}/);
      var av = url.match(/\/video\/av(\d+)/i) || url.match(/[?&]aid=(\d+)/);
      var ep = url.match(/\/bangumi\/play\/ep(\d+)/);
      var chain = Promise.resolve(url);
      if (!bv && !av && !ep) {
        chain = get(ctx, url, { 'User-Agent': UA_MOBILE }).then(function (r) { return r.finalUrl || url; });
      }
      return chain.then(function (finalUrl) {
        bv = bv || finalUrl.match(/BV[0-9A-Za-z]{10}/);
        av = av || finalUrl.match(/\/video\/av(\d+)/i);
        ep = ep || finalUrl.match(/\/bangumi\/play\/ep(\d+)/);
        if (ep && !bv && !av) return biliBangumi(ctx, ep[1]);
        if (!bv && !av) throw blocked('未识别到 BV/av 号（可能是主页/搜索页链接，请复制具体视频链接）');
        var idParam = bv ? 'bvid=' + bv[0] : 'aid=' + av[1];
        log(ctx, '读取视频信息');
        return biliJson(ctx, 'https://api.bilibili.com/x/web-interface/view?' + idParam).then(function (view) {
          if (view.code === 0 && view.data) return biliBuild(ctx, view.data, idParam, finalUrl);
          // view 接口被风控（如机房 IP 412）时，试视频页 SSR 的 __INITIAL_STATE__.videoData 拿 cid
          var pageUrl = 'https://www.bilibili.com/video/' + (bv ? bv[0] : 'av' + av[1]) + '/';
          return get(ctx, pageUrl, BILI_HEADERS).then(function (page) {
            var state = extractAssignedJson(page.body, 'window.__INITIAL_STATE__') ||
              extractAssignedJson(page.body, '__INITIAL_STATE__');
            var vd = state && state.videoData && state.videoData.cid ? state.videoData : null;
            if (!vd && state) {
              vd = findDeep(state, function (o) {
                return o.cid && o.title && (o.owner || o.stat) &&
                  ((bv && o.bvid === bv[0]) || (av && String(o.aid) === String(av[1])));
              });
            }
            if (vd && vd.cid) {
              vd.pages = vd.pages && vd.pages.length ? vd.pages : [{ cid: vd.cid, part: '' }];
              return biliBuild(ctx, vd, idParam, finalUrl);
            }
            throw blocked('B站接口：' + (view.message || ('code ' + view.code)) +
              '（视频可能已删除/地区受限/风控）' + OVERSEAS);
          });
        });
      });
    }
  };

  function biliBuild(ctx, data, idParam, finalUrl) {
    var result = mkResult('B站', ctx.url);
    if (data.aid) result.commentRef = String(data.aid);
    result.title = data.title || 'B站视频';
    result.desc = data.desc || '';
    result.author = (data.owner && data.owner.name) || '';
    result.cover = httpsify(data.pic || '');
    result.publishedAt = isoTime(data.pubdate);
    var st = data.stat || {};
    result.stats = {
      likes: parseCount(st.like), comments: parseCount(st.reply),
      shares: parseCount(st.share), collects: parseCount(st.favorite)
    };
    var pages = data.pages && data.pages.length ? data.pages : [{ cid: data.cid, part: '' }];
    var pM = (finalUrl + ' ' + ctx.url).match(/[?&]p=(\d+)/);
    var pIdx = pM ? Math.min(Math.max(parseInt(pM[1], 10) - 1, 0), pages.length - 1) : 0;
    var cid = pages[pIdx].cid;
    if (pages.length > 1) {
      addNote(result, '共 ' + pages.length + ' 个分P，当前解析 P' + (pIdx + 1) +
        (pages[pIdx].part ? '「' + pages[pIdx].part + '」' : '') + '，链接加 ?p=N 可换分P');
    }
    log(ctx, '读取播放直链');
    var playUrl = 'https://api.bilibili.com/x/player/playurl?' + idParam + '&cid=' + cid +
      '&qn=80&fnval=1&fnver=0&platform=html5&high_quality=1';
    return biliJson(ctx, playUrl).then(function (play) {
      if (play.code !== 0 || !play.data || !play.data.durl || !play.data.durl.length) {
        throw blocked('B站播放接口未给直链：' + (play.message || ('code ' + play.code)) +
          '（可能需登录/大会员/地区受限，不绕）');
      }
      var qn = play.data.quality || 0;
      play.data.durl.forEach(function (d, i) {
        result.videos.push({
          url: httpsify(d.url), quality: qn,
          label: (BILI_QN[qn] || (qn + '')) + (play.data.durl.length > 1 ? ' 第' + (i + 1) + '段' : ''),
          mime: '', headers: BILI_HEADERS
        });
      });
      if (qn && qn < 80) addNote(result, '未登录公开接口只给到 ' + (BILI_QN[qn] || qn) + '，更高清晰度需登录/大会员');
      result.type = 'video';
      // DASH 独立音轨（原声），拿不到不影响视频本身
      var dashUrl = 'https://api.bilibili.com/x/player/playurl?' + idParam + '&cid=' + cid + '&qn=80&fnval=16&fnver=0';
      return biliJson(ctx, dashUrl).then(function (dash) {
        var audios = dash && dash.data && dash.data.dash && dash.data.dash.audio;
        if (audios && audios.length) {
          var best = audios.slice().sort(function (a, b) { return (b.bandwidth || 0) - (a.bandwidth || 0); })[0];
          var au = best.baseUrl || best.base_url;
          if (au) result.audio = { url: httpsify(au), title: result.title + '（原声）', author: result.author, headers: BILI_HEADERS };
        }
      }).catch(function () { /* 音轨是加分项，失败静默 */ })
        .then(function () { return finalize(ctx, result, BILI_HEADERS); });
    });
  }

  function biliBangumi(ctx, epId) {
    log(ctx, '读取番剧信息');
    return biliJson(ctx, 'https://api.bilibili.com/pgc/view/web/season?ep_id=' + epId).then(function (season) {
      var result = mkResult('B站', ctx.url);
      var epInfo = null;
      var eps = (season.result && season.result.episodes) || [];
      eps.forEach(function (e) { if (String(e.id) === String(epId)) epInfo = e; });
      if (season.result) {
        result.title = (season.result.title || 'B站番剧') + (epInfo ? ' ' + (epInfo.title_copy || epInfo.long_title || '') : '');
        result.cover = httpsify((epInfo && epInfo.cover) || season.result.cover || '');
        result.desc = season.result.evaluate || '';
      }
      var playUrl = 'https://api.bilibili.com/pgc/player/web/playurl?ep_id=' + epId +
        '&qn=64&fnval=1&fnver=0&platform=html5';
      return biliJson(ctx, playUrl).then(function (play) {
        var durl = play.result && play.result.durl;
        if (play.code !== 0 || !durl || !durl.length) {
          throw blocked('番剧需大会员/地区授权，公开接口未给直链（不绕会员/DRM）：' +
            (play.message || ('code ' + play.code)));
        }
        var qn = play.result.quality || 0;
        durl.forEach(function (d) {
          result.videos.push({ url: httpsify(d.url), quality: qn, label: BILI_QN[qn] || '番剧', mime: '', headers: BILI_HEADERS });
        });
        result.type = 'video';
        addNote(result, '番剧公开试看/免费集直链，会员集不解析');
        return finalize(ctx, result, BILI_HEADERS);
      });
    });
  }

  /* ================= 微博 ================= */
  // 路径（按国内网络公开页可达顺序）：
  // 1) m.weibo.cn/status/{id} 移动页 SSR 的 $render_data；
  // 2) 被访客系统拦时，走微博公开访客流程（genvisitor+incarnate，站点给任何浏览器发的
  //    匿名访客令牌，不是账号 Cookie、不保存）后重试移动页/移动公开 JSON；
  // 3) weibo.com/ajax/statuses/show?id= 桌面公开 JSON。
  // 视频直链在 page_info.media_info，图集在 pics[].large / pic_infos；视频 CDN 探活带 Referer。
  function weiboVisitorCookie(ctx) {
    return get(ctx, 'https://passport.weibo.com/visitor/genvisitor?cb=gen_callback&tid=&fp=',
      { 'User-Agent': UA_MOBILE, Referer: 'https://m.weibo.cn/' }).then(function (r1) {
        var tm = (r1.body || '').match(/"tid"\s*:\s*"([^"]+)"/);
        if (!tm) return '';
        return get(ctx, 'https://passport.weibo.com/visitor/visitor?a=incarnate&t=' +
          encodeURIComponent(tm[1]) + '&w=2&c=095&gc=&cb=cross_domain&from=weibo',
          { 'User-Agent': UA_MOBILE, Referer: 'https://m.weibo.cn/' }).then(function (r2) {
            var sub = (r2.body || '').match(/"sub"\s*:\s*"([^"]+)"/);
            var subp = (r2.body || '').match(/"subp"\s*:\s*"([^"]+)"/);
            return sub ? 'SUB=' + sub[1] + (subp ? '; SUBP=' + subp[1] : '') : '';
          });
      }).catch(function () { return ''; });
  }
  function weiboStatusFromHtml(html) {
    var data = extractAssignedJson(html, 'window.$render_data') ||
      extractAssignedJson(html, '$render_data') ||
      extractAssignedJson(html, 'render_data');
    if (!data) return null;
    return findDeep(data, function (o) {
      return o.user && o.user.screen_name && (o.page_info || o.pics || o.text != null) && (o.idstr || o.mid || o.id);
    });
  }
  function weiboIdFromUrl(url) {
    var m = url.match(/m\.weibo\.cn\/(?:status|detail)\/([A-Za-z0-9]+)/) ||
      url.match(/weibo\.com\/detail\/([A-Za-z0-9]+)/) ||
      url.match(/weibo\.com\/\d+\/([A-Za-z0-9]+)/) ||
      url.match(/weibo\.cn\/\d+\/([A-Za-z0-9]+)/);
    return m ? m[1] : '';
  }

  var weibo = {
    platform: '微博',
    match: function (url) { return hostIs(url, ['weibo.com', 'weibo.cn', 't.cn']); },
    parse: function (ctx) {
      log(ctx, '打开微博公开页');
      var id = weiboIdFromUrl(ctx.url);
      var chain = Promise.resolve(id);
      if (!id) {
        chain = get(ctx, ctx.url, { 'User-Agent': UA_MOBILE }).then(function (r) {
          var fid = (r.finalUrl || '').match(/tv\/show\/(\d+:\d+)/);
          if (fid) return 'fid:' + fid[1];
          return weiboIdFromUrl(r.finalUrl || '');
        });
      }
      return chain.then(function (wid) {
        if (!wid) throw blocked('未识别到微博帖子 ID（请复制具体博文链接）');
        if (wid.indexOf('fid:') === 0) return weiboTvShow(ctx, wid.slice(4));
        var reasons = [];
        function tryMobile(cookie) {
          var headers = { 'User-Agent': UA_MOBILE, Referer: 'https://m.weibo.cn/' };
          if (cookie) headers.Cookie = cookie;
          return get(ctx, 'https://m.weibo.cn/status/' + wid, headers).then(function (r1) {
            var s1 = weiboStatusFromHtml(r1.body);
            if (s1) return s1;
            return get(ctx, 'https://m.weibo.cn/statuses/show?id=' + wid, headers).then(function (r2) {
              var j2 = tryParseJson(r2.body);
              if (j2 && j2.ok === 1 && j2.data) return j2.data;
              reasons.push('移动页/接口 HTTP ' + r1.status + '/' + r2.status +
                (j2 && j2.msg ? ' ' + j2.msg : ''));
              return null;
            });
          });
        }
        // 1) 移动页 SSR / 移动公开 JSON（无 Cookie）
        return tryMobile('').then(function (s) {
          if (s) return s;
          // 2) 公开访客令牌后重试
          log(ctx, '微博访客验证，取匿名访客令牌重试');
          return weiboVisitorCookie(ctx).then(function (cookie) {
            if (!cookie) { reasons.push('访客令牌获取失败'); return null; }
            return tryMobile(cookie);
          });
        }).then(function (s) {
          if (s) return s;
          // 3) 桌面公开 JSON
          return get(ctx, 'https://weibo.com/ajax/statuses/show?id=' + wid, {
            'User-Agent': UA_DESKTOP, Referer: 'https://weibo.com/'
          }).then(function (r3) {
            var j3 = tryParseJson(r3.body);
            if (j3 && (j3.page_info || j3.pics || j3.text != null) && j3.user) return j3;
            reasons.push('桌面接口 HTTP ' + r3.status + (j3 && j3.message ? ' ' + j3.message : ''));
            throw blocked('微博访客验证/登录墙（' + reasons.join('；') + '）' + OVERSEAS);
          });
        }).then(function (status) { return weiboBuild(ctx, status); });
      });
    }
  };

  function weiboTvShow(ctx, fid) {
    return get(ctx, 'https://weibo.com/tv/show/' + fid, { 'User-Agent': UA_DESKTOP }).then(function (r) {
      var ogVideo = metaContent(r.body, 'og:video') || metaContent(r.body, 'og:video:url');
      if (!ogVideo) throw blocked('微博视频页未给出公开直链（访客验证/登录墙）' + OVERSEAS);
      var result = mkResult('微博', ctx.url);
      result.title = metaContent(r.body, 'og:title') || '微博视频';
      result.cover = httpsify(metaContent(r.body, 'og:image'));
      result.type = 'video';
      result.videos.push({ url: httpsify(ogVideo), quality: 0, label: '原画', mime: '', headers: { Referer: 'https://weibo.com/' } });
      return finalize(ctx, result, { Referer: 'https://weibo.com/' });
    });
  }

  function weiboBuild(ctx, status) {
    var result = mkResult('微博', ctx.url);
    result.commentRef = String(status.mid || status.idstr || status.id || '');
    var mediaStatus = status;
    // 转发帖本身没媒体时，用原帖媒体并注明
    function hasMedia(s) {
      return s && ((s.page_info && s.page_info.media_info) || (s.pics && s.pics.length) || (s.pic_ids && s.pic_ids.length));
    }
    if (!hasMedia(status) && hasMedia(status.retweeted_status)) {
      mediaStatus = status.retweeted_status;
      addNote(result, '媒体来自转发原帖');
    }
    result.desc = stripHtml(status.text || status.raw_text || '');
    result.author = (status.user && status.user.screen_name) || '';
    result.publishedAt = isoTime(status.created_at);
    result.stats = {
      likes: parseCount(status.attitudes_count), comments: parseCount(status.comments_count),
      shares: parseCount(status.reposts_count), collects: 0
    };
    // 图集
    var images = [];
    (mediaStatus.pics || []).forEach(function (p) {
      var u = (p.large && p.large.url) || p.url || '';
      if (u) images.push(httpsify(u));
      if (p.videoSrc) {
        result.videos.push({ url: httpsify(p.videoSrc), quality: 0, label: 'Live Photo', mime: '', headers: { Referer: 'https://weibo.com/' } });
      }
    });
    if (!images.length && mediaStatus.pic_ids && mediaStatus.pic_infos) {
      mediaStatus.pic_ids.forEach(function (pid) {
        var info = mediaStatus.pic_infos[pid];
        var u = info && ((info.large && info.large.url) || (info.original && info.original.url));
        if (u) images.push(httpsify(u));
      });
    }
    // 视频
    var page = mediaStatus.page_info || {};
    var mi = page.media_info || {};
    var vCandidates = [
      { url: mi.mp4_1080p_mp4 || mi.stream_url_hd, label: '1080p' },
      { url: mi.mp4_720p_mp4 || mi.mp4_hd_url, label: '720p' },
      { url: mi.stream_url || mi.mp4_sd_url || mi.mp4_360p_mp4, label: '标清' }
    ];
    var seenV = {};
    vCandidates.forEach(function (c) {
      if (!c.url || seenV[c.url]) return;
      seenV[c.url] = 1;
      result.videos.push({ url: httpsify(c.url), quality: parseInt(c.label, 10) || 0, label: c.label, mime: '', headers: { Referer: 'https://weibo.com/' } });
    });
    result.cover = httpsify((page.page_pic && page.page_pic.url) || page.page_pic || '') || images[0] || '';
    result.title = (page.title || result.desc.split('\n')[0] || '微博帖子').slice(0, 80);

    if (result.videos.length && images.length > 1) { result.type = 'mixed'; result.images = uniq(images); }
    else if (result.videos.length) { result.type = 'video'; result.images = uniq(images); }
    else if (images.length) { result.type = 'images'; result.images = uniq(images); }
    else addNote(result, '这条微博没有公开图片/视频（纯文字或媒体受限）');
    log(ctx, '已分类：' + result.type);
    return finalize(ctx, result, { Referer: 'https://weibo.com/' });
  }

  /* ================= 知乎 ================= */
  // 路径：公开页 SSR 的 script#js-initialData（entities 里的 zvideo/answer/article/pin），
  // zvideo 另有公开接口 api/v4/zvideos/{id}/card 兜底。机房 IP 常被反爬 403/安全验证拦。
  // 回答/文章正文里的图片取 data-original 原图；盐选/付费内容不碰。
  function zhihuPlaylistVideos(playlist) {
    var out = [];
    if (!playlist) return out;
    ['hd', 'sd', 'ld'].forEach(function (k) {
      var p = playlist[k];
      if (p && (p.playUrl || p.play_url)) {
        out.push({
          url: httpsify(p.playUrl || p.play_url), quality: p.height || 0,
          label: (p.height ? p.height + 'p' : k.toUpperCase()), mime: '',
          headers: { Referer: 'https://www.zhihu.com/' }
        });
      }
    });
    return out;
  }
  function zhihuImagesFromContent(html) {
    var imgs = [];
    var re = /<img[^>]+>/gi, m;
    while ((m = re.exec(html || '')) !== null) {
      var tag = m[0];
      var u = (tag.match(/data-original=["']([^"']+)["']/i) || tag.match(/\ssrc=["']([^"']+)["']/i) || [])[1];
      if (!u) continue;
      u = httpsify(decodeEntities(u));
      if (/zhimg\.com/.test(u) && !/avatar|equation|formula/.test(u)) imgs.push(u);
    }
    return uniq(imgs);
  }

  var zhihu = {
    platform: '知乎',
    match: function (url) { return hostIs(url, ['zhihu.com']); },
    parse: function (ctx) {
      log(ctx, '打开知乎公开页');
      var url = ctx.url;
      var kind = '', id = '';
      var m;
      if ((m = url.match(/\/zvideo\/(\d+)/))) { kind = 'zvideo'; id = m[1]; }
      else if ((m = url.match(/\/pin\/(\d+)/))) { kind = 'pin'; id = m[1]; }
      else if ((m = url.match(/\/answer\/(\d+)/))) { kind = 'answer'; id = m[1]; }
      else if ((m = url.match(/zhuanlan\.zhihu\.com\/p\/(\d+)/)) || (m = url.match(/\/article\/(\d+)/))) { kind = 'article'; id = m[1]; }
      if (!kind) throw blocked('未识别到知乎视频/回答/文章链接（请复制具体内容链接）');

      return get(ctx, url, { 'User-Agent': UA_DESKTOP }).then(function (resp) {
        var entity = zhihuEntityFromHtml(resp.body, kind, id);
        var chain = Promise.resolve({ entity: entity, resp: resp });
        if (!entity && kind === 'zvideo') {
          chain = get(ctx, 'https://www.zhihu.com/api/v4/zvideos/' + id + '/card', {
            'User-Agent': UA_DESKTOP, Referer: 'https://www.zhihu.com/zvideo/' + id
          }).then(function (r2) {
            var j = tryParseJson(r2.body);
            return { entity: j && (j.video || j.title) ? j : null, resp: r2 };
          });
        } else if (!entity) {
          chain = get(ctx, url, { 'User-Agent': UA_MOBILE }).then(function (r2) {
            return { entity: zhihuEntityFromHtml(r2.body, kind, id), resp: r2 };
          });
        }
        return chain.then(function (got) {
          if (!got.entity) {
            var body = (got.resp && got.resp.body) || '';
            if (/安全验证|验证码|captcha/i.test(body)) throw blocked('知乎安全验证/反爬' + OVERSEAS);
            if (got.resp && (got.resp.status === 403 || got.resp.status === 429)) {
              throw blocked('知乎反爬 HTTP ' + got.resp.status + OVERSEAS);
            }
            if (/盐选|付费|会员专享/.test(body)) throw blocked('知乎付费/盐选内容，不解析（不绕会员）');
            throw blocked('知乎公开页未给出内容数据（可能需登录）' + OVERSEAS);
          }
          return zhihuBuild(ctx, kind, got.entity);
        });
      });
    }
  };

  function zhihuEntityFromHtml(html, kind, id) {
    var data = extractScriptJson(html, 'js-initialData');
    if (!data) return null;
    var entities = (data.initialState && data.initialState.entities) || data.entities || {};
    var bucket = { zvideo: 'zvideos', answer: 'answers', article: 'articles', pin: 'pins' }[kind];
    if (entities[bucket] && entities[bucket][id]) return entities[bucket][id];
    // 兜底深搜：带 playlist 的对象（视频）或带 content 的回答/文章
    if (kind === 'zvideo') {
      return findDeep(data, function (o) { return o.video && o.video.playlist; }) ||
        findDeep(data, function (o) { return o.playlist && (o.playlist.hd || o.playlist.sd); });
    }
    return findDeep(data, function (o) {
      return String(o.id) === String(id) && (o.content != null || o.title != null);
    });
  }

  function zhihuBuild(ctx, kind, e) {
    var result = mkResult('知乎', ctx.url);
    result.author = (e.author && e.author.name) || '';
    result.publishedAt = isoTime(e.createdTime || e.created_time || e.created);
    result.stats = {
      likes: parseCount(e.voteupCount || e.voteup_count || e.likeCount),
      comments: parseCount(e.commentCount || e.comment_count),
      shares: parseCount(e.shareCount), collects: parseCount(e.favoriteCount)
    };

    if (kind === 'zvideo') {
      var video = e.video || e;
      result.title = e.title || video.title || '知乎视频';
      result.desc = stripHtml(e.description || '');
      result.cover = httpsify(video.coverUrl || video.thumbnail || e.coverUrl || '');
      result.videos = zhihuPlaylistVideos(video.playlist);
      result.type = 'video';
      return finalize(ctx, result, { Referer: 'https://www.zhihu.com/' });
    }
    if (kind === 'pin') {
      var texts = [];
      (e.content || []).forEach(function (item) {
        if (item.type === 'text') texts.push(item.content || '');
        else if (item.type === 'image' && (item.originalUrl || item.url)) result.images.push(httpsify(item.originalUrl || item.url));
        else if (item.type === 'video' && item.playlist) result.videos = result.videos.concat(zhihuPlaylistVideos(item.playlist));
      });
      result.desc = texts.join('\n');
      result.title = (result.desc.split('\n')[0] || '知乎想法').slice(0, 80);
      result.images = uniq(result.images);
      return finalize(ctx, result, { Referer: 'https://www.zhihu.com/' });
    }
    // 回答 / 文章
    result.title = (e.question && e.question.title) || e.title || '知乎内容';
    var content = e.content || '';
    result.desc = stripHtml(content).slice(0, 2000);
    result.images = zhihuImagesFromContent(content);
    result.cover = result.images[0] || httpsify(e.imageUrl || '');
    // 正文内嵌视频：data-video-id 指向 zvideo，用公开 card 接口取播放列表
    var vm = content.match(/data-video-id=["'](\d+)["']/) || content.match(/\/zvideo\/(\d+)/);
    if (!vm) {
      if (!result.images.length) addNote(result, '正文没有公开图片/视频');
      return finalize(ctx, result, { Referer: 'https://www.zhihu.com/' });
    }
    return get(ctx, 'https://www.zhihu.com/api/v4/zvideos/' + vm[1] + '/card', {
      'User-Agent': UA_DESKTOP, Referer: 'https://www.zhihu.com/'
    }).then(function (r) {
      var j = tryParseJson(r.body);
      var v = j && (j.video || j);
      if (v && v.playlist) result.videos = zhihuPlaylistVideos(v.playlist);
      else addNote(result, '正文内嵌视频未拿到公开直链');
      return finalize(ctx, result, { Referer: 'https://www.zhihu.com/' });
    }).catch(function () {
      addNote(result, '正文内嵌视频未拿到公开直链');
      return finalize(ctx, result, { Referer: 'https://www.zhihu.com/' });
    });
  }

  /* ================= 网易云音乐 ================= */
  // 路径：公开接口 api/v3/song/detail（元数据）+ 官方外链
  // music.163.com/song/media/outer/url?id={id}.mp3（免费歌 302 到 CDN mp3；
  // 会员/版权歌外链 404，如实报会员受限，不绕）。MV 走 api/mv/detail。
  var netease = {
    platform: '网易云音乐',
    match: function (url) { return hostIs(url, ['music.163.com', '163cn.tv']); },
    parse: function (ctx) {
      log(ctx, '解析网易云链接');
      var url = decodeURIComponent(ctx.url);
      var chain = Promise.resolve(url);
      if (!/(song|mv|playlist|album)[/?#]/.test(url) && !/[?&]id=\d+/.test(url)) {
        chain = get(ctx, ctx.url, { 'User-Agent': UA_MOBILE }).then(function (r) {
          return decodeURIComponent(r.finalUrl || url);
        });
      }
      return chain.then(function (finalUrl) {
        var mv = finalUrl.match(/\/mv[/?#][^ ]*?id=(\d+)/) || finalUrl.match(/\/mv\/(\d+)/);
        if (mv) return neteaseMv(ctx, mv[1]);
        var song = finalUrl.match(/\/song[/?#][^ ]*?id=(\d+)/) || finalUrl.match(/\/song\/(\d+)/) ||
          finalUrl.match(/outer\/url\?id=(\d+)/);
        if (!song) {
          if (/playlist|album|artist/.test(finalUrl)) {
            throw blocked('这是歌单/专辑/歌手页，请复制具体单曲链接再解析');
          }
          throw blocked('未识别到网易云歌曲 ID（请复制具体单曲链接）');
        }
        return neteaseSong(ctx, song[1]);
      });
    }
  };

  function neteaseSong(ctx, id) {
    log(ctx, '读取歌曲信息');
    var detailUrl = 'https://music.163.com/api/v3/song/detail?c=' +
      encodeURIComponent('[{"id":' + id + ',"v":0}]');
    return get(ctx, detailUrl, { 'User-Agent': UA_DESKTOP, Referer: 'https://music.163.com/' }).then(function (r) {
      var j = tryParseJson(r.body);
      var song = j && j.songs && j.songs[0];
      if (song) {
        song._privilege = (j.privileges && j.privileges[0]) || null; // st<0 多为地区不可用
        return song;
      }
      return get(ctx, 'https://music.163.com/api/song/detail/?ids=' + encodeURIComponent('[' + id + ']'),
        { 'User-Agent': UA_DESKTOP, Referer: 'https://music.163.com/' }).then(function (r2) {
          var j2 = tryParseJson(r2.body);
          return (j2 && j2.songs && j2.songs[0]) || null;
        });
    }).then(function (song) {
      var result = mkResult('网易云音乐', ctx.url);
      result.type = 'audio';
      var artists = '';
      if (song) {
        result.title = song.name || '网易云歌曲';
        var ar = song.ar || song.artists || [];
        artists = ar.map(function (a) { return a.name; }).join(' / ');
        result.author = artists;
        var al = song.al || song.album || {};
        result.cover = httpsify(al.picUrl || '');
        result.publishedAt = isoTime(al.publishTime);
        result.desc = al.name ? '专辑：' + al.name : '';
      } else {
        result.title = '网易云歌曲';
        addNote(result, '歌曲详情接口未返回（地区/风控），仅尝试官方外链');
      }
      var outer = 'https://music.163.com/song/media/outer/url?id=' + id + '.mp3';
      result.audio = { url: outer, title: result.title, author: artists };
      log(ctx, '探活官方外链');
      return probe(ctx, outer, { Referer: 'https://music.163.com/' }, 'audio').then(function (p) {
        if (!p.ok) {
          var priv = song && song._privilege;
          var why = priv && priv.st < 0 ? '该歌曲在当前地区不可用（地区限制）'
            : song && song.fee === 1 ? '会员歌曲，官方外链无音频（不绕会员）'
            : '官方外链无音频，多半是会员/版权或地区限制（不绕会员）';
          throw blocked('《' + result.title + '》' + why + '（外链 HTTP ' + p.status + '）' + OVERSEAS);
        }
        result.audio.url = p.finalUrl || outer;
        result.audio.mime = p.contentType;
        result.audio.size = p.contentLength;
        return result;
      });
    });
  }

  function neteaseMv(ctx, id) {
    log(ctx, '读取MV信息');
    return get(ctx, 'https://music.163.com/api/mv/detail?id=' + id + '&type=mp4',
      { 'User-Agent': UA_DESKTOP, Referer: 'https://music.163.com/' }).then(function (r) {
        var j = tryParseJson(r.body);
        var d = j && j.data;
        if (!d || !d.brs) throw blocked('网易云 MV 接口未给直链（地区/版权受限）' + OVERSEAS);
        var result = mkResult('网易云音乐', ctx.url);
        result.type = 'video';
        result.title = d.name || '网易云MV';
        result.author = d.artistName || '';
        result.cover = httpsify(d.cover || '');
        result.publishedAt = isoTime(d.publishTime);
        result.stats = {
          likes: parseCount(d.likeCount), comments: parseCount(d.commentCount),
          shares: parseCount(d.shareCount), collects: parseCount(d.subCount)
        };
        Object.keys(d.brs).sort(function (a, b) { return Number(b) - Number(a); }).forEach(function (br) {
          result.videos.push({ url: httpsify(d.brs[br]), quality: Number(br) || 0, label: br + 'p', mime: '' });
        });
        return finalize(ctx, result, { Referer: 'https://music.163.com/' });
      });
  }

  /* ================= QQ音乐 ================= */
  // 路径：公开接口 u.y.qq.com/cgi-bin/musicu.fcg（GET + data JSON）：
  // music.pf_song_detail_svr 取元数据，vkey.GetVkeyServer 取播放 purl。
  // 免费歌给 purl；会员/版权歌 purl 为空，如实报会员受限，不绕。
  function qqMusicu(ctx, payload) {
    var url = 'https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&inCharset=utf8&outCharset=utf-8&data=' +
      encodeURIComponent(JSON.stringify(payload));
    return get(ctx, url, { 'User-Agent': UA_DESKTOP, Referer: 'https://y.qq.com/' }).then(function (r) {
      return tryParseJson(r.body);
    });
  }

  var qqmusic = {
    platform: 'QQ音乐',
    match: function (url) { return hostIs(url, ['y.qq.com', 'c.y.qq.com', 'i.y.qq.com']); },
    parse: function (ctx) {
      log(ctx, '解析QQ音乐链接');
      var url = ctx.url;
      if (/\/mv\//.test(url)) throw new Error('QQ音乐 MV 暂未支持，请复制单曲链接（不绕会员/DRM）');
      var midM = url.match(/songDetail\/([A-Za-z0-9]+)/) || url.match(/[?&](?:songmid|mid)=([A-Za-z0-9]+)/);
      var chain = Promise.resolve(midM ? midM[1] : '');
      if (!midM) {
        chain = get(ctx, url, { 'User-Agent': UA_MOBILE }).then(function (r) {
          var fin = r.finalUrl || '';
          var m2 = fin.match(/songDetail\/([A-Za-z0-9]+)/) || fin.match(/[?&](?:songmid|mid)=([A-Za-z0-9]+)/) ||
            (r.body || '').match(/"songmid"\s*:\s*"([A-Za-z0-9]+)"/);
          return m2 ? m2[1] : '';
        });
      }
      return chain.then(function (mid) {
        if (!mid) throw blocked('未识别到 QQ音乐 songmid（请复制具体单曲链接）');
        return qqSong(ctx, mid);
      });
    }
  };

  function qqSong(ctx, mid) {
    log(ctx, '读取歌曲信息');
    var isNumericId = /^\d+$/.test(mid);
    var param = isNumericId ? { song_id: Number(mid) } : { song_mid: mid };
    return qqMusicu(ctx, {
      comm: { ct: 24, cv: 0 },
      songinfo: { module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq', param: param }
    }).then(function (j) {
      var track = j && j.songinfo && j.songinfo.data && j.songinfo.data.track_info;
      if (!track) {
        // 旧公开接口兜底
        return get(ctx, 'https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=' + mid +
          '&tpl=yqq_song_detail&format=json&callback=&g_tk=5381&loginUin=0&hostUin=0&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq&needNewCode=0',
          { 'User-Agent': UA_DESKTOP, Referer: 'https://y.qq.com/' }).then(function (r) {
            var j2 = tryParseJson(r.body);
            var d = j2 && j2.data && j2.data[0];
            if (!d) throw blocked('QQ音乐歌曲详情接口未返回（链接可能已失效）' + OVERSEAS);
            return {
              name: d.songname, mid: d.songmid,
              singer: (d.singer || []).map(function (s) { return { name: s.name }; }),
              album: { mid: d.albummid, name: d.albumname },
              file: { media_mid: d.strMediaMid || d.songmid },
              pay: { pay_play: d.pay && d.pay.payplay }
            };
          });
      }
      return track;
    }).then(function (track) {
      var result = mkResult('QQ音乐', ctx.url);
      result.type = 'audio';
      result.title = track.name || 'QQ音乐歌曲';
      result.author = (track.singer || []).map(function (s) { return s.name; }).join(' / ');
      var albumMid = track.album && track.album.mid;
      if (albumMid) result.cover = 'https://y.gtimg.cn/music/photo_new/T002R500x500M000' + albumMid + '.jpg';
      result.desc = track.album && track.album.name ? '专辑：' + track.album.name : '';
      var songMid = track.mid || mid;
      var mediaMid = (track.file && track.file.media_mid) || songMid;

      function tryVkey(filename) {
        return qqMusicu(ctx, {
          comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
          req_0: {
            module: 'vkey.GetVkeyServer', method: 'CgiGetVkey',
            param: {
              guid: '10000', songmid: [songMid], filename: [filename],
              songtype: [0], uin: '0', loginflag: 1, platform: '20'
            }
          }
        }).then(function (j) {
          var data = j && j.req_0 && j.req_0.data;
          var info = data && data.midurlinfo && data.midurlinfo[0];
          if (info && info.purl) {
            var sip = (data.sip && data.sip[0]) || 'https://ws.stream.qqmusic.qq.com/';
            return sip.replace(/^http:/, 'https:') + info.purl;
          }
          return '';
        });
      }

      log(ctx, '读取播放直链');
      return tryVkey('C400' + mediaMid + '.m4a').then(function (u) {
        return u || tryVkey('M500' + mediaMid + '.mp3');
      }).then(function (audioUrl) {
        if (!audioUrl) {
          var payPlay = track.pay && track.pay.pay_play;
          throw blocked('《' + result.title + '》' + (payPlay
            ? '是会员/付费歌曲，公开接口未给播放直链（不绕会员）'
            : '本身免费，但播放接口未给直链（地区限制）') + OVERSEAS);
        }
        result.audio = { url: audioUrl, title: result.title, author: result.author };
        return finalize(ctx, result, { Referer: 'https://y.qq.com/' });
      });
    });
  }


  /* ================= 评论区图片（B站 / 微博公开接口） =================
   * 只在用户主动点「评论区图片」时调用；只扫热门评论、上限约 100 条，
   * 分页之间留间隔压频率。抖音评论图不在这里（需登录态，走原生 WebView 拦截）。
   * 返回 { platform, images:[{url,author,text,likes}], scanned, total, headers, note }。 */
  function sleepMs(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }

  function probeCommentImages(ctx, images, headers) {
    if (!images.length) return Promise.resolve({ images: images, note: '' });
    var idx = {};
    if (images.length <= 12) images.forEach(function (_, i) { idx[i] = 1; });
    else [0, 1, 2, 3, images.length - 1].forEach(function (i) { idx[i] = 1; });
    var removed = 0;
    var jobs = images.map(function (im, i) {
      if (!idx[i]) return Promise.resolve(im);
      return probe(ctx, im.url, headers, 'image').then(function (p) {
        if (p.ok) { if (p.finalUrl) im.url = p.finalUrl; return im; }
        if (!p.status) return im; // 网络层没响应不武断删，下载时直连重试
        removed++;
        return null;
      });
    });
    return Promise.all(jobs).then(function (kept) {
      kept = kept.filter(Boolean);
      // 抽探全军覆没多半是当前网络被 CDN 拦，保留直链让手机下载时重试，不假装没图
      if (!kept.length && removed) {
        return { images: images, note: '评论图片直链探活未通过，下载时会直连重试，手机国内网络可能可用' };
      }
      return { images: kept, note: removed ? removed + ' 张评论图片直链已失效，已剔除' : '' };
    });
  }

  function biliAid(ctx, info) {
    if (info.commentRef && /^\d+$/.test(String(info.commentRef))) {
      return Promise.resolve(String(info.commentRef));
    }
    var url = String(info.sourceUrl || '');
    var av = url.match(/\/video\/av(\d+)/i) || url.match(/[?&]aid=(\d+)/);
    if (av) return Promise.resolve(av[1]);
    var bv = url.match(/BV[0-9A-Za-z]{10}/);
    if (!bv) return Promise.resolve('');
    return biliJson(ctx, 'https://api.bilibili.com/x/web-interface/view?bvid=' + bv[0]).then(function (view) {
      if (view.code === 0 && view.data && view.data.aid) return String(view.data.aid);
      return get(ctx, 'https://www.bilibili.com/video/' + bv[0] + '/', BILI_HEADERS).then(function (page) {
        var m = String(page.body || '').match(/"videoData"\s*:\s*\{[^}]*?"aid"\s*:\s*(\d+)/) ||
          String(page.body || '').match(/"aid"\s*:\s*([1-9]\d{4,})/);
        return m ? m[1] : '';
      });
    }).catch(function () { return ''; });
  }

  function biliCommentImages(ctx, info) {
    return biliAid(ctx, info).then(function (aid) {
      if (!aid) throw blocked('没识别到 B站视频 aid，重新解析这条再试评论区图片');
      var images = [], seen = {}, scanned = 0, total = null;
      function collect(reply) {
        if (!reply || scanned >= 100) return;
        scanned++;
        var pics = (reply.content && reply.content.pictures) || [];
        pics.forEach(function (pic) {
          var u = httpsify(pic.img_src || '');
          if (!u || seen[u]) return;
          seen[u] = 1;
          images.push({
            url: u,
            author: (reply.member && reply.member.uname) || '',
            text: stripHtml((reply.content && reply.content.message) || '').slice(0, 80),
            likes: parseCount(reply.like)
          });
        });
        (reply.replies || []).forEach(collect);
      }
      function page(offset, pageNo) {
        if (scanned >= 100 || pageNo > 6) return Promise.resolve();
        var u = 'https://api.bilibili.com/x/v2/reply/main?type=1&oid=' + aid + '&mode=3&ps=20';
        if (offset) u += '&pagination_str=' + encodeURIComponent(JSON.stringify({ offset: offset }));
        return biliJson(ctx, u).then(function (j) {
          if (j.code !== 0 || !j.data) {
            if (pageNo === 1) throw blocked('B站评论接口：' + (j.message || ('code ' + j.code)) + OVERSEAS);
            return null;
          }
          var cursor = j.data.cursor || {};
          if (total == null && cursor.all_count != null) total = parseCount(cursor.all_count);
          var replies = j.data.replies || [];
          replies.forEach(collect);
          var next = cursor.pagination_reply && cursor.pagination_reply.next_offset;
          if (!replies.length || !next || cursor.is_end) return null;
          return sleepMs(350).then(function () { return page(next, pageNo + 1); });
        });
      }
      return page('', 1).then(function () {
        return probeCommentImages(ctx, images, BILI_HEADERS);
      }).then(function (got) {
        return {
          platform: 'B站', images: got.images, scanned: scanned, total: total,
          headers: BILI_HEADERS, note: got.note
        };
      });
    });
  }

  function weiboCommentImages(ctx, info) {
    var ref = String(info.commentRef || '');
    if (!ref) {
      var idm = weiboIdFromUrl(String(info.sourceUrl || ''));
      ref = idm || '';
    }
    if (!ref) return Promise.reject(blocked('没识别到微博帖子 ID，重新解析这条再试评论区图片'));
    return weiboVisitorCookie(ctx).then(function (cookie) {
      var headers = { 'User-Agent': UA_MOBILE, Referer: 'https://m.weibo.cn/' };
      if (cookie) headers.Cookie = cookie;
      function resolveMid(mid) {
        if (/^\d+$/.test(mid)) return Promise.resolve(mid);
        // 链接里是 bid 时先换数字 mid，评论接口认 mid
        return get(ctx, 'https://m.weibo.cn/statuses/show?id=' + encodeURIComponent(mid), headers)
          .then(function (r) {
            var j = tryParseJson(r.body);
            var d = j && j.ok === 1 && j.data;
            return d ? String(d.mid || d.idstr || d.id || mid) : mid;
          }).catch(function () { return mid; });
      }
      return resolveMid(ref).then(function (mid) {
        var images = [], seen = {}, scanned = 0, total = null, stoppedEarly = false;
        function page(pageNo, maxPage) {
          if (scanned >= 100 || pageNo > 12 || (maxPage && pageNo > maxPage)) {
            return Promise.resolve();
          }
          return get(ctx, 'https://m.weibo.cn/api/comments/show?id=' +
            encodeURIComponent(mid) + '&page=' + pageNo, headers).then(function (r) {
            var j = tryParseJson(r.body);
            if (!j || j.ok !== 1 || !j.data) {
              if (pageNo === 1) {
                throw blocked('微博评论接口未返回（访客验证/登录墙，HTTP ' + r.status + '）' + OVERSEAS);
              }
              stoppedEarly = true; // 匿名访客态翻几页就被墙，如实标注扫到的范围
              return null;
            }
            var d = j.data;
            if (total == null && d.total_number != null) total = parseCount(d.total_number);
            var list = d.data || [];
            list.forEach(function (c) {
              if (scanned >= 100) return;
              scanned++;
              var pic = c.pic || {};
              var u = httpsify((pic.large && pic.large.url) || pic.url || '');
              if (u && !seen[u]) {
                seen[u] = 1;
                images.push({
                  url: u,
                  author: (c.user && c.user.screen_name) || '',
                  text: stripHtml(c.text || '').slice(0, 80),
                  likes: parseCount(c.like_counts || c.like_count)
                });
              }
              // 楼中楼内嵌评论也扫一层
              ((c.comments && c.comments.data) || []).forEach(function (sub) {
                if (scanned >= 100) return;
                scanned++;
                var sp = sub.pic || {};
                var su = httpsify((sp.large && sp.large.url) || sp.url || '');
                if (!su || seen[su]) return;
                seen[su] = 1;
                images.push({
                  url: su,
                  author: (sub.user && sub.user.screen_name) || '',
                  text: stripHtml(sub.text || '').slice(0, 80),
                  likes: parseCount(sub.like_counts || sub.like_count)
                });
              });
            });
            if (!list.length) return null;
            return sleepMs(350).then(function () { return page(pageNo + 1, d.max || maxPage); });
          });
        }
        return page(1, 0).then(function () {
          return probeCommentImages(ctx, images, { Referer: 'https://weibo.com/' });
        }).then(function (got) {
          var note = got.note;
          if (stoppedEarly && total && scanned < total) {
            note = (note ? note + '；' : '') + '微博公开接口只给了前 ' + scanned +
              ' 条评论（共 ' + total + ' 条），更后面的要登录微博才看得到';
          }
          return {
            platform: '微博', images: got.images, scanned: scanned, total: total,
            headers: { Referer: 'https://weibo.com/' }, note: note
          };
        });
      });
    });
  }

  function commentImages(ctx, info) {
    info = info || {};
    if (info.platform === 'B站') return biliCommentImages(ctx, info);
    if (info.platform === '微博') return weiboCommentImages(ctx, info);
    return Promise.reject(new Error('这个平台暂时拿不到评论区图片'));
  }

  var parsers = [douyin, kuaishou, xiaohongshu, bilibili, weibo, zhihu, netease, qqmusic];
  parsers.commentImages = commentImages;
  parsers.helpers = {
    UA_MOBILE: UA_MOBILE, UA_DESKTOP: UA_DESKTOP,
    parseCount: parseCount, stripHtml: stripHtml, probe: probe
  };
  return parsers;
});
