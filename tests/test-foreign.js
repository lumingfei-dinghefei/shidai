/*
 * 拾袋 · 国外平台解析器实测
 * 用法：node tests/test-foreign.js [平台名过滤，如 TikTok]
 * 用 fetch 实现契约 ctx.http（get/head 跟随重定向，HEAD 被拒改 Range GET），
 * 每平台 ≥2 条真实公开链接，输出 已验证/被拦/未测(失败) 表与证据。
 * 注意：VM 是海外机房 IP，Reddit/X 官方接口等被拦不代表手机直连也拦。
 */
'use strict';

const core = require('../app/src/main/assets/js/parsers-core.js');
const foreign = require('../app/src/main/assets/js/parsers-foreign.js');

const REQ_TIMEOUT_MS = 15000;
const CASE_TIMEOUT_MS = 75000;

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(label + ' 超时（' + ms / 1000 + 's）')), ms))
  ]);
}

const http = {
  async get(url, headers) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
    try {
      const r = await fetch(url, { headers, redirect: 'follow', signal: ctrl.signal });
      const body = (await r.text()).slice(0, 4 * 1024 * 1024);
      return {
        status: r.status,
        finalUrl: r.url,
        contentType: r.headers.get('content-type') || '',
        body
      };
    } catch (e) {
      return { status: 0, finalUrl: url, contentType: '', body: '', error: String(e) };
    } finally {
      clearTimeout(timer);
    }
  },
  async head(url, headers) {
    async function attempt(method, extraHeaders, timeoutMs) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs || REQ_TIMEOUT_MS);
      try {
        const r = await fetch(url, {
          method,
          headers: { ...headers, ...extraHeaders },
          redirect: 'follow',
          signal: ctrl.signal
        });
        let length = Number(r.headers.get('content-length')) || null;
        const range = r.headers.get('content-range');
        if (range) {
          const total = Number(range.split('/')[1]);
          if (total) length = total;
        }
        try { await r.body.cancel(); } catch (e) { /* ignore */ }
        return {
          status: r.status,
          finalUrl: r.url,
          contentType: r.headers.get('content-type') || '',
          contentLength: length
        };
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      let r;
      try {
        r = await attempt('HEAD', {}, 6000);
      } catch (e) {
        r = { status: 0, finalUrl: url, contentType: '', contentLength: null };
      }
      // HEAD 被拒（403/405/501）、超时或没给 content-type 时改 Range GET，与 Java 桥接层一致
      if (r.status === 0 || [403, 405, 501].includes(r.status) || !r.contentType) {
        const ranged = await attempt('GET', { Range: 'bytes=0-0' });
        if (ranged.status >= 200 && ranged.status < 400) r = ranged;
        else if (r.status === 0) r = ranged;
      }
      return r;
    } catch (e) {
      return { status: 0, finalUrl: url, contentType: '', contentLength: null, error: String(e) };
    }
  }
};

function makeCtx(url) {
  return {
    url,
    http,
    log: () => {},
    signal: { cancelled: false }
  };
}

// expect: 'media' 必须拿到媒体；'text' 纯文字帖（正确报纯文字算已验证）；
//         'any' 拿到媒体或被平台拦截都算有结论（YouTube 签名轨等）
const CASES = [
  // TikTok：视频 + 图集
  { platform: 'TikTok', url: 'https://www.tiktok.com/@zachking/video/6768504823336815877', expect: 'media' },
  { platform: 'TikTok', url: 'https://www.tiktok.com/@adventurers00/photo/7684712891978665249', expect: 'media' },
  // X：视频帖 x2 + 纯文字帖
  { platform: 'X', url: 'https://x.com/NASA/status/2118378879052120359', expect: 'media' },
  { platform: 'X', url: 'https://x.com/NASA/status/1476237577652998149', expect: 'media' },
  { platform: 'X', url: 'https://x.com/jack/status/20', expect: 'text' },
  // YouTube：公开页格式（签名轨时如实报被拦）
  { platform: 'YouTube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', expect: 'any' },
  { platform: 'YouTube', url: 'https://youtu.be/aqz-KE-bpKQ', expect: 'any' },
  // Instagram：轮播 + Reel
  { platform: 'Instagram', url: 'https://www.instagram.com/p/DgqSvVqn29N/', expect: 'media' },
  { platform: 'Instagram', url: 'https://www.instagram.com/reel/DNETgEtKHdk/', expect: 'media' },
  // Facebook：Page 视频 + Reel
  { platform: 'Facebook', url: 'https://www.facebook.com/NASA/videos/1405567966467612/', expect: 'media' },
  { platform: 'Facebook', url: 'https://www.facebook.com/reel/1532837398400607/', expect: 'media' },
  // Threads：视频帖 + 图片帖 + 纯文字帖
  { platform: 'Threads', url: 'https://www.threads.net/@zuck/post/Dgps-VkkfXs', expect: 'media' },
  { platform: 'Threads', url: 'https://www.threads.net/@zuck/post/DfihFPxkaZ1', expect: 'media' },
  { platform: 'Threads', url: 'https://www.threads.net/@zuck/post/DZpPDXbCeTt', expect: 'text' },
  // Reddit：v.redd.it 视频帖 + 图片帖（机房 IP 可能被拦）
  { platform: 'Reddit', url: 'https://www.reddit.com/r/aww/comments/8crx53/i_just_had_to_post_this_immediately_its_so_heckin/', expect: 'any' },
  { platform: 'Reddit', url: 'https://www.reddit.com/r/aww/comments/122x94h/oc_i_have_never_seen_warrior_do_this_before_i/', expect: 'any' },
  // Pinterest：视频图钉 + 图片图钉
  { platform: 'Pinterest', url: 'https://www.pinterest.com/pin/465067099031234972/', expect: 'media' },
  { platform: 'Pinterest', url: 'https://www.pinterest.com/pin/40250990400361878/', expect: 'media' },
  // Vimeo：官方示例 + Staff Pick
  { platform: 'Vimeo', url: 'https://vimeo.com/76979871', expect: 'media' },
  { platform: 'Vimeo', url: 'https://vimeo.com/185581409', expect: 'any' },
  { platform: 'Vimeo', url: 'https://vimeo.com/574675111', expect: 'any' },
  // Telegram：视频消息 + 图片消息（公开频道）
  { platform: 'Telegram', url: 'https://t.me/telegram/459', expect: 'media' },
  { platform: 'Telegram', url: 'https://t.me/telegram/457', expect: 'media' },
  // Dailymotion
  { platform: 'Dailymotion', url: 'https://www.dailymotion.com/video/x7tgad0', expect: 'media' },
  { platform: 'Dailymotion', url: 'https://www.dailymotion.com/video/x84sh87', expect: 'media' },
  // Twitch 片段（近期热门片段，过期后需换新 slug）
  { platform: 'Twitch', url: 'https://clips.twitch.tv/TemperedFamousSwanUncleNox-722lR0__x6qe9p0m', expect: 'media' },
  { platform: 'Twitch', url: 'https://clips.twitch.tv/SmallCoyPelicanFrankerZ-Rz6uYa5Hlh_3J6Eu', expect: 'media' }
];

function short(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

async function runCase(c) {
  const started = Date.now();
  const parser = foreign.find(p => p.platform === c.platform);
  if (!parser) return { ...c, verdict: '未测', evidence: '没有对应解析器' };
  if (!parser.match(c.url)) return { ...c, verdict: '未测', evidence: 'match() 没命中自己的链接' };
  try {
    const ctx = makeCtx(c.url);
    // 走 core 调度，顺带验证 parseUrl 分发
    const result = await withTimeout(core.parseUrl(c.url, ctx), CASE_TIMEOUT_MS, c.platform);
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const mediaCount = result.videos.length + result.images.length + (result.audio ? 1 : 0);
    // 复探第一条媒体，留证据
    let probeEvidence = '';
    const first = result.videos[0] && result.videos[0].url || result.images[0] ||
      (result.audio && result.audio.url);
    if (first) {
      const p = await core.probe(makeCtx(c.url), first);
      probeEvidence = '复探 ' + p.status + ' ' + (p.contentType || '?') +
        (p.contentLength ? ' ' + (p.contentLength / 1024 / 1024).toFixed(2) + 'MB' : '');
    }
    const evidence =
      'type=' + result.type +
      ' 视频' + result.videos.length + '条' +
      (result.videos[0] ? '[' + result.videos.map(v => v.label).join('/') + ']' : '') +
      ' 图片' + result.images.length + '张' +
      ' 音频' + (result.audio ? '有' : '无') +
      ' 作者=' + short(result.author, 24) +
      ' 标题=' + short(result.title, 40) +
      (probeEvidence ? ' ' + probeEvidence : '') +
      ' ' + secs + 's' +
      (result.note ? ' note=' + short(result.note, 80) : '');
    if (mediaCount > 0) return { ...c, verdict: '已验证', evidence };
    return { ...c, verdict: '未测', evidence: '返回了结果但没媒体：' + evidence };
  } catch (e) {
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    const msg = String(e && e.message || e);
    if (msg.startsWith('被平台拦截')) {
      return { ...c, verdict: c.expect === 'media' ? '被拦' : '被拦', evidence: short(msg, 140) + ' ' + secs + 's' };
    }
    if (c.expect === 'text' && /纯文字/.test(msg)) {
      return { ...c, verdict: '已验证', evidence: '纯文字帖正确识别：' + short(msg, 80) + ' ' + secs + 's' };
    }
    return { ...c, verdict: '未测', evidence: '异常：' + short(msg, 160) + ' ' + secs + 's' };
  }
}

function coreChecks() {
  const rows = [];
  const text = '复制打开抖音，看看【作品】https://v.douyin.com/abc/ 还有这个 https://www.tiktok.com/@a/video/123?x=1。' +
    '重复 https://v.douyin.com/abc/ 和（https://youtu.be/dQw4w9WgXcQ）';
  const urls = core.extractUrls(text);
  rows.push(['extractUrls 去重保序', urls.length === 3 && urls[1].endsWith('x=1') && urls[2].endsWith('dQw4w9WgXcQ'),
    JSON.stringify(urls)]);
  const idCases = [
    ['https://www.iqiyi.com/v_1.html', '影视'],
    ['https://v.qq.com/x/cover/abc.html', '影视'],
    ['https://www.youku.com/v_show/id_1.html', '影视'],
    ['https://www.mgtv.com/b/1.html', '影视'],
    ['https://tv.sohu.com/v/1.html', '影视'],
    ['https://www.pinterest.co.uk/pin/123/', 'Pinterest'],
    ['https://clips.twitch.tv/AbcDef', 'Twitch'],
    ['https://example.com/post/1', '通用']
  ];
  const idOk = idCases.every(([u, name]) => core.identifyPlatform(u) === name);
  rows.push(['identifyPlatform', idOk, idCases.map(([u, n]) => core.identifyPlatform(u) + '=' + n).join(' ')]);
  return core.parseUrl('https://www.iqiyi.com/v_abc.html', makeCtx('')).then(film => {
    rows.push(['影视域名返回 film 提示', film.type === 'film' && film.videos.length === 0, film.note]);
    // 通用兜底：直链 mp4
    return core.parseUrl('https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4', makeCtx(''))
      .then(r => {
        rows.push(['通用兜底（直链 mp4）', r.type === 'video' && r.videos.length === 1,
          r.title + ' ' + (r.videos[0] && r.videos[0].mime)]);
      })
      .catch(e => rows.push(['通用兜底（直链 mp4）', false, String(e.message || e)]));
  }).then(() => rows);
}

async function main() {
  const filter = process.argv[2] || '';
  const cases = CASES.filter(c => !filter || c.platform.toLowerCase().includes(filter.toLowerCase()));
  console.log('拾袋国外平台实测（VM 海外机房 IP，' + new Date().toISOString() + '）');
  console.log('解析器：' + foreign.map(p => p.platform).join('、'));
  console.log('');
  const results = [];
  for (const c of cases) {
    const r = await runCase(c);
    results.push(r);
    console.log('[' + r.verdict + '] ' + r.platform + ' ' + r.url);
    console.log('    ' + r.evidence);
  }
  console.log('');
  console.log('== 汇总（每平台） ==');
  const platforms = [...new Set(results.map(r => r.platform))];
  for (const p of platforms) {
    const rows = results.filter(r => r.platform === p);
    const count = v => rows.filter(r => r.verdict === v).length;
    console.log(p.padEnd(12) + ' 已验证 ' + count('已验证') + '/' + rows.length +
      ' 被拦 ' + count('被拦') + ' 未测 ' + count('未测'));
  }
  console.log('');
  console.log('== core 工具检查 ==');
  const checks = await coreChecks();
  let checkFail = 0;
  for (const [name, ok, evidence] of checks) {
    if (!ok) checkFail++;
    console.log((ok ? '[通过] ' : '[失败] ') + name + ' — ' + short(evidence, 160));
  }
  const unexpected = results.filter(r => r.verdict === '未测').length;
  console.log('');
  console.log('总计：已验证 ' + results.filter(r => r.verdict === '已验证').length +
    '，被拦 ' + results.filter(r => r.verdict === '被拦').length +
    '，未测/失败 ' + unexpected + '，core 检查失败 ' + checkFail);
  process.exit(unexpected + checkFail > 0 ? 1 : 0);
}

main().catch(e => {
  console.error('测试脚本异常', e);
  process.exit(2);
});
