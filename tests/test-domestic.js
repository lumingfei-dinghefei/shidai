#!/usr/bin/env node
/*
 * 拾袋国内平台解析器实测：node tests/test-domestic.js [平台名过滤]
 * 用 fetch 实现 ctx.http（跟随重定向、移动 UA、head 被拒时 Range GET 兜底），
 * 跑真实公开链接（每平台 ≥2 条），输出 已验证/被拦/失败 表 + 证据
 * （标题、类型、直链 content-type 与大小）。
 * 注意：本机是海外机房 IP，国内平台被拦不等于手机国内网络直连不可用。
 */
'use strict';
const parsers = require('../app/src/main/assets/js/parsers-domestic.js');

const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const TIMEOUT_MS = 30000;

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error(label + ' 超时 ' + ms + 'ms')), ms);
      if (t.unref) t.unref(); // 不拖住进程退出
    })
  ]);
}

async function httpGet(url, headers) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method: 'GET', redirect: 'follow', signal: ctrl.signal,
      headers: Object.assign({ 'User-Agent': UA_MOBILE, 'Accept-Language': 'zh-CN,zh;q=0.9' }, headers || {})
    });
    let body = await r.text();
    if (body.length > 3 * 1024 * 1024) body = body.slice(0, 3 * 1024 * 1024);
    return { status: r.status, finalUrl: r.url || url, contentType: r.headers.get('content-type') || '', body };
  } catch (e) {
    return { status: 0, finalUrl: url, contentType: '', body: '', error: String(e && e.message || e) };
  } finally { clearTimeout(timer); }
}

async function httpHead(url, headers) {
  const h = Object.assign({ 'User-Agent': UA_MOBILE }, headers || {});
  async function attempt(method, extra) {
    const ctrl = new AbortController();
    // HEAD 给 12 秒，挂住就走 Range GET 兜底（个别图片 CDN 的 HEAD 会长时间无响应）
    const timer = setTimeout(() => ctrl.abort(), method === 'HEAD' ? 12000 : TIMEOUT_MS);
    try {
      const r = await fetch(url, {
        method, redirect: 'follow', signal: ctrl.signal,
        headers: Object.assign({}, h, extra || {})
      });
      const ct = r.headers.get('content-type') || '';
      let len = Number(r.headers.get('content-length') || 0);
      const range = r.headers.get('content-range') || '';
      const m = range.match(/\/(\d+)$/);
      if (m) len = Number(m[1]);
      if (r.body) { try { await r.body.cancel(); } catch (e) {} }
      return { status: r.status, finalUrl: r.url || url, contentType: ct, contentLength: len };
    } finally { clearTimeout(timer); }
  }
  try {
    const head = await attempt('HEAD');
    // HEAD 被拒（403/405/501）或没给 content-type 时，Range GET 兜底（与安卓桥契约一致）
    if ([403, 405, 501].includes(head.status) || !head.contentType) {
      const ranged = await attempt('GET', { Range: 'bytes=0-0' });
      if (ranged.status === 200 || ranged.status === 206) return ranged;
      return head.status ? head : ranged;
    }
    return head;
  } catch (e) {
    try { return await attempt('GET', { Range: 'bytes=0-0' }); }
    catch (e2) { return { status: 0, finalUrl: url, contentType: '', contentLength: 0, error: String(e2 && e2.message || e2) }; }
  }
}

const http = { get: httpGet, head: httpHead };

// 真实公开链接（2027-01-01 经公开网页检索取得；短链均为真实存在的分享链）
const CASES = [
  { platform: '抖音', label: '视频短链', url: 'https://v.douyin.com/VeXgdE_QwTE/' },
  { platform: '抖音', label: '图文短链', url: 'https://v.douyin.com/G8Oggg_IXMA/' },
  { platform: '抖音', label: '视频短链2', url: 'https://v.douyin.com/vtezwc4lj6k/' },
  { platform: '抖音', label: '图文长链去参', url: 'https://www.iesdouyin.com/share/note/7725541734570245363/' },
  { platform: '抖音', label: '图文长链随机长参', url: 'https://www.iesdouyin.com/share/note/7725541734570245363/?region=CN&foo=' + 'x'.repeat(400) + '&bar=%7B%22a%22%3A1%7D&ts=1798795089' },
  { platform: '抖音', label: '图文短链(同作品)', url: 'https://v.douyin.com/DN2qsMneke4/' },
  { platform: '抖音', label: '图文短链2(用户截图)', url: 'https://v.douyin.com/jfKKcRZzlKY/' },
  { platform: '快手', label: '短链', url: 'https://v.kuaishou.com/Jt6Sp9tp' },
  { platform: '快手', label: '短链2', url: 'https://v.kuaishou.com/Ycj9v' },
  { platform: '小红书', label: 'xhslink.cn短链', url: 'https://xhslink.cn/o/AxnRePgIokn' },
  { platform: '小红书', label: 'xhslink.com短链', url: 'https://xhslink.com/o/1WiQ1QI6Uc0' },
  { platform: 'B站', label: 'BV视频', url: 'https://www.bilibili.com/video/BV1Li4y1478S/' },
  { platform: 'B站', label: 'av老视频', url: 'https://www.bilibili.com/video/av170001' },
  { platform: '微博', label: '移动页视频帖', url: 'https://m.weibo.cn/status/4189191225395228' },
  { platform: '微博', label: '桌面视频帖', url: 'https://weibo.com/7827771738/N4xlMvjhI' },
  { platform: '知乎', label: 'zvideo', url: 'https://www.zhihu.com/zvideo/1243508343614136320' },
  { platform: '知乎', label: 'zvideo2', url: 'https://www.zhihu.com/zvideo/1777351215510601729' },
  { platform: '知乎', label: '专栏文章', url: 'https://zhuanlan.zhihu.com/p/675784291' },
  { platform: '网易云音乐', label: '单曲', url: 'https://music.163.com/song?id=2047069187' },
  { platform: '网易云音乐', label: '单曲2(起风了)', url: 'https://music.163.com/song?id=1330348068' },
  { platform: 'QQ音乐', label: '单曲songmid', url: 'https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV' },
  { platform: 'QQ音乐', label: '单曲数字id', url: 'https://y.qq.com/n/ryqq/songDetail/374068216' }
];

function fmtSize(n) {
  if (!n) return '未知大小';
  if (n > 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + 'MB';
  if (n > 1024) return (n / 1024).toFixed(0) + 'KB';
  return n + 'B';
}

async function runCase(c) {
  const parser = parsers.find(p => p.platform === c.platform);
  if (!parser) return { ...c, verdict: '失败', evidence: '找不到解析器' };
  if (!parser.match(c.url)) return { ...c, verdict: '失败', evidence: 'match() 未命中' };
  const stages = [];
  const ctx = {
    url: c.url, http, signal: { cancelled: false },
    log: t => stages.push(t)
  };
  const t0 = Date.now();
  try {
    const r = await withTimeout(parser.parse(ctx), 90000, c.platform + '解析');
    const mediaCount = r.videos.length + r.images.length + (r.audio ? 1 : 0);
    // 证据：复探第一条直链
    let probeEvidence = '无直链';
    const first = r.videos[0] ? { url: r.videos[0].url, headers: r.videos[0].headers, kind: '视频' }
      : r.audio ? { url: r.audio.url, headers: r.audio.headers, kind: '音频' }
      : r.images[0] ? { url: r.images[0], headers: {}, kind: '图片' } : null;
    if (first) {
      const p = await httpHead(first.url, first.headers || {});
      probeEvidence = first.kind + '直链 HTTP ' + p.status + ' ' + (p.contentType || '?') + ' ' + fmtSize(p.contentLength);
    }
    return {
      ...c,
      verdict: mediaCount > 0 ? '已验证' : '失败',
      evidence: '《' + (r.title || '').slice(0, 40) + '》 type=' + r.type +
        ' 视频' + r.videos.length + ' 图' + r.images.length + ' 音频' + (r.audio ? 1 : 0) +
        ' 作者:' + (r.author || '?') + ' | ' + probeEvidence +
        (r.note ? ' | note: ' + r.note : '') + ' | ' + (Date.now() - t0) + 'ms'
    };
  } catch (e) {
    const msg = String(e && e.message || e);
    return {
      ...c,
      verdict: msg.indexOf('被平台拦截') === 0 ? '被拦' : '失败',
      evidence: msg + ' | 阶段:' + stages.join('>') + ' | ' + (Date.now() - t0) + 'ms'
    };
  }
}

(async () => {
  const filter = process.argv[2] || '';
  const cases = CASES.filter(c => !filter || c.platform.includes(filter));
  console.log('拾袋国内解析器实测（海外机房 IP；被拦≠手机国内直连不可用）共 ' + cases.length + ' 条\n');
  const results = [];
  for (const c of cases) {
    const r = await runCase(c);
    results.push(r);
    console.log('[' + r.verdict + '] ' + r.platform + ' ' + r.label + ' ' + r.url);
    console.log('       ' + r.evidence);
  }
  console.log('\n=== 汇总（每平台）===');
  const byPlatform = {};
  results.forEach(r => {
    byPlatform[r.platform] = byPlatform[r.platform] || { 已验证: 0, 被拦: 0, 失败: 0, total: 0 };
    byPlatform[r.platform][r.verdict]++;
    byPlatform[r.platform].total++;
  });
  Object.keys(byPlatform).forEach(p => {
    const s = byPlatform[p];
    const state = s.已验证 > 0 ? '已验证' : (s.被拦 > 0 ? '被拦（机房IP，手机直连可能可用）' : '未验证');
    console.log(p + ': ' + state + '（已验证 ' + s.已验证 + '/' + s.total + '，被拦 ' + s.被拦 + '，失败 ' + s.失败 + '）');
  });
})();
