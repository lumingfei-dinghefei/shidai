/*
 * 拾袋 · 国外平台解析器
 * UMD：WebView 里挂全局 ShiDaiParsers.foreign（数组），Node 里 module.exports = 数组。
 * 契约见 CONTRACT（解析器契约，见 parsers-core.js 头部说明）：
 *  - 每个解析器 { platform, match(url)->bool, parse(ctx)->Promise<Result> }
 *  - ctx = { url, http:{get,head}, log(stage), signal:{cancelled} }
 *  - 只抓公开页面/公开接口，不带账号 Cookie；先分类后提取；
 *    直链用 ctx.http.head 探活，探活失败剔除并在 note 说明；
 *    被登录墙/地区/风控拦时 throw new Error('被平台拦截：具体原因')。
 */
(function (root, factory) {
  var parsers = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = parsers;
  }
  if (root) {
    root.ShiDaiParsers = root.ShiDaiParsers || {};
    root.ShiDaiParsers.foreign = parsers;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
  var UA_MOBILE = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
  // 一些平台（Instagram/Threads/Facebook）只给搜索引擎爬虫返回带媒体数据的服务端渲染页，
  // 普通浏览器 UA 拿到的是空壳。爬虫 UA 读的仍是公开页面，不带任何账号 Cookie。
  var UA_CRAWLER = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

  /* ---------------- 通用小工具 ---------------- */

  function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function str(v) { return typeof v === 'string' ? v : (v == null ? '' : String(v)); }
  function num(v) {
    if (typeof v === 'number' && isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v))) return Number(v);
    return null;
  }
  function hostOf(url) {
    try { return new URL(url).hostname.toLowerCase(); } catch (e) { return ''; }
  }
  function hostIs(url, domains) {
    var h = hostOf(url);
    for (var i = 0; i < domains.length; i++) {
      if (h === domains[i] || h.slice(-(domains[i].length + 1)) === '.' + domains[i]) return true;
    }
    return false;
  }
  function fmtTime(v) {
    if (v == null || v === '') return '';
    if (typeof v === 'number' || /^\d+$/.test(String(v))) {
      var n = Number(v);
      if (n > 1e12) n = Math.floor(n / 1000);
      if (n > 1e9 && n < 4102444800) {
        return new Date(n * 1000).toISOString().replace('T', ' ').slice(0, 19);
      }
      return '';
    }
    var s = String(v);
    var d = new Date(s);
    if (!isNaN(d.getTime()) && /\d{4}/.test(s)) return d.toISOString().replace('T', ' ').slice(0, 19);
    return s.replace('T', ' ').slice(0, 19);
  }
  function unescapeHtml(s) {
    return str(s)
      .replace(/&quot;/g, '"').replace(/&#0?34;/g, '"')
      .replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCodePoint(parseInt(h, 16)); })
      .replace(/&#(\d+);/g, function (_, d) { return String.fromCodePoint(Number(d)); })
      .replace(/&amp;/g, '&');
  }
  // 把页面里多重转义的文本还原：\/ \\u002F &amp; 等，循环到稳定为止（最多 3 轮）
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
    var re1 = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop.replace(/[:]/g, '\\:') + '["\'][^>]+content=["\']([^"\']*)["\']', 'i');
    var re2 = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']' + prop.replace(/[:]/g, '\\:') + '["\']', 'i');
    var m = html.match(re1) || html.match(re2);
    return m ? unescapeHtml(m[1]) : '';
  }
  function titleTag(html) {
    var m = str(html).match(/<title[^>]*>([^<]+)<\/title>/i);
    return m ? unescapeHtml(m[1]).trim() : '';
  }
  // 从 marker 之后第一个 { 或 [ 开始做括号配平，解析出 JSON 对象/数组
  function jsonAfterMarker(text, markers) {
    if (!text) return null;
    for (var mi = 0; mi < markers.length; mi++) {
      var idx = text.indexOf(markers[mi]);
      if (idx < 0) continue;
      var start = -1;
      for (var i = idx + markers[mi].length; i < text.length; i++) {
        if (text[i] === '{' || text[i] === '[') { start = i; break; }
        if (text[i] === ';' || text[i] === '\n') break;
      }
      if (start < 0) continue;
      var depth = 0, inStr = false, esc = false;
      for (var k = start; k < text.length; k++) {
        var c = text[k];
        if (inStr) {
          if (esc) esc = false;
          else if (c === '\\') esc = true;
          else if (c === '"') inStr = false;
        } else {
          if (c === '"') inStr = true;
          else if (c === '{' || c === '[') depth++;
          else if (c === '}' || c === ']') {
            depth--;
            if (depth === 0) {
              try { return JSON.parse(text.slice(start, k + 1)); } catch (e) { break; }
            }
          }
        }
      }
    }
    return null;
  }
  function parseJsonLoose(text) {
    try { return JSON.parse(text); } catch (e) { return null; }
  }
  // 深度查找满足 predicate 的对象（广度优先，限量），返回数组
  function deepFind(rootObj, predicate, limit) {
    var out = [];
    var queue = [rootObj];
    var seen = new Set();
    var guard = 0;
    while (queue.length && out.length < (limit || 5) && guard < 200000) {
      var cur = queue.shift();
      guard++;
      if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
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
  function dedupe(list) {
    var seen = new Set(), out = [];
    (list || []).forEach(function (x) {
      if (x && !seen.has(x)) { seen.add(x); out.push(x); }
    });
    return out;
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
      try { ctx.log(stage); } catch (e) { /* ignore */ }
    }
  }
  function blocked(reason) {
    return new Error('被平台拦截：' + reason);
  }
  function headers(ua, extra) {
    var h = { 'User-Agent': ua || UA_DESKTOP, 'Accept-Language': 'en-US,en;q=0.9,zh-CN;q=0.8' };
    if (extra) for (var k in extra) h[k] = extra[k];
    return h;
  }
  function get(ctx, url, ua, extra) {
    checkCancel(ctx);
    return ctx.http.get(url, headers(ua, extra)).then(function (r) {
      checkCancel(ctx);
      return r || { status: 0, finalUrl: url, contentType: '', body: '' };
    });
  }
  function getJson(ctx, url, ua, extra) {
    return get(ctx, url, ua, extra).then(function (r) {
      if (!r || r.status >= 400 || !r.body) return { status: r ? r.status : 0, data: null, raw: r };
      return { status: r.status, data: parseJsonLoose(r.body), raw: r };
    }).catch(function () { return { status: 0, data: null, raw: null }; });
  }

  /*
   * 探活：HEAD（桥接层 HEAD 被拒时自动改 Range GET）。
   * 判定为可用：状态 2xx/3xx 且 content-type 是媒体，或 URL 本身是 m3u8/mpd 清单
   * 且返回的不是 HTML。403/HTML 不算直链。
   */
  function probe(ctx, url, hdrs) {
    checkCancel(ctx);
    if (!url || !/^https?:\/\//.test(url)) {
      return Promise.resolve({ ok: false, status: 0, contentType: '', url: url });
    }
    return ctx.http.head(url, hdrs || headers(UA_DESKTOP)).then(function (r) {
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
      return { ok: false, status: 0, contentType: '', url: url };
    });
  }
  // 批量探活 videos 数组 [{url,quality,label,mime}]，返回 {kept, removed}
  function probeVideos(ctx, videos, hdrs) {
    var list = (videos || []).filter(function (v) { return v && v.url; });
    if (!list.length) return Promise.resolve({ kept: [], removed: 0 });
    log(ctx, '正在探活直链（' + list.length + ' 条）…');
    return Promise.all(list.map(function (v) {
      return probe(ctx, v.url, hdrs).then(function (p) {
        if (p.ok && !v.mime) v.mime = p.contentType.split(';')[0];
        return p.ok ? v : null;
      });
    })).then(function (res) {
      var kept = res.filter(Boolean);
      return { kept: kept, removed: list.length - kept.length };
    });
  }
  function probeImages(ctx, images, hdrs) {
    var list = dedupe(images || []);
    if (!list.length) return Promise.resolve({ kept: [], removed: 0 });
    return Promise.all(list.map(function (u) {
      return probe(ctx, u, hdrs).then(function (p) { return p.ok ? u : null; });
    })).then(function (res) {
      var kept = res.filter(Boolean);
      return { kept: kept, removed: list.length - kept.length };
    });
  }
  function probeAudio(ctx, audio, hdrs) {
    if (!audio || !audio.url) return Promise.resolve(null);
    return probe(ctx, audio.url, hdrs).then(function (p) {
      if (p.ok) return audio;
      // 去掉平台请求头直连重试；仍没过也保留直链（试听/下载时手机网络直连
      // 再试），标 unverified 由调用方在 note 里如实说明，不整块丢音乐。
      return probe(ctx, audio.url, {}).then(function (p2) {
        if (!p2.ok) audio.unverified = true;
        return audio;
      });
    });
  }
  function removedNote(removed, what) {
    return removed > 0 ? '有 ' + removed + ' 条' + what + '直链探活失败（403 或不是媒体文件），已剔除' : '';
  }
  function joinNotes() {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) if (arguments[i]) parts.push(arguments[i]);
    return parts.join('；');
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
      stats: { likes: null, comments: null, shares: null, collects: null },
      videos: [],
      images: [],
      audio: null,
      sourceUrl: sourceUrl,
      note: ''
    };
  }
  function mimeOf(url, fallback) {
    if (/\.m3u8(\?|$)/i.test(url)) return 'application/x-mpegurl';
    if (/\.mpd(\?|$)/i.test(url)) return 'application/dash+xml';
    if (/\.webm(\?|$)/i.test(url)) return 'video/webm';
    if (/\.mov(\?|$)/i.test(url)) return 'video/quicktime';
    return fallback || 'video/mp4';
  }
  // 分类：有视频+图片=mixed，只有视频=video，只有图片=images，只有音频=audio
  function classify(result) {
    var hasV = result.videos.length > 0;
    var hasI = result.images.length > 0;
    if (hasV && hasI) result.type = 'mixed';
    else if (hasV) result.type = 'video';
    else if (hasI) result.type = 'images';
    else if (result.audio) result.type = 'audio';
    return result;
  }

  /* ---------------- TikTok ---------------- */

  function tiktokItemFromHtml(html) {
    if (!html) return null;
    var m = html.match(/<script[^>]+id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/);
    if (m) {
      var data = parseJsonLoose(m[1]);
      if (data) {
        var found = deepFind(data, function (o) {
          return isObj(o.itemStruct) && (o.itemStruct.desc !== undefined || o.itemStruct.video || o.itemStruct.imagePost);
        }, 1);
        if (found.length) return found[0].itemStruct;
        var direct = deepFind(data, function (o) {
          return typeof o.id === 'string' && /^\d{10,}$/.test(o.id) && (isObj(o.video) || isObj(o.imagePost)) && isObj(o.author);
        }, 1);
        if (direct.length) return direct[0];
      }
    }
    var sigi = html.match(/<script[^>]+id=["']SIGI_STATE["'][^>]*>([\s\S]*?)<\/script>/);
    if (sigi) {
      var sdata = parseJsonLoose(sigi[1]);
      if (sdata) {
        var items = deepFind(sdata, function (o) {
          return isObj(o.video) && isObj(o.author) && typeof o.desc === 'string';
        }, 1);
        if (items.length) return items[0];
      }
    }
    return null;
  }
  function tiktokImages(item) {
    var out = [];
    var post = item && isObj(item.imagePost) ? item.imagePost : null;
    var images = post && Array.isArray(post.images) ? post.images : [];
    images.forEach(function (img) {
      if (!isObj(img)) return;
      var urlObj = isObj(img.imageURL) ? img.imageURL : (isObj(img.imageUrl) ? img.imageUrl : {});
      var list = Array.isArray(urlObj.urlList) ? urlObj.urlList : [];
      // 优先 jpeg/png 原图，避开 webp 预览
      var pick = list.filter(function (u) { return /\.(jpe?g|png)/i.test(u); })[0] || list[0] || str(img.url);
      if (pick) out.push(pick);
    });
    return dedupe(out);
  }

  var tiktokParser = {
    platform: 'TikTok',
    match: function (url) { return hostIs(url, ['tiktok.com']); },
    parse: function (ctx) {
      var url = ctx.url;
      var result = baseResult('TikTok', url);
      log(ctx, '正在打开 TikTok 公开页面…');
      var isPhoto = /\/photo\//.test(url);
      // 实测：桌面页给的视频直链无 Cookie 可下，移动页直链常 403；
      // 但图集帖桌面页常常没有数据、移动页才有。所以视频先桌面、图集先移动，缺数据再换另一版。
      var order = isPhoto ? [UA_MOBILE, UA_DESKTOP] : [UA_DESKTOP, UA_MOBILE];
      var item = null;
      var finalUrl = url;
      function tryUa(i) {
        if (i >= order.length) return Promise.resolve();
        return get(ctx, url, order[i]).then(function (r) {
          if (r.finalUrl) finalUrl = r.finalUrl;
          if (r.status < 400 && r.body) {
            var it = tiktokItemFromHtml(r.body);
            if (it) {
              var better = !item ||
                (tiktokImages(it).length && !tiktokImages(item).length) ||
                (isObj(it.video) && Array.isArray(it.video.bitrateInfo) && it.video.bitrateInfo.length &&
                 !(isObj(item.video) && Array.isArray(item.video.bitrateInfo) && item.video.bitrateInfo.length));
              if (better) item = it;
            }
          }
          var hasMedia = item && (tiktokImages(item).length ||
            (isObj(item.video) && (item.video.playAddr || (Array.isArray(item.video.bitrateInfo) && item.video.bitrateInfo.length))));
          if (!hasMedia && i + 1 < order.length) return tryUa(i + 1);
          return undefined;
        }).catch(function (e) {
          if (e && e.cancelled) throw e;
          if (i + 1 < order.length) return tryUa(i + 1);
          return undefined;
        });
      }
      return tryUa(0).then(function () {
        if (!item) {
          // 拿 oEmbed 补标题/封面信息后如实报错（不带 Cookie 绕登录墙）
          return getJson(ctx, 'https://www.tiktok.com/oembed?url=' + encodeURIComponent(finalUrl), UA_DESKTOP)
            .then(function (res) {
              var extra = '';
              if (res.data && res.data.title) extra = '（作品标题：' + str(res.data.title).slice(0, 60) + '）';
              throw blocked('TikTok 公开页面没给出这条作品的数据，可能是私密/已删除、地区限制或被登录墙拦了' + extra);
            });
        }
        result.sourceUrl = finalUrl;
        result.desc = str(item.desc);
        result.title = result.desc;
        var author = isObj(item.author) ? item.author : {};
        result.author = str(author.nickname) || str(author.uniqueId);
        var stats = isObj(item.statsV2) ? item.statsV2 : (isObj(item.stats) ? item.stats : {});
        result.stats = {
          likes: num(stats.diggCount),
          comments: num(stats.commentCount),
          shares: num(stats.shareCount),
          collects: num(stats.collectCount)
        };
        result.publishedAt = fmtTime(item.createTime);
        var plays = num(stats.playCount);
        var playNote = plays !== null ? '播放量 ' + plays : '';
        var music = isObj(item.music) ? item.music : {};
        var musicTitle = str(music.title);
        var musicAuthor = str(music.authorName);
        result.musicTitle = musicTitle && musicAuthor && musicTitle.indexOf(musicAuthor) < 0
          ? musicTitle + ' — ' + musicAuthor
          : musicTitle || musicAuthor;
        var audio = str(music.playUrl)
          ? { url: str(music.playUrl), title: musicTitle || '背景音乐', author: musicAuthor }
          : null;
        var video = isObj(item.video) ? item.video : {};
        result.cover = str(video.cover) || str(video.originCover) || str(video.dynamicCover);
        var images = tiktokImages(item);

        // 先分类：有 imagePost 就是图集帖，封面+音频不算视频
        if (images.length) {
          log(ctx, '这是图集帖，正在探活图片…');
          return Promise.all([probeImages(ctx, images), probeAudio(ctx, audio)]).then(function (res) {
            result.images = res[0].kept;
            result.audio = res[1];
            if (!result.cover && result.images[0]) result.cover = result.images[0];
            result.note = joinNotes(
              result.audio
                ? '这是 TikTok 多图帖（共 ' + result.images.length + ' 张图），背景音乐已单独提取，在下面可以试听和下载。'
                : '这是 TikTok 多图帖（共 ' + result.images.length + ' 张图）。这条的背景音乐平台没公开直链，暂时只能下图片。',
              playNote,
              removedNote(res[0].removed, '图片'),
              result.audio && result.audio.unverified ? '背景音乐直链探活未通过，试听/下载时会直连重试' : ''
            );
            if (!result.images.length) throw blocked('TikTok 图集图片直链探活全部失败（403 防盗链），过一会儿重新解析再试');
            return classify(result);
          });
        }

        // 视频帖：收集各清晰度候选，探活后保留可用的
        var candidates = [];
        var seen = new Set();
        function addCandidate(u, height, width, bitrate) {
          if (!/^https?:\/\//.test(u || '') || seen.has(u)) return;
          seen.add(u);
          candidates.push({ url: u, height: height || 0, width: width || 0, bitrate: bitrate || 0 });
        }
        (Array.isArray(video.bitrateInfo) ? video.bitrateInfo : []).forEach(function (entry) {
          if (!isObj(entry)) return;
          var playAddr = isObj(entry.PlayAddr) ? entry.PlayAddr : {};
          (Array.isArray(playAddr.UrlList) ? playAddr.UrlList : []).forEach(function (u) {
            if (/\/aweme\/v1\/play\//.test(u) || /tiktokcdn/.test(u)) {
              addCandidate(u, num(playAddr.Height), num(playAddr.Width), num(entry.Bitrate));
            }
          });
        });
        var struct = isObj(video.PlayAddrStruct) ? video.PlayAddrStruct : {};
        (Array.isArray(struct.UrlList) ? struct.UrlList : []).forEach(function (u) {
          if (/\/aweme\/v1\/play\//.test(u) || /tiktokcdn/.test(u)) {
            addCandidate(u, num(struct.Height) || num(video.height), num(struct.Width) || num(video.width), 0);
          }
        });
        addCandidate(str(video.playAddr), num(video.height), num(video.width), 0);
        addCandidate(str(video.downloadAddr), num(video.height), num(video.width), 0);
        // 实测：CDN 直链（v16/v19-webapp-prime）无 Cookie 常 403，
        // www.tiktok.com/aweme/v1/play/ 播放地址 Range 探活可通，优先探它；
        // 同清晰度的镜像先都留着探活，探活后再按清晰度去重。
        candidates.sort(function (a, b) {
          var aPlay = /\/aweme\/v1\/play\//.test(a.url) ? 1 : 0;
          var bPlay = /\/aweme\/v1\/play\//.test(b.url) ? 1 : 0;
          return (bPlay - aPlay) || (b.height - a.height) || (b.bitrate - a.bitrate);
        });
        var videos = candidates.slice(0, 6).map(function (c) {
          var shortSide = c.width && c.height ? Math.min(c.width, c.height) : c.height;
          var q = shortSide ? shortSide + 'p' : '';
          return {
            url: c.url,
            quality: q,
            label: q ? q + (c.width ? '（' + c.width + '×' + c.height + '）' : '') : '原画',
            mime: 'video/mp4'
          };
        });
        return Promise.all([probeVideos(ctx, videos), probeAudio(ctx, audio)]).then(function (res) {
          var seenQuality = new Set();
          result.videos = res[0].kept.filter(function (v) {
            var key = v.quality || v.url;
            if (seenQuality.has(key)) return false;
            seenQuality.add(key);
            return true;
          }).slice(0, 4);
          result.audio = res[1];
          result.note = joinNotes(
            playNote,
            removedNote(res[0].removed, '视频'),
            result.audio && result.audio.unverified ? '背景音乐直链探活未通过，试听/下载时会直连重试' : ''
          );
          if (!result.videos.length) {
            throw blocked('TikTok 视频直链探活全部失败（无 Cookie 时被防盗链 403 拦下），过一会儿重新解析再试');
          }
          return classify(result);
        });
      });
    }
  };

  /* ---------------- X / Twitter ---------------- */

  function xToken(id) {
    // 官方嵌入（syndication）接口的公开 token 算法，react-tweet 等开源项目同款
    return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  }
  function xFinish(ctx, result, videos, images, routeNote) {
    return Promise.all([probeVideos(ctx, videos), probeImages(ctx, images)]).then(function (res) {
      result.videos = res[0].kept;
      result.images = res[1].kept;
      if (!result.cover) {
        result.cover = result.images[0] || '';
      }
      result.note = joinNotes(routeNote, removedNote(res[0].removed, '视频'), removedNote(res[1].removed, '图片'));
      if (!result.videos.length && !result.images.length) {
        if (videos.length || images.length) {
          throw blocked('X 媒体直链探活全部失败（403 或已过期），重新解析再试');
        }
        throw new Error('这条 X 帖子是纯文字，没有视频或图片可下载，文案可以复制');
      }
      return classify(result);
    });
  }

  var xParser = {
    platform: 'X',
    match: function (url) {
      return hostIs(url, ['x.com', 'twitter.com', 'fixupx.com', 'fxtwitter.com', 'vxtwitter.com']);
    },
    parse: function (ctx) {
      var url = ctx.url;
      var m = url.match(/\/status(?:es)?\/(\d+)/);
      if (!m) {
        return Promise.reject(new Error('这条 X 链接里没有帖子编号，打开具体帖子复制带 /status/数字 的链接再粘'));
      }
      var id = m[1];
      var result = baseResult('X', url);
      log(ctx, '正在读取 X 帖子…');

      // 路线1：官方嵌入接口 cdn.syndication.twimg.com（机房 IP 常 403，手机直连可能通）
      var syndUrl = 'https://cdn.syndication.twimg.com/tweet-result?id=' + id +
        '&lang=en&token=' + xToken(id);
      return getJson(ctx, syndUrl, UA_DESKTOP).then(function (res) {
        var d = res.data;
        if (d && (d.text !== undefined || d.mediaDetails || d.photos)) {
          result.desc = str(d.text);
          result.title = result.desc.slice(0, 120);
          var user = isObj(d.user) ? d.user : {};
          result.author = str(user.name) || str(user.screen_name);
          result.publishedAt = fmtTime(d.created_at);
          result.stats = {
            likes: num(d.favorite_count),
            comments: num(d.conversation_count),
            shares: num(d.retweet_count) || num(d.quote_count),
            collects: null
          };
          var videos = [], images = [];
          (Array.isArray(d.mediaDetails) ? d.mediaDetails : []).forEach(function (media) {
            if (!isObj(media)) return;
            if (media.type === 'photo') {
              if (media.media_url_https) images.push(media.media_url_https + '?name=orig');
            } else if (isObj(media.video_info) && Array.isArray(media.video_info.variants)) {
              var mp4s = media.video_info.variants.filter(function (v) {
                return v && v.content_type === 'video/mp4' && v.url;
              }).sort(function (a, b) { return (num(b.bitrate) || 0) - (num(a.bitrate) || 0); });
              mp4s.slice(0, 3).forEach(function (v, i) {
                var wh = str(v.url).match(/\/(\d+)x(\d+)\//);
                videos.push({
                  url: v.url,
                  quality: wh ? wh[2] + 'p' : '',
                  label: (wh ? wh[1] + '×' + wh[2] : 'MP4') + (i === 0 ? '（最高）' : ''),
                  mime: 'video/mp4'
                });
              });
              if (!result.cover && media.media_url_https) result.cover = media.media_url_https;
            }
          });
          (Array.isArray(d.photos) ? d.photos : []).forEach(function (p) {
            if (p && p.url) images.push(p.url + '?name=orig');
          });
          return xFinish(ctx, result, videos, dedupe(images), '经 X 官方嵌入接口解析');
        }
        // 路线2：FxTwitter 公开嵌入接口（只传帖子编号，空间版实测可用）
        log(ctx, '官方嵌入接口没通，换公开嵌入接口…');
        return getJson(ctx, 'https://api.fxtwitter.com/status/' + id, UA_DESKTOP).then(function (res2) {
          var tweet = res2.data && isObj(res2.data.tweet) ? res2.data.tweet : null;
          if (!tweet) {
            // 路线3：vxTwitter
            return getJson(ctx, 'https://api.vxtwitter.com/status/' + id, UA_DESKTOP).then(function (res3) {
              var d3 = res3.data;
              if (!d3 || d3.text === undefined) {
                throw blocked('X 把公开页面挡在登录墙后面，公开嵌入接口也没返回这条帖子（可能已删除、私密或限流）');
              }
              result.desc = str(d3.text);
              result.title = result.desc.slice(0, 120);
              result.author = str(d3.user_name) || str(d3.user_screen_name);
              result.publishedAt = fmtTime(d3.date_epoch);
              result.stats = {
                likes: num(d3.likes), comments: num(d3.replies),
                shares: num(d3.retweets), collects: null
              };
              var videos3 = [], images3 = [];
              (Array.isArray(d3.media_extended) ? d3.media_extended : []).forEach(function (media) {
                if (!isObj(media) || !media.url) return;
                if (media.type === 'video' || media.type === 'gif') {
                  videos3.push({ url: media.url, quality: '', label: 'MP4', mime: 'video/mp4' });
                  if (!result.cover && media.thumbnail_url) result.cover = media.thumbnail_url;
                } else {
                  images3.push(media.url);
                }
              });
              return xFinish(ctx, result, videos3, dedupe(images3), '经 vxTwitter 公开嵌入接口兜底解析（只传了帖子编号）');
            });
          }
          result.desc = str(tweet.text);
          result.title = result.desc.slice(0, 120);
          var author = isObj(tweet.author) ? tweet.author : {};
          result.author = str(author.name) || str(author.screen_name);
          result.publishedAt = fmtTime(tweet.created_timestamp) || fmtTime(tweet.created_at);
          result.stats = {
            likes: num(tweet.likes), comments: num(tweet.replies),
            shares: num(tweet.retweets), collects: num(tweet.bookmarks)
          };
          var views = num(tweet.views);
          var media = isObj(tweet.media) ? tweet.media : {};
          var all = Array.isArray(media.all) ? media.all : [];
          var videos = [], images = [];
          all.forEach(function (item) {
            if (!isObj(item) || !item.url) return;
            if (item.type === 'video' || item.type === 'gif') {
              var h = num(item.height);
              videos.push({
                url: item.url,
                quality: h ? h + 'p' : '',
                label: h && num(item.width) ? num(item.width) + '×' + h : 'MP4',
                mime: 'video/mp4'
              });
              if (!result.cover && item.thumbnail_url) result.cover = item.thumbnail_url;
            } else if (item.type === 'photo') {
              images.push(item.url);
            }
          });
          // media.all 缺失时退到 photos/videos 分组
          if (!all.length) {
            (Array.isArray(media.photos) ? media.photos : []).forEach(function (p) {
              if (p && p.url) images.push(p.url);
            });
            (Array.isArray(media.videos) ? media.videos : []).forEach(function (v) {
              if (v && v.url) {
                videos.push({ url: v.url, quality: '', label: 'MP4', mime: 'video/mp4' });
                if (!result.cover && v.thumbnail_url) result.cover = v.thumbnail_url;
              }
            });
          }
          return xFinish(ctx, result, videos, dedupe(images),
            joinNotes('经 FxTwitter 公开嵌入接口解析（只传了帖子编号）',
              views !== null ? '浏览量 ' + views : ''));
        });
      });
    }
  };

  /* ---------------- YouTube ---------------- */

  function youtubeId(url) {
    try {
      var u = new URL(url);
      if (/(^|\.)youtu\.be$/.test(u.hostname)) {
        return u.pathname.split('/').filter(Boolean)[0] || '';
      }
      var v = u.searchParams.get('v');
      if (v) return v;
      var m = u.pathname.match(/\/(?:shorts|live|embed|v|clip)\/([\w-]{6,})/);
      return m ? m[1] : '';
    } catch (e) { return ''; }
  }

  var youtubeParser = {
    platform: 'YouTube',
    match: function (url) {
      return hostIs(url, ['youtube.com', 'youtu.be', 'youtube-nocookie.com']);
    },
    parse: function (ctx) {
      var url = ctx.url;
      var id = youtubeId(url);
      if (!id) {
        return Promise.reject(new Error('这条 YouTube 链接里没找到视频编号，打开具体视频复制链接再粘'));
      }
      var result = baseResult('YouTube', 'https://www.youtube.com/watch?v=' + id);
      result.cover = 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg';
      log(ctx, '正在打开 YouTube 公开页面…');
      // 先移动页、再桌面页：哪版给 streamingData 用哪版
      return get(ctx, 'https://m.youtube.com/watch?v=' + id, UA_MOBILE).then(function (r) {
        var page = r && r.status < 400 ? r.body : '';
        if (page && page.indexOf('streamingData') >= 0) return page;
        return get(ctx, 'https://www.youtube.com/watch?v=' + id, UA_DESKTOP).then(function (r2) {
          return (r2 && r2.body) || page || '';
        });
      }).then(function (page) {
        var details = jsonAfterMarker(page, ['"videoDetails":']);
        var streaming = jsonAfterMarker(page, ['"streamingData":']);
        var micro = jsonAfterMarker(page, ['"playerMicroformatRenderer":']);
        var playability = jsonAfterMarker(page, ['"playabilityStatus":']);
        if (isObj(details)) {
          result.title = str(details.title);
          result.desc = str(details.shortDescription) || result.title;
          result.author = str(details.author);
          var thumbs = isObj(details.thumbnail) && Array.isArray(details.thumbnail.thumbnails)
            ? details.thumbnail.thumbnails : [];
          if (thumbs.length && thumbs[thumbs.length - 1].url) {
            result.cover = thumbs[thumbs.length - 1].url;
          }
        }
        if (isObj(micro)) {
          result.publishedAt = fmtTime(micro.publishDate || micro.uploadDate);
          result.stats.likes = num(micro.likeCount);
          if (!result.author) result.author = str(micro.ownerChannelName);
        }
        var status = isObj(playability) ? str(playability.status) : '';
        var reason = isObj(playability) ? str(playability.reason) : '';

        function finishWithOembed(err) {
          if (result.title) throw err;
          return getJson(ctx,
            'https://www.youtube.com/oembed?url=' + encodeURIComponent(result.sourceUrl) + '&format=json',
            UA_DESKTOP).then(function (res) {
              if (res.data) {
                result.title = str(res.data.title) || result.title;
                result.author = str(res.data.author_name) || result.author;
                result.cover = str(res.data.thumbnail_url) || result.cover;
              }
              err.partial = result;
              throw err;
            });
        }

        if (status && status !== 'OK' && status !== 'LIVE_STREAM_OFFLINE') {
          var why = status === 'LOGIN_REQUIRED'
            ? 'YouTube 把公开页面拦在机器人/登录验证后面（LOGIN_REQUIRED）'
            : 'YouTube 说这条现在播不了（' + status + (reason ? '：' + reason : '') + '），可能是地区/年龄限制或已下架';
          return finishWithOembed(blocked(why));
        }
        if (!isObj(streaming)) {
          return finishWithOembed(blocked('YouTube 公开页面没给出格式列表（可能被机器人验证拦了），过一会儿重新解析再试'));
        }

        var muxed = [], adaptiveVideo = [], adaptiveAudio = [], cipherCount = 0;
        (Array.isArray(streaming.formats) ? streaming.formats : []).forEach(function (f) {
          if (!isObj(f)) return;
          if (f.url) muxed.push(f);
          else if (f.signatureCipher) cipherCount++;
        });
        (Array.isArray(streaming.adaptiveFormats) ? streaming.adaptiveFormats : []).forEach(function (f) {
          if (!isObj(f)) return;
          if (!f.url) { if (f.signatureCipher) cipherCount++; return; }
          if (str(f.mimeType).indexOf('video/') === 0) adaptiveVideo.push(f);
          else if (str(f.mimeType).indexOf('audio/') === 0) adaptiveAudio.push(f);
        });
        muxed.sort(function (a, b) { return (num(b.height) || 0) - (num(a.height) || 0); });
        adaptiveVideo.sort(function (a, b) { return (num(b.height) || 0) - (num(a.height) || 0); });
        adaptiveAudio.sort(function (a, b) { return (num(b.bitrate) || 0) - (num(a.bitrate) || 0); });

        var videos = [];
        muxed.slice(0, 3).forEach(function (f) {
          videos.push({
            url: f.url,
            quality: str(f.qualityLabel) || ((num(f.height) || '') + 'p'),
            label: (str(f.qualityLabel) || ((num(f.height) || '') + 'p')) + ' · 音画合一',
            mime: str(f.mimeType).split(';')[0] || 'video/mp4'
          });
        });
        // 没有音画合一时才把纯视频轨列出来，并标清没声音
        if (!videos.length) {
          var seenH = new Set();
          adaptiveVideo.forEach(function (f) {
            var h = num(f.height) || 0;
            if (seenH.has(h) || videos.length >= 3) return;
            seenH.add(h);
            videos.push({
              url: f.url,
              quality: str(f.qualityLabel) || (h + 'p'),
              label: (str(f.qualityLabel) || (h + 'p')) + ' · 纯视频轨（没声音）',
              mime: str(f.mimeType).split(';')[0] || 'video/mp4'
            });
          });
        }
        if (streaming.hlsManifestUrl) {
          videos.push({
            url: streaming.hlsManifestUrl,
            quality: '',
            label: 'HLS 流媒体（直播/清单）',
            mime: 'application/x-mpegurl'
          });
        }
        var audio = adaptiveAudio.length
          ? { url: adaptiveAudio[0].url, title: (result.title || 'YouTube 音频') + '（音频轨）', author: result.author }
          : null;

        if (!videos.length && !audio) {
          // 实测结论：360p 音画合一在部分网络/页面版本会给明文直链；
          // 只给 signatureCipher 时直链探活必 403，拾袋不破解签名，如实报错。
          return finishWithOembed(blocked(
            'YouTube 这次只给带签名的格式（含 360p 音画合一签名轨），' +
            '公开页面没给可直接下载的直链；拾袋不破解签名。可以打开原链接看，或过一会儿重新解析'));
        }
        return Promise.all([probeVideos(ctx, videos), probeAudio(ctx, audio)]).then(function (res) {
          result.videos = res[0].kept;
          result.audio = res[1];
          result.note = joinNotes(
            muxed.length ? '360p 等音画合一格式可直接下载；高清是音画分离签名轨，公开页不给直链' : '',
            !muxed.length && result.videos.length ? '只有纯视频轨（没声音），音频轨单独在下面' : '',
            streaming.hlsManifestUrl ? '含 HLS 流媒体清单' : '',
            removedNote(res[0].removed, '视频')
          );
          if (!result.videos.length && !result.audio) {
            var e = blocked('YouTube 直链探活全部失败（签名/防盗链 403），过一会儿重新解析再试');
            e.partial = result;
            throw e;
          }
          return classify(result);
        });
      });
    }
  };

  /* ---------------- Instagram ---------------- */

  function igLargest(resources, fallback) {
    var list = Array.isArray(resources) ? resources.filter(function (r) { return r && r.src; }) : [];
    if (!list.length) return fallback || '';
    list.sort(function (a, b) {
      return ((num(b.config_width) || 0) * (num(b.config_height) || 0)) -
             ((num(a.config_width) || 0) * (num(a.config_height) || 0));
    });
    return list[0].src;
  }

  var instagramParser = {
    platform: 'Instagram',
    match: function (url) { return hostIs(url, ['instagram.com', 'instagr.am']); },
    parse: function (ctx) {
      var url = ctx.url;
      var result = baseResult('Instagram', url);
      log(ctx, '正在打开 Instagram 公开嵌入页…');
      var codeMatch = url.match(/\/(?:p|reel|reels|tv)\/([\w-]+)/);
      function resolveCode() {
        if (codeMatch) return Promise.resolve(codeMatch[1]);
        // /share/ 等短链先跟随重定向拿到帖子 code
        return get(ctx, url, UA_DESKTOP).then(function (r) {
          var m = str(r.finalUrl).match(/\/(?:p|reel|reels|tv)\/([\w-]+)/);
          return m ? m[1] : '';
        }).catch(function (e) {
          if (e && e.cancelled) throw e;
          return '';
        });
      }
      return resolveCode().then(function (code) {
        if (!code) {
          throw new Error('这条 Instagram 链接不是具体帖子，打开帖子或 Reel 复制带 /p/ 或 /reel/ 的链接再粘');
        }
        var isReel = /\/(reel|reels|tv)\//.test(url);
        // 爬虫 UA 读嵌入页才有 gql_data；普通 UA 是空壳（实测）
        return get(ctx, 'https://www.instagram.com/p/' + code + '/embed/captioned/', UA_CRAWLER)
          .then(function (r) {
            var html = r && r.status < 400 ? r.body : '';
            var media = null;
            if (html) {
              var ctxMatch = html.match(/"contextJSON":"((?:[^"\\]|\\.)*)"/);
              if (ctxMatch) {
                try {
                  var ctxData = JSON.parse(JSON.parse('"' + ctxMatch[1] + '"'));
                  if (ctxData && isObj(ctxData.gql_data)) media = ctxData.gql_data.shortcode_media;
                } catch (e) { /* 落到正则兜底 */ }
              }
            }
            var videos = [], images = [];
            if (isObj(media)) {
              var owner = isObj(media.owner) ? media.owner : {};
              result.author = str(owner.full_name) || str(owner.username);
              var captionEdges = isObj(media.edge_media_to_caption) &&
                Array.isArray(media.edge_media_to_caption.edges)
                ? media.edge_media_to_caption.edges : [];
              if (captionEdges.length && isObj(captionEdges[0].node)) {
                result.desc = str(captionEdges[0].node.text);
                result.title = result.desc.slice(0, 120);
              }
              var like = isObj(media.edge_media_preview_like) ? media.edge_media_preview_like
                : (isObj(media.edge_liked_by) ? media.edge_liked_by : {});
              var comment = isObj(media.edge_media_to_comment) ? media.edge_media_to_comment
                : (isObj(media.edge_media_to_parent_comment) ? media.edge_media_to_parent_comment : {});
              result.stats.likes = num(like.count);
              result.stats.comments = num(comment.count);
              result.publishedAt = fmtTime(media.taken_at_timestamp);
              result.cover = igLargest(media.display_resources, str(media.display_url));

              var children = isObj(media.edge_sidecar_to_children) &&
                Array.isArray(media.edge_sidecar_to_children.edges)
                ? media.edge_sidecar_to_children.edges : [];
              if (children.length) {
                // 轮播：逐张分类，视频项给视频、图片项给图
                children.forEach(function (edge) {
                  var node = isObj(edge) && isObj(edge.node) ? edge.node : null;
                  if (!node) return;
                  if (node.is_video && node.video_url) {
                    videos.push({ url: node.video_url, quality: '', label: '轮播视频 MP4', mime: 'video/mp4' });
                  } else {
                    var img = igLargest(node.display_resources, str(node.display_url));
                    if (img) images.push(img);
                  }
                });
              } else if (media.is_video && media.video_url) {
                videos.push({ url: media.video_url, quality: '', label: 'MP4', mime: 'video/mp4' });
              } else if (result.cover) {
                images.push(result.cover);
              }
            }
            if (!videos.length && !images.length && html) {
              // 正则兜底：从转义文本里扫 video_url / display_url
              var text = unescapeDeep(html);
              var vids = [];
              text.replace(/"video_url":"(https:[^"]+?\.mp4[^"]*)"/g, function (_, u) { vids.push(u); return _; });
              var displays = [];
              text.replace(/"display_url":"(https:[^"]+?\.(?:jpg|png|webp)[^"]*)"/g, function (_, u) {
                if (!/profile_pic|-19\/|static\.cdninstagram/.test(u)) displays.push(u);
                return _;
              });
              var seenFile = new Set();
              displays = displays.filter(function (u) {
                var file = u.split('?')[0].split('/').pop();
                if (seenFile.has(file)) return false;
                seenFile.add(file);
                return true;
              });
              dedupe(vids).forEach(function (u) {
                videos.push({ url: u, quality: '', label: 'MP4', mime: 'video/mp4' });
              });
              images = displays.slice(0, 20);
              if (!result.cover && images[0]) result.cover = images[0];
              var username = text.match(/"username":"([\w.]+)"/);
              if (username && !result.author) result.author = username[1];
            }
            if (!videos.length && !images.length) {
              throw blocked('Instagram 公开嵌入页没给出媒体直链，可能是私密账号、帖子已删除或被登录墙拦了');
            }
            return Promise.all([probeVideos(ctx, videos), probeImages(ctx, images)]).then(function (res) {
              result.videos = res[0].kept;
              result.images = res[1].kept;
              if (!result.cover) result.cover = result.images[0] || '';
              var notes = [];
              if (isReel && !result.videos.length && result.images.length) {
                notes.push('这条 Reel 公开页只给了封面图、没给视频直链，目前只能下封面；过一会儿重新解析再试');
              }
              if (result.images.length > 1) notes.push('轮播帖共 ' + result.images.length + ' 张图');
              notes.push(removedNote(res[0].removed, '视频'));
              notes.push(removedNote(res[1].removed, '图片'));
              result.note = joinNotes.apply(null, notes);
              if (!result.videos.length && !result.images.length) {
                throw blocked('Instagram 媒体直链探活全部失败（403 或已过期），重新解析再试');
              }
              return classify(result);
            });
          });
      });
    }
  };

  /* ---------------- Facebook ---------------- */

  var facebookParser = {
    platform: 'Facebook',
    match: function (url) { return hostIs(url, ['facebook.com', 'fb.watch', 'fb.com']); },
    parse: function (ctx) {
      var url = ctx.url;
      var result = baseResult('Facebook', url);
      log(ctx, '正在打开 Facebook 公开页面…');
      // fb.watch / share 短链先解析成正式链接
      var resolveStep = /fb\.watch|\/share\//.test(url)
        ? get(ctx, url, UA_DESKTOP).then(function (r) {
            return r && r.finalUrl ? r.finalUrl : url;
          }).catch(function (e) {
            if (e && e.cancelled) throw e;
            return url;
          })
        : Promise.resolve(url);
      return resolveStep.then(function (canonical) {
        result.sourceUrl = canonical;
        var isVideo = /\/(watch|reel|reels|videos|video)\b|[?&]v=\d+/.test(canonical);
        // 元数据：爬虫 UA 的 og 标签最全
        return get(ctx, canonical, UA_CRAWLER).then(function (pageRes) {
          var html = pageRes && pageRes.status < 400 ? pageRes.body : '';
          var ogTitle = metaContent(html, 'og:title');
          result.cover = metaContent(html, 'og:image');
          result.desc = metaContent(html, 'og:description');
          var parts = ogTitle.split('|').map(function (x) { return x.trim(); }).filter(Boolean);
          var statsPart = '';
          if (parts.length >= 2) {
            statsPart = parts.filter(function (x) {
              return /views|reactions|播放|心情|反应|观看|分享/i.test(x) && x.length < 60;
            })[0] || '';
            var titlePart = parts.filter(function (x) {
              return x !== statsPart && x.toLowerCase() !== 'facebook';
            }).sort(function (a, b) { return b.length - a.length; })[0];
            if (titlePart) result.title = titlePart;
          }
          if (!result.title) result.title = ogTitle;
          if (!result.desc) result.desc = result.title;
          var pathAuthor = canonical.match(/facebook\.com\/([\w.]+)\/(?:videos|posts|photos)/);
          if (pathAuthor) result.author = pathAuthor[1];

          function scanSrc(text, keys) {
            var out = [];
            var plain = unescapeDeep(text || '');
            keys.forEach(function (key) {
              var re = new RegExp('"' + key + '":"(https:[^"]+?\\.mp4[^"]*)"', 'g');
              var m;
              while ((m = re.exec(plain)) !== null) out.push({ key: key, url: m[1] });
            });
            return out;
          }
          function toVideos(found) {
            var seen = new Set(), videos = [];
            // HD 优先
            found.sort(function (a, b) {
              return (b.key.indexOf('hd') >= 0 ? 1 : 0) - (a.key.indexOf('hd') >= 0 ? 1 : 0);
            });
            found.forEach(function (f) {
              if (seen.has(f.url)) return;
              seen.add(f.url);
              var isHd = f.key.indexOf('hd') >= 0;
              videos.push({
                url: f.url,
                quality: isHd ? 'HD' : 'SD',
                label: isHd ? 'HD 高清 MP4' : 'SD 标清 MP4',
                mime: 'video/mp4'
              });
            });
            return videos.slice(0, 4);
          }

          var videos = toVideos(scanSrc(html,
            ['browser_native_hd_url', 'browser_native_sd_url', 'playable_url_quality_hd', 'playable_url']));
          // lookaside crawler 链接不是直链 mp4，探活会过滤；插件页的 hd_src/sd_src 才是真直链
          var needPlugin = isVideo && !videos.some(function (v) { return /\.mp4/.test(v.url); });
          var pluginStep = needPlugin
            ? get(ctx,
                'https://www.facebook.com/plugins/video.php?href=' +
                  encodeURIComponent(canonical) + '&show_text=false',
                UA_DESKTOP).then(function (embedRes) {
                var embedHtml = embedRes && embedRes.status < 400 ? embedRes.body : '';
                var found = scanSrc(embedHtml,
                  ['hd_src_no_ratelimit', 'hd_src', 'sd_src_no_ratelimit', 'sd_src']);
                if (found.length) videos = toVideos(found);
                if (!result.cover) {
                  var poster = unescapeDeep(embedHtml).match(/"poster":"(https:[^"]+?\.(?:jpg|png)[^"]*)"/);
                  if (poster) result.cover = poster[1];
                }
              }).catch(function (e) {
                if (e && e.cancelled) throw e;
              })
            : Promise.resolve();

          return pluginStep.then(function () {
            if (videos.length) {
              return probeVideos(ctx, videos).then(function (res) {
                result.videos = res.kept;
                result.note = joinNotes(statsPart, removedNote(res.removed, '视频'));
                if (!result.videos.length) {
                  throw blocked('Facebook 视频直链探活全部失败（403 或已过期），重新解析再试');
                }
                return classify(result);
              });
            }
            if (!isVideo && result.cover) {
              // 图片帖：og:image + 页面里的 scontent 大图
              var plain = unescapeDeep(html);
              var imgs = [];
              plain.replace(/(https:\/\/scontent[^\s"'<>\\]+?\.(?:jpg|png|webp)[^\s"'<>\\]*)/g,
                function (_, u) {
                  if (!/profile|emoji|static/.test(u)) imgs.push(u);
                  return _;
                });
              var images = dedupe([result.cover].concat(imgs)).slice(0, 20);
              return probeImages(ctx, images).then(function (res) {
                result.images = res.kept;
                result.note = joinNotes(statsPart,
                  result.images.length > 1 ? '公开页共抓到 ' + result.images.length + ' 张图' : '',
                  removedNote(res.removed, '图片'));
                if (!result.images.length) {
                  throw blocked('Facebook 图片直链探活全部失败（403 或已过期）');
                }
                return classify(result);
              });
            }
            throw blocked('Facebook 公开页面没给出视频直链，可能是私密/好友可见、地区限制或被登录墙拦了');
          });
        });
      });
    }
  };

  /* ---------------- Threads ---------------- */

  var threadsParser = {
    platform: 'Threads',
    match: function (url) { return hostIs(url, ['threads.net', 'threads.com']); },
    parse: function (ctx) {
      var url = ctx.url;
      var result = baseResult('Threads', url);
      var codeMatch = url.match(/\/post\/([\w-]+)/);
      if (!codeMatch) {
        return Promise.reject(new Error('这条 Threads 链接不是具体帖子，打开帖子复制带 /post/ 的链接再粘'));
      }
      var code = codeMatch[1];
      log(ctx, '正在打开 Threads 公开页面…');
      // 爬虫 UA 才有带 video_versions/image_versions2 的服务端数据（实测）
      var canonical = url.replace('threads.net', 'threads.com');
      return get(ctx, canonical, UA_CRAWLER).then(function (r) {
        var html = r && r.status < 400 ? r.body : '';
        if (!html) throw blocked('Threads 公开页面没打开（HTTP ' + (r ? r.status : 0) + '），可能是私密账号或被登录墙拦了');
        result.title = metaContent(html, 'og:description');
        result.desc = result.title;
        var ogTitle = metaContent(html, 'og:title');
        var authorMatch = ogTitle.match(/^(.+?)\s*\(@([\w.]+)\)/);
        if (authorMatch) result.author = authorMatch[1].trim();
        var ogImage = metaContent(html, 'og:image');
        if (ogImage && !/profile_pic|-19\//.test(ogImage)) result.cover = ogImage;

        // 从页面 JSON 里按 code 精确找这条帖子对象（页面里还有推荐帖，不能乱抓）
        var post = null;
        var scriptRe = /<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/g;
        var sm;
        while (!post && (sm = scriptRe.exec(html)) !== null) {
          var data = parseJsonLoose(sm[1]);
          if (!data) continue;
          var found = deepFind(data, function (o) {
            return o.code === code &&
              (o.image_versions2 !== undefined || o.video_versions !== undefined ||
               o.carousel_media !== undefined || o.caption !== undefined);
          }, 1);
          if (found.length) post = found[0];
        }

        var videos = [], images = [];
        function collectMedia(node) {
          if (!isObj(node)) return;
          var vv = Array.isArray(node.video_versions) ? node.video_versions : [];
          var bestVideo = vv.filter(function (v) { return v && v.url; })
            .sort(function (a, b) { return (num(b.width) || 0) - (num(a.width) || 0); })[0];
          if (bestVideo) {
            videos.push({
              url: bestVideo.url,
              quality: num(bestVideo.height) ? num(bestVideo.height) + 'p' : '',
              label: num(bestVideo.width) && num(bestVideo.height)
                ? num(bestVideo.width) + '×' + num(bestVideo.height) + ' MP4' : 'MP4',
              mime: 'video/mp4'
            });
          }
          var candidates = isObj(node.image_versions2) && Array.isArray(node.image_versions2.candidates)
            ? node.image_versions2.candidates : [];
          var bestImg = candidates.filter(function (c) { return c && c.url; })
            .sort(function (a, b) {
              return ((num(b.width) || 0) * (num(b.height) || 0)) -
                     ((num(a.width) || 0) * (num(a.height) || 0));
            })[0];
          if (bestImg && !bestVideo) images.push(bestImg.url);
          else if (bestImg && !result.cover) result.cover = bestImg.url;
        }

        if (post) {
          var user = isObj(post.user) ? post.user : {};
          if (!result.author) result.author = str(user.full_name) || str(user.username);
          var caption = isObj(post.caption) ? str(post.caption.text) : '';
          if (caption) {
            result.desc = caption;
            result.title = caption.slice(0, 120);
          }
          result.stats.likes = num(post.like_count);
          var appInfo = isObj(post.text_post_app_info) ? post.text_post_app_info : {};
          result.stats.comments = num(appInfo.direct_reply_count);
          result.stats.shares = num(post.reshare_count) || num(post.repost_count);
          result.publishedAt = fmtTime(post.taken_at);
          var carousel = Array.isArray(post.carousel_media) ? post.carousel_media : [];
          if (carousel.length) carousel.forEach(collectMedia);
          else collectMedia(post);
        }
        if (!videos.length && !images.length) {
          // 正则兜底（只在 og:type 是 video 时抓 mp4，避免抓到推荐帖的）
          var ogType = metaContent(html, 'og:type');
          if (/video/i.test(ogType)) {
            var plain = unescapeDeep(html);
            var mp4s = [];
            plain.replace(/"url":"(https:\/\/scontent[^"]+?\.mp4[^"]*)"/g, function (_, u) {
              mp4s.push(u); return _;
            });
            dedupe(mp4s).slice(0, 3).forEach(function (u) {
              videos.push({ url: u, quality: '', label: 'MP4', mime: 'video/mp4' });
            });
          }
        }
        if (!videos.length && !images.length) {
          if (post || result.desc) {
            throw new Error('这条 Threads 帖子是纯文字，没有视频或图片可下载，文案可以复制');
          }
          throw blocked('Threads 公开页面没给出可下载直链，可能是私密账号、帖子已删除或被登录墙拦了');
        }
        return Promise.all([probeVideos(ctx, videos), probeImages(ctx, dedupe(images))])
          .then(function (res) {
            result.videos = res[0].kept;
            result.images = res[1].kept;
            if (!result.cover) result.cover = result.images[0] || '';
            result.note = joinNotes(
              result.images.length > 1 ? '多图帖共 ' + result.images.length + ' 张图' : '',
              removedNote(res[0].removed, '视频'),
              removedNote(res[1].removed, '图片'));
            if (!result.videos.length && !result.images.length) {
              throw blocked('Threads 媒体直链探活全部失败（403 或已过期），重新解析再试');
            }
            return classify(result);
          });
      });
    }
  };

  /* ---------------- Reddit ---------------- */

  function redditDashVideos(ctx, result, videoId, notePrefix) {
    // v.redd.it 音画分离：DASH 清单里视频轨 + 音频轨分开给，并附 HLS 合一清单
    var base = 'https://v.redd.it/' + videoId;
    return get(ctx, base + '/DASHPlaylist.mpd', UA_DESKTOP).then(function (r) {
      if (!r || r.status >= 400 || !r.body) {
        return get(ctx, base + '/DASHPlaylist.mpd', UA_DESKTOP);
      }
      return r;
    }).then(function (r) {
      var mpd = r && r.status < 400 ? r.body : '';
      var videos = [], audio = null;
      if (mpd) {
        var videoReps = [];
        var setRe = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/g;
        var setMatch;
        var sets = [];
        while ((setMatch = setRe.exec(mpd)) !== null) {
          sets.push({ attrs: setMatch[1], body: setMatch[2] });
        }
        if (!sets.length) sets.push({ attrs: '', body: mpd });
        sets.forEach(function (set) {
          var blockRe = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/g;
          var bm;
          while ((bm = blockRe.exec(set.body)) !== null) {
            var attrs = bm[1];
            var baseMatch = bm[2].match(/<BaseURL>([^<]+)<\/BaseURL>/);
            if (!baseMatch) continue;
            var file = baseMatch[1].trim();
            var full = /^https?:\/\//.test(file) ? file : base + '/' + file;
            var heightMatch = attrs.match(/height="(\d+)"/);
            var isVideo = /mimeType="video\/mp4"|contentType="video"/.test(attrs) ||
              /mimeType="video\/mp4"|contentType="video"/.test(set.attrs);
            var isAudio = /mimeType="audio\/mp4"|contentType="audio"/.test(attrs) ||
              /mimeType="audio\/mp4"|contentType="audio"/.test(set.attrs);
            if (isVideo && !isAudio) {
              videoReps.push({ height: heightMatch ? Number(heightMatch[1]) : 0, url: full });
            } else if (isAudio && !audio) {
              audio = { url: full, title: '视频原声（Reddit 音画分离）', author: result.author };
            }
          }
        });
        videoReps.sort(function (a, b) { return b.height - a.height; });
        var seenH = new Set();
        videoReps.forEach(function (v) {
          if (seenH.has(v.height) || videos.length >= 4) return;
          seenH.add(v.height);
          videos.push({
            url: v.url,
            quality: v.height ? v.height + 'p' : '',
            label: (v.height ? v.height + 'p' : 'MP4') + ' · 纯视频轨（没声音）',
            mime: 'video/mp4'
          });
        });
      }
      videos.push({
        url: base + '/HLSPlaylist.m3u8',
        quality: '',
        label: 'HLS 流媒体（音画合一清单）',
        mime: 'application/x-mpegurl'
      });
      return Promise.all([probeVideos(ctx, videos), probeAudio(ctx, audio)]).then(function (res) {
        result.videos = res[0].kept;
        result.audio = res[1];
        result.note = joinNotes(notePrefix,
          'Reddit 视频音画分离：MP4 是纯视频轨没声音，声音在音频里单独下；HLS 清单是音画合一的流媒体',
          removedNote(res[0].removed, '视频'));
        if (!result.videos.length) {
          throw blocked('Reddit 视频直链探活全部失败（403 或已过期），重新解析再试');
        }
        return classify(result);
      });
    });
  }

  var redditParser = {
    platform: 'Reddit',
    match: function (url) { return hostIs(url, ['reddit.com', 'redd.it']); },
    parse: function (ctx) {
      var url = ctx.url;
      var result = baseResult('Reddit', url);
      log(ctx, '正在打开 Reddit 公开帖子…');
      // 直链形态：v.redd.it/<id>、i.redd.it 图片
      var vMatch = url.match(/v\.redd\.it\/([\w]+)/);
      if (vMatch) {
        result.title = 'Reddit 视频';
        return redditDashVideos(ctx, result, vMatch[1], '');
      }
      if (/i\.redd\.it\//.test(url) && /\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(url)) {
        result.title = 'Reddit 图片';
        result.cover = url;
        return probeImages(ctx, [url]).then(function (res) {
          result.images = res.kept;
          if (!result.images.length) throw blocked('Reddit 图片直链探活失败（403 或已过期）');
          return classify(result);
        });
      }
      // 分享短链 /s/ 先解析到正式帖子链接
      var resolveStep = /\/s\/[\w-]+/.test(url) || /redd\.it\/[\w]+$/.test(url.split('?')[0])
        ? get(ctx, url, UA_DESKTOP).then(function (r) {
            return r && r.finalUrl ? r.finalUrl : url;
          }).catch(function (e) {
            if (e && e.cancelled) throw e;
            return url;
          })
        : Promise.resolve(url);
      return resolveStep.then(function (canonical) {
        result.sourceUrl = canonical;
        var pathMatch = canonical.match(/reddit\.com(\/r\/[^?#]+)/);
        var postPath = pathMatch ? pathMatch[1].replace(/\/$/, '') : '';
        if (!/\/comments\//.test(postPath)) {
          throw new Error('这条 Reddit 链接不是具体帖子，打开帖子复制带 /comments/ 的链接再粘');
        }
        // 路线1：.json 公开接口（手机直连可能通，机房 IP 常被拦）
        var jsonUrl = 'https://www.reddit.com' + postPath + '.json?raw_json=1';
        return getJson(ctx, jsonUrl, UA_DESKTOP).then(function (res) {
          var listing = Array.isArray(res.data) ? res.data[0] : null;
          var children = isObj(listing) && isObj(listing.data) && Array.isArray(listing.data.children)
            ? listing.data.children : [];
          var post = children.length && isObj(children[0].data) ? children[0].data : null;
          if (post) {
            result.title = str(post.title);
            result.desc = str(post.selftext) || result.title;
            result.author = str(post.author);
            result.stats.likes = num(post.score);
            result.stats.comments = num(post.num_comments);
            result.publishedAt = fmtTime(post.created_utc);
            var sub = str(post.subreddit_name_prefixed);
            var media = isObj(post.media) ? post.media : {};
            var redditVideo = isObj(media.reddit_video) ? media.reddit_video : {};
            var fallback = str(redditVideo.fallback_url);
            var previewImages = isObj(post.preview) && Array.isArray(post.preview.images)
              ? post.preview.images : [];
            if (previewImages.length && isObj(previewImages[0].source)) {
              result.cover = unescapeDeep(str(previewImages[0].source.url));
            }
            var gallery = isObj(post.media_metadata)
              ? Object.keys(post.media_metadata).map(function (k) { return post.media_metadata[k]; })
              : [];
            var images = gallery.map(function (g) {
              var s = isObj(g) && isObj(g.s) ? g.s : {};
              return unescapeDeep(str(s.u) || str(s.gif));
            }).filter(Boolean);
            var dest = str(post.url_overridden_by_dest) || str(post.url);
            if (fallback) {
              var vidMatch = fallback.match(/v\.redd\.it\/([\w]+)/);
              if (vidMatch) return redditDashVideos(ctx, result, vidMatch[1], sub);
              result.videos = [{ url: fallback, quality: '', label: 'MP4 · 纯视频轨（没声音）', mime: 'video/mp4' }];
              return probeVideos(ctx, result.videos).then(function (pres) {
                result.videos = pres.kept;
                result.note = joinNotes(sub, 'Reddit 视频音画分离，这个 MP4 没声音');
                if (!result.videos.length) throw blocked('Reddit 视频直链探活失败（403 或已过期）');
                return classify(result);
              });
            }
            if (!images.length && /\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(dest)) images = [dest];
            if (!images.length && /\.(mp4|mov|webm)(\?|$)/i.test(dest)) {
              result.videos = [{ url: dest, quality: '', label: 'MP4', mime: mimeOf(dest) }];
              return probeVideos(ctx, result.videos).then(function (pres) {
                result.videos = pres.kept;
                result.note = sub;
                if (!result.videos.length) throw blocked('Reddit 外链视频探活失败（403 或已过期）');
                return classify(result);
              });
            }
            if (images.length) {
              return probeImages(ctx, images).then(function (pres) {
                result.images = pres.kept;
                if (!result.cover) result.cover = result.images[0] || '';
                result.note = joinNotes(sub, removedNote(pres.removed, '图片'));
                if (!result.images.length) throw blocked('Reddit 图片直链探活全部失败（403 或已过期）');
                return classify(result);
              });
            }
            throw new Error('这条 Reddit 帖子解析到了标题，但没有视频或图片可下载（可能是纯文字帖或外链帖）');
          }
          // 路线2：embed.reddit.com 嵌入页（实测机房 IP 也能读）
          log(ctx, 'Reddit 接口被拦，换嵌入页…');
          return get(ctx, 'https://embed.reddit.com' + postPath + '/', UA_DESKTOP).then(function (embedRes) {
            var html = embedRes && embedRes.status < 400 ? embedRes.body : '';
            if (!html) {
              throw blocked('Reddit 把公开接口拦了（它对机房 IP 经常返回登录/验证页，手机直连可能不同），过一会儿再试');
            }
            var plain = unescapeDeep(html);
            var h1Match = plain.match(/<h1[^>]*>([\s\S]*?)<\/h1>/);
            result.title = (h1Match ? unescapeHtml(h1Match[1].replace(/<[^>]+>/g, '')).trim() : '') ||
              metaContent(html, 'og:title');
            result.desc = metaContent(html, 'og:description') || result.title;
            result.cover = metaContent(html, 'og:image');
            var authorMatch = plain.match(/reddit\.com\/user\/([\w-]+)\//) ||
              plain.match(/"author":"([\w-]+)"/);
            if (authorMatch) result.author = authorMatch[1];
            var timeMatch = plain.match(/faceplate-timeago[^>]*ts="([^"]+)"/);
            if (timeMatch) result.publishedAt = fmtTime(timeMatch[1]);
            if (!result.cover) {
              var posterMatch = plain.match(/poster="(https:\/\/(?:external-)?preview\.redd\.it\/[^"]+)"/);
              if (posterMatch) result.cover = posterMatch[1];
            }
            var subMatch = postPath.match(/\/r\/([\w]+)/);
            var subNote = subMatch ? 'r/' + subMatch[1] : '';
            var vId = plain.match(/v\.redd\.it\/([\w]+)/);
            var isVideoPost = /"type":"video"/.test(plain) || !!vId;
            if (vId && isVideoPost) {
              return redditDashVideos(ctx, result, vId[1], subNote);
            }
            var imgs = [];
            plain.replace(/(https:\/\/(?:i|preview)\.redd\.it\/[^\s"'<>\\]+?\.(?:jpg|png|webp|gif)[^\s"'<>\\]*)/g,
              function (_, u) { imgs.push(u); return _; });
            var images = dedupe(imgs.filter(function (u) {
              return !/styles|icon|avatar/.test(u);
            })).slice(0, 20);
            if (!images.length && result.cover) images = [result.cover];
            if (images.length) {
              return probeImages(ctx, images).then(function (pres) {
                result.images = pres.kept;
                if (!result.cover) result.cover = result.images[0] || '';
                result.note = joinNotes(subNote, '经 Reddit 嵌入页解析', removedNote(pres.removed, '图片'));
                if (!result.images.length) throw blocked('Reddit 图片直链探活全部失败（403 或已过期）');
                return classify(result);
              });
            }
            throw blocked('Reddit 嵌入页没给出媒体直链（可能被登录/年龄验证拦了，或是纯文字帖）');
          });
        });
      });
    }
  };

  /* ---------------- Pinterest ---------------- */

  var pinterestParser = {
    platform: 'Pinterest',
    match: function (url) {
      return /(^|\.)pinterest\.[a-z.]+$/.test(hostOf(url)) || hostIs(url, ['pin.it']);
    },
    parse: function (ctx) {
      var url = ctx.url;
      var result = baseResult('Pinterest', url);
      log(ctx, '正在打开 Pinterest 公开页面…');
      return get(ctx, url, UA_DESKTOP).then(function (r) {
        var html = r && r.status < 400 ? r.body : '';
        var finalUrl = (r && r.finalUrl) || url;
        result.sourceUrl = finalUrl;
        if (!html) throw blocked('Pinterest 公开页面没打开（HTTP ' + (r ? r.status : 0) + '），可能是私密画板或被登录墙拦了');
        result.title = metaContent(html, 'og:title');
        result.desc = metaContent(html, 'description') || metaContent(html, 'og:description');
        result.cover = metaContent(html, 'og:image');
        var pinIdMatch = finalUrl.match(/\/pin\/(?:[^/]*--)?(\d+)/) || url.match(/\/pin\/(?:[^/]*--)?(\d+)/);
        var pinId = pinIdMatch ? pinIdMatch[1] : '';

        var videos = [], images = [];
        var isCarouselPin = false;
        // 图钉数据在 __PWS_INITIAL_PROPS__（旧版在 __PWS_DATA__），两个都找
        var data = null;
        var scriptIds = ['__PWS_INITIAL_PROPS__', '__PWS_DATA__'];
        for (var si = 0; si < scriptIds.length && !data; si++) {
          var sm2 = html.match(new RegExp(
            '<script[^>]+id=["\']' + scriptIds[si] + '["\'][^>]*>([\\s\\S]*?)<\\/script>'));
          if (sm2) {
            var parsed = parseJsonLoose(sm2[1]);
            if (parsed && JSON.stringify(parsed).indexOf(pinId) >= 0) data = parsed;
            else if (parsed && !data) data = parsed;
          }
        }
        if (data) {
          // 页面里有大量推荐 Pin，必须按 id 精确匹配这条
          var pins = deepFind(data, function (o) {
            return pinId && String(o.id) === pinId &&
              (isObj(o.images) || isObj(o.videos) || isObj(o.video_list) ||
               isObj(o.videoList) || isObj(o.story_pin_data) || isObj(o.pinner));
          }, 1);
          var pin = pins[0] || null;
          if (pin) {
            result.title = str(pin.title) || str(pin.grid_title) || result.title;
            result.desc = str(pin.description) || result.desc || result.title;
            var pinner = isObj(pin.pinner) ? pin.pinner : {};
            result.author = str(pinner.full_name) || str(pinner.first_name) || str(pinner.username);
            result.stats.collects = num(pin.save_count) !== null ? num(pin.save_count) : num(pin.repin_count);
            result.stats.comments = num(pin.comment_count);
            result.publishedAt = fmtTime(pin.created_at);
            // 视频：pin.videos.video_list / story_pin_data 里的 video_list
            var videoLists = deepFind(pin, function (o) {
              return isObj(o.video_list) || isObj(o.videoList);
            }, 5).map(function (o) { return o.video_list || o.videoList; });
            var seenVideo = new Set();
            videoLists.forEach(function (list) {
              Object.keys(list).forEach(function (key) {
                var v = list[key];
                if (!isObj(v) || !v.url || seenVideo.has(v.url)) return;
                seenVideo.add(v.url);
                var isHls = /\.m3u8(\?|$)/i.test(v.url);
                videos.push({
                  url: v.url,
                  quality: num(v.height) ? num(v.height) + 'p' : key,
                  label: (num(v.width) && num(v.height) ? num(v.width) + '×' + num(v.height) : key) +
                    (isHls ? ' · HLS 流媒体' : ' MP4'),
                  mime: mimeOf(v.url),
                  _h: num(v.height) || 0,
                  _hls: isHls
                });
              });
            });
            videos.sort(function (a, b) {
              return ((a._hls ? 1 : 0) - (b._hls ? 1 : 0)) || (b._h - a._h);
            });
            var seenTier = new Set();
            videos = videos.filter(function (v) {
              var key = v.label;
              if (seenTier.has(key)) return false;
              seenTier.add(key);
              return true;
            }).slice(0, 4).map(function (v) {
              delete v._h; delete v._hls; return v;
            });
            // 图片：orig 原图优先；轮播取 carousel_slots
            var carousel = isObj(pin.carousel_data) && Array.isArray(pin.carousel_data.carousel_slots)
              ? pin.carousel_data.carousel_slots : [];
            isCarouselPin = carousel.length > 0;
            carousel.forEach(function (slot) {
              var slotImages = isObj(slot) && isObj(slot.images) ? slot.images : {};
              var orig = isObj(slotImages.orig) ? slotImages.orig : {};
              var big = isObj(slotImages['736x']) ? slotImages['736x'] : {};
              var u = str(orig.url) || str(big.url);
              if (u) images.push(u);
            });
            if (!images.length && isObj(pin.images)) {
              var orig2 = isObj(pin.images.orig) ? pin.images.orig : {};
              var big2 = isObj(pin.images['736x']) ? pin.images['736x'] : {};
              var img = str(orig2.url) || str(big2.url);
              if (img) images.push(img);
            }
          }
        }
        if (!result.author) {
          var pinnerMatch = unescapeDeep(html).match(
            /"pinner":\{[\s\S]{0,1500}?"full_name":"([^"]+)"/);
          if (pinnerMatch) result.author = pinnerMatch[1];
        }
        if (!videos.length && !images.length) {
          // 兜底：扫 pinimg 直链，图片按封面文件名对齐避免抓到推荐图
          var plain = unescapeDeep(html);
          var scannedVideos = [];
          plain.replace(/(https:\/\/v\d*\.pinimg\.com\/[^\s"'<>\\]+?\.(?:mp4|m3u8)[^\s"'<>\\]*)/g,
            function (_, u) { scannedVideos.push(u); return _; });
          dedupe(scannedVideos).sort(function (a, b) {
            return (/\.m3u8/i.test(a) ? 1 : 0) - (/\.m3u8/i.test(b) ? 1 : 0);
          }).slice(0, 3).forEach(function (u) {
            videos.push({
              url: u, quality: '',
              label: /\.m3u8/i.test(u) ? 'HLS 流媒体' : 'MP4',
              mime: mimeOf(u)
            });
          });
          if (result.cover) images = [result.cover.replace(/\/\d+x\//, '/originals/'), result.cover];
        }
        if (!videos.length && !images.length) {
          throw blocked('Pinterest 公开页面没给出图钉原图/视频，可能是私密画板、图钉已删或被登录墙拦了');
        }
        var seenStem = new Set();
        images = dedupe(images).filter(function (u) {
          var stem = u.split('?')[0].split('/').pop().replace(/\.(jpg|jpeg|png|webp)$/i, '');
          if (seenStem.has(stem)) return false;
          seenStem.add(stem);
          return true;
        });
        return Promise.all([probeVideos(ctx, videos), probeImages(ctx, images)])
          .then(function (res) {
            result.videos = res[0].kept;
            // 视频图钉的页面封面图不算图片集，避免误分类成 mixed；真轮播才保留图片
            result.images = result.videos.length && !isCarouselPin ? [] : res[1].kept;
            if (!result.cover) result.cover = res[1].kept[0] || '';
            var onlyHls = result.videos.length &&
              result.videos.every(function (v) { return /\.m3u8(\?|$)/i.test(v.url); });
            result.note = joinNotes(
              onlyHls ? '这条只有 m3u8 流媒体、没有整段 MP4，下载下来的是播放清单文件' : '',
              result.images.length > 1 ? '轮播图钉共 ' + result.images.length + ' 张图' : '',
              removedNote(res[0].removed, '视频'),
              removedNote(res[1].removed, '图片'));
            if (!result.videos.length && !result.images.length) {
              throw blocked('Pinterest 媒体直链探活全部失败（403 或已过期），重新解析再试');
            }
            return classify(result);
          });
      });
    }
  };

  /* ---------------- Vimeo ---------------- */

  var vimeoParser = {
    platform: 'Vimeo',
    match: function (url) { return hostIs(url, ['vimeo.com']); },
    parse: function (ctx) {
      var url = ctx.url;
      var result = baseResult('Vimeo', url);
      var m = url.match(/vimeo\.com\/(?:video\/)?(\d+)(?:\/([\w]+))?/);
      if (!m) {
        return Promise.reject(new Error('这条 Vimeo 链接里没找到视频编号，打开具体视频复制链接再粘'));
      }
      var id = m[1];
      var hash = '';
      try { hash = new URL(url).searchParams.get('h') || m[2] || ''; } catch (e) { hash = m[2] || ''; }
      log(ctx, '正在读取 Vimeo 播放器配置…');
      var configUrl = 'https://player.vimeo.com/video/' + id + '/config' +
        (hash ? '?h=' + encodeURIComponent(hash) : '');
      return getJson(ctx, configUrl, UA_DESKTOP, { Referer: 'https://vimeo.com/' }).then(function (res) {
        var config = res.data;
        if (!isObj(config)) {
          if (res.status === 404) throw new Error('Vimeo 说这个视频不存在或已删除，确认链接没复制错');
          // config 被拒时扫 player 页（部分视频 config 403 但 player 页有 m3u8，实测）
          return get(ctx, 'https://player.vimeo.com/video/' + id +
            (hash ? '?h=' + encodeURIComponent(hash) : ''), UA_DESKTOP).then(function (playerRes) {
            var playerHtml = playerRes && playerRes.status < 400 ? playerRes.body : '';
            var plain = unescapeDeep(playerHtml);
            var found = [];
            plain.replace(/(https:\/\/[^\s"'<>\\]+?\.(?:mp4|m3u8)(?:\?[^\s"'<>\\]*)?)/g,
              function (_, u) { found.push(u); return _; });
            var seenPath = new Set();
            var videos2 = dedupe(found).filter(function (u) {
              var key = /\.m3u8/i.test(u) ? 'hls' : u.split('?')[0];
              if (seenPath.has(key)) return false;
              seenPath.add(key);
              return true;
            }).slice(0, 4).map(function (u) {
              return {
                url: u, quality: '',
                label: /\.m3u8/i.test(u) ? 'HLS 流媒体（m3u8 清单）' : 'MP4',
                mime: mimeOf(u)
              };
            });
            var finishBlocked = function () {
              return getJson(ctx, 'https://vimeo.com/api/oembed.json?url=' +
                encodeURIComponent('https://vimeo.com/' + id), UA_DESKTOP).then(function (oe) {
                if (oe.data) {
                  result.title = str(oe.data.title) || result.title;
                  result.author = str(oe.data.author_name) || result.author;
                  result.cover = str(oe.data.thumbnail_url) || result.cover;
                }
                var e = blocked('Vimeo 播放器配置没给出来（HTTP ' + res.status +
                  '），可能是私密/密码视频、禁止嵌入或地区限制');
                e.partial = result;
                throw e;
              });
            };
            if (!videos2.length) return finishBlocked();
            result.title = metaContent(playerHtml, 'og:title') || result.title;
            result.cover = metaContent(playerHtml, 'og:image') || result.cover;
            var metaStep = result.title ? Promise.resolve()
              : getJson(ctx, 'https://vimeo.com/api/oembed.json?url=' +
                  encodeURIComponent('https://vimeo.com/' + id), UA_DESKTOP).then(function (oe) {
                  if (oe.data) {
                    result.title = str(oe.data.title) || result.title;
                    result.desc = result.title;
                    result.author = str(oe.data.author_name) || result.author;
                    result.cover = str(oe.data.thumbnail_url) || result.cover;
                  }
                });
            return metaStep.then(function () {
              return probeVideos(ctx, videos2);
            }).then(function (pres2) {
              result.videos = pres2.kept;
              if (!result.videos.length) return finishBlocked();
              var onlyHls2 = result.videos.every(function (v) { return /\.m3u8(\?|$)/i.test(v.url); });
              result.note = joinNotes('经 Vimeo 播放器页解析',
                onlyHls2 ? '这条只有 m3u8 流媒体、没有整段 MP4，下载下来的是播放清单文件' : '',
                removedNote(pres2.removed, '视频'));
              return classify(result);
            });
          });
        }
        var video = isObj(config.video) ? config.video : {};
        result.title = str(video.title);
        result.desc = result.title;
        var owner = isObj(video.owner) ? video.owner : {};
        result.author = str(owner.name);
        result.cover = str(video.thumbnail_url) ||
          (isObj(video.thumbs) ? str(video.thumbs['1280'] || video.thumbs['960'] || video.thumbs.base) : '');
        result.publishedAt = fmtTime(video.upload_date || video.release_date);
        var files = isObj(config.request) && isObj(config.request.files) ? config.request.files : {};
        var progressive = (Array.isArray(files.progressive) ? files.progressive : [])
          .filter(function (f) { return isObj(f) && f.url; })
          .sort(function (a, b) { return (num(b.width) || 0) - (num(a.width) || 0); });
        var videos = progressive.slice(0, 4).map(function (f) {
          return {
            url: f.url,
            quality: str(f.quality) || (num(f.height) ? num(f.height) + 'p' : ''),
            label: (str(f.quality) || (num(f.height) ? num(f.height) + 'p' : 'MP4')) +
              (num(f.width) && num(f.height) ? '（' + num(f.width) + '×' + num(f.height) + '）' : '') + ' MP4',
            mime: mimeOf(f.url)
          };
        });
        var hls = isObj(files.hls) ? files.hls : {};
        var cdns = isObj(hls.cdns) ? hls.cdns : {};
        var cdnKeys = Object.keys(cdns);
        var hlsUrl = '';
        for (var i = 0; i < cdnKeys.length; i++) {
          var cdn = cdns[cdnKeys[i]];
          if (isObj(cdn) && (cdn.avc_url || cdn.url)) { hlsUrl = cdn.avc_url || cdn.url; break; }
        }
        if (hlsUrl) {
          videos.push({
            url: hlsUrl,
            quality: '',
            label: 'HLS 流媒体（m3u8 清单）',
            mime: 'application/x-mpegurl'
          });
        }
        if (!videos.length) {
          throw blocked('Vimeo 没给出可下载文件，可能是私密/密码视频、禁止下载或地区限制');
        }
        return probeVideos(ctx, videos).then(function (pres) {
          result.videos = pres.kept;
          var onlyHls = result.videos.length &&
            result.videos.every(function (v) { return /\.m3u8(\?|$)/i.test(v.url); });
          result.note = joinNotes(
            onlyHls ? '这条只有 m3u8 流媒体、没有整段 MP4，下载下来的是播放清单文件' : '',
            removedNote(pres.removed, '视频'));
          if (!result.videos.length) {
            throw blocked('Vimeo 直链探活全部失败（403 或已过期），重新解析再试');
          }
          return classify(result);
        });
      });
    }
  };

  /* ---------------- Telegram ---------------- */

  var telegramParser = {
    platform: 'Telegram',
    match: function (url) { return hostIs(url, ['t.me', 'telegram.me', 'telegram.dog']); },
    parse: function (ctx) {
      var url = ctx.url;
      var result = baseResult('Telegram', url);
      var path = '';
      try { path = new URL(url).pathname; } catch (e) { path = ''; }
      var m = path.match(/^\/(?:s\/)?([\w]+)\/(\d+)\/?$/);
      if (!m) {
        if (/^\/c\//.test(path)) {
          return Promise.reject(blocked('这是 Telegram 私有频道/群组消息，公开页面读不到；拾袋不带账号登录'));
        }
        return Promise.reject(new Error('这条 Telegram 链接不是具体消息，打开消息复制带频道名和消息编号的链接再粘'));
      }
      var channel = m[1], msgId = m[2];
      log(ctx, '正在打开 Telegram 公开消息…');
      return get(ctx, 'https://t.me/' + channel + '/' + msgId + '?embed=1', UA_DESKTOP)
        .then(function (r) {
          var html = r && r.status < 400 ? r.body : '';
          if (!html || html.indexOf('tgme_widget_message') < 0) {
            throw blocked('Telegram 公开嵌入页没给出这条消息，可能是私有频道、消息已删除或链接不对');
          }
          var plain = unescapeDeep(html);
          var ownerMatch = plain.match(/tgme_widget_message_owner_name[^>]*>(?:<span[^>]*>)?([^<]+)/);
          if (ownerMatch) result.author = unescapeHtml(ownerMatch[1].trim());
          if (!result.author) result.author = channel;
          var textMatch = plain.match(/tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/);
          if (textMatch) {
            result.desc = unescapeHtml(
              textMatch[1].replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '')).trim();
            result.title = result.desc.slice(0, 120);
          }
          var viewsMatch = plain.match(/tgme_widget_message_views">([^<]+)</);
          var viewsNote = viewsMatch ? '浏览量 ' + viewsMatch[1].trim() : '';
          var dateMatch = plain.match(/<time[^>]+datetime="([^"]+)"/);
          if (dateMatch) result.publishedAt = fmtTime(dateMatch[1]);

          var videos = [], images = [], audio = null;
          var videoRe = /<video[^>]*\bsrc="(https:[^"]+\.mp4[^"]*)"[^>]*>/g;
          var vm;
          while ((vm = videoRe.exec(plain)) !== null) {
            videos.push({ url: vm[1], quality: '', label: 'MP4', mime: 'video/mp4' });
            var poster = vm[0].match(/poster="(https:[^"]+)"/);
            if (poster && !result.cover) result.cover = poster[1];
          }
          // 照片在 photo_wrap 的 background-image 里；排除 emoji/头像
          var photoRe = /tgme_widget_message_photo_wrap[^>]*style="[^"]*background-image:url\('?(https:[^')]+)'?\)/g;
          var pm;
          while ((pm = photoRe.exec(plain)) !== null) images.push(pm[1]);
          if (!images.length) {
            var bgRe = /background-image:url\('?(https:\/\/cdn[^')]+?\.(?:jpg|png|webp)[^')]*)'?\)/g;
            while ((pm = bgRe.exec(plain)) !== null) {
              if (!/emoji|telegram\.org\/img/.test(pm[1])) images.push(pm[1]);
            }
          }
          var audioMatch = plain.match(/<audio[^>]*\bsrc="(https:[^"]+)"/) ||
            plain.match(/tgme_widget_message_voice[^>]*data-src="(https:[^"]+)"/);
          if (audioMatch) {
            audio = { url: audioMatch[1], title: result.title || 'Telegram 语音/音频', author: result.author };
          }
          if (!result.title) result.title = result.author + ' 的 Telegram 消息';
          if (!videos.length && !images.length && !audio) {
            throw new Error('这条 Telegram 消息是纯文字，没有视频、图片或音频可下载，文案可以复制');
          }
          return Promise.all([
            probeVideos(ctx, videos),
            probeImages(ctx, dedupe(images)),
            probeAudio(ctx, audio)
          ]).then(function (res) {
            result.videos = res[0].kept;
            result.images = res[1].kept;
            result.audio = res[2];
            if (!result.cover) result.cover = result.images[0] || '';
            result.note = joinNotes(viewsNote,
              removedNote(res[0].removed, '视频'),
              removedNote(res[1].removed, '图片'),
              result.audio && result.audio.unverified ? '音频直链探活未通过，试听/下载时会直连重试' : '');
            if (!result.videos.length && !result.images.length && !result.audio) {
              throw blocked('Telegram 媒体直链探活全部失败（403 或已过期），重新解析再试');
            }
            return classify(result);
          });
        });
    }
  };

  /* ---------------- Dailymotion ---------------- */

  var dailymotionParser = {
    platform: 'Dailymotion',
    match: function (url) { return hostIs(url, ['dailymotion.com', 'dai.ly']); },
    parse: function (ctx) {
      var url = ctx.url;
      var result = baseResult('Dailymotion', url);
      var m = url.match(/(?:dailymotion\.com\/video\/|dai\.ly\/)([\w]+)/);
      if (!m) {
        return Promise.reject(new Error('这条 Dailymotion 链接里没找到视频编号，打开具体视频复制链接再粘'));
      }
      var id = m[1].split('_')[0];
      log(ctx, '正在读取 Dailymotion 公开接口…');
      var apiUrl = 'https://api.dailymotion.com/video/' + id +
        '?fields=title,description,owner.screenname,thumbnail_720_url,views_total,likes_total,created_time';
      return getJson(ctx, apiUrl, UA_DESKTOP).then(function (apiRes) {
        var viewsNote = '';
        if (isObj(apiRes.data) && !apiRes.data.error) {
          var d = apiRes.data;
          result.title = str(d.title);
          result.desc = str(d.description) || result.title;
          result.author = isObj(d.owner) ? str(d.owner.screenname) : '';
          result.cover = str(d.thumbnail_720_url);
          result.stats.likes = num(d.likes_total);
          result.publishedAt = fmtTime(d.created_time);
          if (num(d.views_total) !== null) viewsNote = '播放量 ' + num(d.views_total);
        }
        return getJson(ctx, 'https://www.dailymotion.com/player/metadata/video/' + id, UA_DESKTOP)
          .then(function (metaRes) {
            var meta = metaRes.data;
            if (!isObj(meta)) {
              throw blocked('Dailymotion 播放器接口没返回数据（HTTP ' + metaRes.status + '），可能是地区限制或禁止外站播放');
            }
            if (isObj(meta.error)) {
              var msg = str(meta.error.title) || str(meta.error.message) || '播不了';
              throw blocked('Dailymotion 说这条现在播不了（' + msg + '），可能是直播已结束、地区限制或已下架');
            }
            if (!result.title) result.title = str(meta.title);
            if (!result.desc) result.desc = str(meta.description) || result.title;
            if (!result.cover && isObj(meta.poster)) result.cover = str(meta.poster.url);
            var qualities = isObj(meta.qualities) ? meta.qualities : {};
            var videos = [];
            // 优先整段 MP4（部分视频 qualities 里有），没有才给 m3u8
            Object.keys(qualities).forEach(function (key) {
              var list = Array.isArray(qualities[key]) ? qualities[key] : [];
              list.forEach(function (q) {
                if (!isObj(q) || !q.url) return;
                if (/mp4/i.test(str(q.type)) || /\.mp4(\?|$)/i.test(q.url)) {
                  videos.push({
                    url: q.url,
                    quality: /^\d+$/.test(key) ? key + 'p' : key,
                    label: (/^\d+$/.test(key) ? key + 'p' : key) + ' MP4',
                    mime: 'video/mp4'
                  });
                }
              });
            });
            var auto = Array.isArray(qualities.auto) ? qualities.auto : [];
            var stream = auto.filter(function (q) { return isObj(q) && q.url; })[0];
            if (stream) {
              videos.push({
                url: stream.url,
                quality: '',
                label: 'HLS 流媒体（m3u8 清单）',
                mime: 'application/x-mpegurl'
              });
            }
            if (!videos.length) {
              throw blocked('Dailymotion 没给出可下载直链，可能是地区限制或禁止外站播放');
            }
            return probeVideos(ctx, videos,
              headers(UA_DESKTOP, { Referer: 'https://www.dailymotion.com/' })).then(function (pres) {
              result.videos = pres.kept;
              var onlyHls = result.videos.length &&
                result.videos.every(function (v) { return /\.m3u8(\?|$)/i.test(v.url); });
              result.note = joinNotes(viewsNote,
                onlyHls ? '这条只有 m3u8 流媒体、没有整段 MP4，下载下来的是播放清单文件' : '',
                removedNote(pres.removed, '视频'));
              if (!result.videos.length) {
                var e = blocked('Dailymotion 流媒体清单探活被 403 拦下（它对机房 IP 经常这样，手机直连可能不同），过一会儿再试');
                e.partial = result;
                throw e;
              }
              return classify(result);
            });
          });
      });
    }
  };

  /* ---------------- Twitch 片段 ---------------- */

  var twitchParser = {
    platform: 'Twitch',
    match: function (url) { return hostIs(url, ['twitch.tv']); },
    parse: function (ctx) {
      var url = ctx.url;
      var result = baseResult('Twitch', url);
      var slug = '';
      var clipMatch = url.match(/clips\.twitch\.tv\/(?!embed)([\w-]+)/) ||
        url.match(/\/clip\/([\w-]+)/);
      if (clipMatch) slug = clipMatch[1];
      if (!slug) {
        try { slug = new URL(url).searchParams.get('clip') || ''; } catch (e) { slug = ''; }
      }
      if (!slug) {
        return Promise.reject(new Error(
          'Twitch 目前只支持片段（Clip）下载：打开片段复制 clips.twitch.tv 或带 /clip/ 的链接。' +
          '直播和整场回放（VOD）是流媒体，拾袋下不了整段，请打开原链接看'));
      }
      log(ctx, '正在读取 Twitch 片段…');
      // 官方网页端 GraphQL，GET 形式（契约 http 只有 get/head），Client-Id 是网页公开 id，不带账号
      var query = 'query{clip(slug:' + JSON.stringify(slug) + ')' +
        '{title viewCount createdAt thumbnailURL broadcaster{displayName login} ' +
        'curator{displayName} videoQualities{quality frameRate sourceURL} ' +
        'playbackAccessToken(params:{platform:"web",playerType:"site"}){signature value}}}';
      var gqlUrl = 'https://gql.twitch.tv/gql?query=' + encodeURIComponent(query);
      return getJson(ctx, gqlUrl, UA_DESKTOP, { 'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko' })
        .then(function (res) {
          var clip = isObj(res.data) && isObj(res.data.data) ? res.data.data.clip : null;
          if (!clip) {
            throw new Error('Twitch 说这个片段不存在或已过期删除，确认链接没复制错，或打开原链接看看还在不在');
          }
          result.title = str(clip.title);
          result.desc = result.title;
          var broadcaster = isObj(clip.broadcaster) ? clip.broadcaster : {};
          result.author = str(broadcaster.displayName) || str(broadcaster.login);
          result.cover = str(clip.thumbnailURL);
          result.publishedAt = fmtTime(clip.createdAt);
          var views = num(clip.viewCount);
          var qualities = (Array.isArray(clip.videoQualities) ? clip.videoQualities : [])
            .filter(function (q) { return isObj(q) && q.sourceURL; })
            .sort(function (a, b) { return (num(b.quality) || 0) - (num(a.quality) || 0); });
          // sourceURL 本身 401，必须带上公开播放 token（token+sig，实测 206）
          var access = isObj(clip.playbackAccessToken) ? clip.playbackAccessToken : {};
          var tokenSuffix = access.value && access.signature
            ? '?token=' + encodeURIComponent(access.value) + '&sig=' + encodeURIComponent(access.signature)
            : '';
          var videos = qualities.slice(0, 4).map(function (q) {
            var label = str(q.quality) ? str(q.quality) + 'p' : 'MP4';
            if (num(q.frameRate) && num(q.frameRate) > 30) label += Math.round(num(q.frameRate));
            return { url: q.sourceURL + tokenSuffix, quality: str(q.quality) ? str(q.quality) + 'p' : '', label: label + ' MP4', mime: 'video/mp4' };
          });
          if (!videos.length) {
            throw blocked('这个 Twitch 片段没给出可下载文件，过一会儿再试或打开原链接看');
          }
          return probeVideos(ctx, videos).then(function (pres) {
            result.videos = pres.kept;
            result.note = joinNotes(
              views !== null ? '观看量 ' + views : '',
              removedNote(pres.removed, '视频'));
            if (!result.videos.length) {
              throw blocked('Twitch 片段直链探活全部失败（403 或已过期），重新解析再试');
            }
            return classify(result);
          });
        });
    }
  };

  return [
    tiktokParser,
    xParser,
    youtubeParser,
    instagramParser,
    facebookParser,
    threadsParser,
    redditParser,
    pinterestParser,
    vimeoParser,
    telegramParser,
    dailymotionParser,
    twitchParser
  ];
});
