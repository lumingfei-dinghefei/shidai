package com.dinghefei.shidai;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.ContentValues;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.ScrollView;
import android.widget.Toast;

import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * 二维码登录（抖音/微博共用）：
 * - 平台网页完全隐藏在后台，用户全程看不到抖音/微博页面；
 * - 后台 WebView 自动点「登录 / 扫码登录」并轮询提取二维码图片，
 *   原生界面只显示拾袋自己的二维码卡片（加载中 → 二维码大图）；
 * - 保存到相册的是二维码图本身，用户用对应 App 扫一扫从相册选图确认；
 * - 每 2 秒检测登录状态（只看 Cookie 是否出现，值不离开原生层），
 *   检测到登录自动关闭并回调；登录态只存在本机 WebView Cookie 存储里。
 */
public class QrLogin {
    public interface Checker { boolean isLoggedIn(); }
    public interface Done { void onDone(boolean loggedIn); }

    private static final String DESKTOP_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/120.0.6099.230 Safari/537.36";
    private static final long QR_TIMEOUT_MS = 60000;
    private static final String MOBILE_UA =
            "Mozilla/5.0 (Linux; Android 13; PEQM00) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/120.0.6099.230 Mobile Safari/537.36";
    private static final long QR_POLL_MS = 900;
    private static final long QR_REFRESH_POLL_MS = 3000;

    /**
     * 后台页面注入脚本：先找二维码，找到返回 FOUND|<dataURL或图片URL>；
     * 没找到就按优先级自动点击「扫码登录/二维码登录/扫码图标/登录」，
     * 返回 CLICKED|<标签>；都没有返回 WAITING。
     * 点击带冷却与次数上限，避免把已打开的登录弹窗又点关。
     */
    private static final String QR_HELPERS_JS = ""
            + "function vis(e){var r=e.getBoundingClientRect();var s=getComputedStyle(e);"
            + "return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&+s.opacity!==0;}"
            + "function txt(e){return ((e.innerText||e.textContent||'')+'').replace(/\\s+/g,' ').trim();}"
            + "function meta(e){if(!e.getAttribute)return (e.className||'')+' '+(e.id||'');"
            + "return [(e.className&&e.className.baseVal!==undefined?e.className.baseVal:e.className)||'',e.id||'',"
            + "e.getAttribute('src')||'',e.getAttribute('alt')||'',e.getAttribute('title')||'',"
            + "e.getAttribute('aria-label')||''].join(' ');}"
            + "function anc(e){var a=[],p=e;for(var i=0;i<6&&p;i++){a.push(txt(p).slice(0,300)+' '+meta(p));p=p.parentElement;}return a.join(' ');}"
            + "function extract(e){"
            + "if(e.tagName==='CANVAS'){try{return e.toDataURL('image/png');}catch(_){}}"
            + "var src=e.currentSrc||e.src||'';"
            + "if(src&&src.indexOf('data:')===0)return src;"
            + "if(src&&(e.naturalWidth||e.width)){try{var c=document.createElement('canvas');"
            + "c.width=e.naturalWidth||e.width;c.height=e.naturalHeight||e.height;"
            + "c.getContext('2d').drawImage(e,0,0);return c.toDataURL('image/png');}catch(_){}}"
            + "if(src)return src;"
            + "var bg=getComputedStyle(e).backgroundImage||'';"
            + "var m=bg.match(/url\\([\"']?(.*?)[\"']?\\)/);"
            + "if(m){try{return new URL(m[1],location.href).href;}catch(_){return m[1];}}"
            + "return '';}"
            + "function anchor(){var els=document.querySelectorAll('div,span,p');var best=null;"
            + "for(var j=0;j<els.length;j++){var e=els[j];if(!vis(e))continue;"
            + "if(txt(e)==='扫码登录'||txt(e)==='手机刷脸验证'||txt(e)==='刷脸验证'){var r=e.getBoundingClientRect();"
            + "if(!best||r.width<best.r.width)best={e:e,r:r};}}return best;}"
            + "function findQr(){var an=anchor();"
            + "var els=document.querySelectorAll('img,canvas,div,span,i');var cands=[];"
            + "for(var j=0;j<els.length;j++){var e=els[j];if(!vis(e))continue;"
            + "var r=e.getBoundingClientRect();"
            + "if(r.width<50||r.width>520||r.height<50||r.height>520)continue;"
            + "if(Math.abs(r.width-r.height)>r.width*0.2)continue;"
            + "var m=meta(e),a=anc(e),score=0;"
            + "if(/qr[-_ ]?code|qrcode|scan[-_ ]?code/i.test(m))score+=8;"
            + "if(/二维码|扫码登录|扫一扫登录|打开抖音扫|打开微博扫|扫码|手机刷脸验证|刷脸验证/.test(a))score+=6;"
            + "if(e.tagName==='IMG'||e.tagName==='CANVAS')score+=3;"
            + "if(Math.abs(r.width-r.height)<r.width*0.12)score+=2;"
            + "if(r.width>=90&&r.width<=380)score+=1;"
            + "if(an){var dx=(r.left+r.width/2)-(an.r.left+an.r.width/2);"
            + "var dy=r.top-an.r.bottom;"
            + "if(Math.abs(dx)<Math.max(90,r.width)&&dy>-30&&dy<260)score+=8;"
            + "else if(dy>=-30&&dy<400)score+=2;}"
            + "if(score>=8)cands.push({e:e,score:score,area:r.width*r.height});}"
            + "cands.sort(function(x,y){return y.score-x.score||x.area-y.area;});"
            + "for(var k=0;k<cands.length&&k<8;k++){var d=extract(cands[k].e);"
            + "if(d)return 'FOUND|'+d;}"
            + "return '';}";
    static final String QR_JS = "(function(){" + QR_HELPERS_JS
            + "var q=findQr();if(q)return q;"
            + "if(anchor())return 'WAITING|popup-qr-loading';"
            + "window.__shidaiQr=window.__shidaiQr||{last:{},count:{}};"
            + "var st=window.__shidaiQr,now=Date.now();"
            + "function fire(e){try{e.scrollIntoView({block:'center',inline:'center'});}catch(_){}"
            + "var r=e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;"
            + "['pointerdown','mousedown','pointerup','mouseup','click'].forEach(function(type){"
            + "try{e.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,clientX:x,clientY:y,view:window}));}catch(_){}});"
            + "try{e.click();}catch(_){}}"
            + "var els=document.querySelectorAll('button,a,[role=\"button\"],div,span,li,i,svg');"
            + "var out=[];"
            + "for(var i=0;i<els.length;i++){var e=els[i];if(!vis(e))continue;"
            + "var r=e.getBoundingClientRect();"
            + "if(r.width<10||r.width>460||r.height<10||r.height>200)continue;"
            + "var t=txt(e),m=meta(e),score=-999,label='';"
            + "if(/^(扫码登录|二维码登录|扫码|二维码)$/.test(t)){score=100;label=t;}"
            + "else if(/扫码登录|二维码登录/.test(t)&&t.length<=30){score=92;label='扫码登录';}"
            + "else if(/qr|qrcode|scan/i.test(m)&&!/search/i.test(m)){score=84;label='扫码图标';}"
            + "else if(t==='登录'){score=72;label='登录';"
            + "if(r.top<180)score+=10;if(r.left>innerWidth*0.5)score+=10;}"
            + "else if(e.getAttribute&&(e.getAttribute('aria-label')==='登录'||e.getAttribute('title')==='登录'))"
            + "{score=66;label='登录';}"
            + "if(score>-999){score-=Math.min(20,(r.width*r.height)/12000);"
            + "out.push({e:e,score:score,label:label});}}"
            + "out.sort(function(a,b){return b.score-a.score;});"
            + "for(var k=0;k<out.length;k++){var c=out[k];"
            + "var cool=c.label==='登录'?4000:2000;"
            + "var max=c.label==='登录'?5:8;"
            + "if((st.count[c.label]||0)>=max)continue;"
            + "if(now-(st.last[c.label]||0)<cool)continue;"
            + "st.last[c.label]=now;st.count[c.label]=(st.count[c.label]||0)+1;"
            + "fire(c.e);return 'CLICKED|'+c.label;}"
            + "return 'WAITING|'+document.readyState;})()";

    /** 静等脚本：只找二维码/弹窗，绝不点击（抖音等待补点间隔/弹窗已出时用）。 */
    static final String QR_WAIT_JS = "(function(){" + QR_HELPERS_JS
            + "var q=findQr();if(q)return q;"
            + "if(anchor())return 'POPUP|扫码登录';"
            + "return 'WAITING|no-popup';})()";

    /**
     * 抖音点击脚本：找右上角「登录」点一次；
     * 弹窗/二维码已在则直接报告，不点击。原生层控制时机：
     * 页面加载完等 3 秒首点，5 秒没弹窗补点，最多 3 次，弹窗出现停点。
     */
    static final String DOUYIN_CLICK_JS = "(function(){" + QR_HELPERS_JS
            + "var q=findQr();if(q)return q;"
            + "if(anchor())return 'POPUP|扫码登录';"
            + "var els=document.querySelectorAll('button,a,[role=\"button\"],div,span,li');"
            + "var best=null,bs=-999;"
            + "for(var i=0;i<els.length;i++){var e=els[i];if(!vis(e))continue;"
            + "var r=e.getBoundingClientRect();"
            + "if(r.width<20||r.width>300||r.height<16||r.height>120)continue;"
            + "if(txt(e)!=='登录')continue;"
            + "var score=0;if(r.top<220)score+=10;if(r.left>innerWidth*0.5)score+=10;"
            + "score-=Math.min(10,(r.width*r.height)/20000);"
            + "if(score>bs){bs=score;best=e;}}"
            + "if(!best)return 'WAITING|no-login-button';"
            + "try{best.scrollIntoView({block:'center',inline:'center'});}catch(_){}"
            + "var br=best.getBoundingClientRect(),x=br.left+br.width/2,y=br.top+br.height/2;"
            + "['pointerdown','mousedown','pointerup','mouseup','click'].forEach(function(type){"
            + "try{best.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,clientX:x,clientY:y,view:window}));}catch(_){}});"
            + "try{best.click();}catch(_){}"
            + "return 'CLICKED|登录';})()";


    // 微博页面内直连二维码接口脚本与状态/区域读取脚本（见 injectApiRoute）；
    // 抖音不注入直连脚本（缺页面签名会被风控 4031），只等页面自己出码。
    static final String WEIBO_API_JS = "(function(){"
            + "if(window.__shidaiQrApi&&window.__shidaiQrApi.running)return;"
            + "var S=window.__shidaiQrApi={running:true,state:'loading',data:'',qrid:'',log:[],err:''};function lg(m){S.log.push(m);if(S.log.length>30)S.log.shift();}lg('接口:开始请求 qrcode/image size=300');"
            + "function csrf(){var m=document.cookie.match(/X-CSRF-TOKEN=([^;]+)/);return m?decodeURIComponent(m[1]):'';}"
            + "function getQr(){"
            + " fetch('/sso/v2/qrcode/image?entry=miniblog&size=300',"
            + "   {credentials:'include',headers:{'X-Csrf-Token':csrf()}})"
            + " .then(function(r){lg('接口:qrcode/image HTTP '+r.status);return r.json();})"
            + " .then(function(j){"
            + "   var d=(j&&j.data)||{};"
            + "   lg('接口:qrcode/image retcode='+(j&&j.retcode)+' '+((j&&j.msg)||''));"
            + "   if(d.image&&d.qrid){lg('接口:拿到二维码');S.qrid=d.qrid;S.data=d.image;S.state='found';poll();}"
            + "   else{S.state='error';S.err='retcode='+(j&&j.retcode)+' '+((j&&j.msg)||'');}"
            + " })"
            + " .catch(function(){S.state='error';});"
            + "}"
            + "function poll(){"
            + " if(!S.running||!S.qrid)return;"
            + " fetch('/sso/v2/qrcode/check?entry=miniblog&qrid='+encodeURIComponent(S.qrid)+'&_t='+Date.now(),"
            + "   {credentials:'include',headers:{'X-Csrf-Token':csrf()}})"
            + " .then(function(r){return r.json();})"
            + " .then(function(j){"
            + "   var d=(j&&j.data)||{};"
            + "   if(d.alt){"
            + "     S.state='confirmed';"
            + "     fetch(d.alt,{credentials:'include',mode:'no-cors'}).catch(function(){});"
            + "     setTimeout(function(){location.href='https://weibo.com/';},600);"
            + "     return;"
            + "   }"
            + "   var rc=String(j&&j.retcode||'');"
            + "   if(rc==='50114002'||rc==='50114003'){S.state='scanned';}"
            + "   if(rc==='50114004'||/过期|失效/.test((j&&j.msg)||'')){"
            + "     S.state='expired';S.data='';setTimeout(getQr,800);return;"
            + "   }"
            + "   setTimeout(poll,2500);"
            + " })"
            + " .catch(function(){setTimeout(poll,3000);});"
            + "}"
            + "getQr();"
            + "})()";
    static final String API_STATE_JS = "(function(){var S=window.__shidaiQrApi;if(!S)return 'NONE';"
            + "if(S.state==='found'&&S.data)return 'FOUND|'+S.data;"
            + "if(S.state==='scanned')return 'STATUS|scanned';"
            + "if(S.state==='verify')return 'STATUS|verify';"
            + "if(S.state==='expired')return 'STATUS|expired';"
            + "return 'STATE|'+S.state;})()";
    static final String DIAG_JS = "(function(){var S=window.__shidaiQrApi;"
            + "var out=['页面:'+location.host+location.pathname+' readyState='+document.readyState];"
            + "if(S&&S.log)out=out.concat(S.log);"
            + "if(S&&S.err)out.push('接口错误:'+S.err);"
            + "return out.join('\\n');})()";
    /** 可视诊断页面实况：加载/登录按钮/扫码弹窗/登录弹窗/区号/二维码候选，只报告不点击。 */
    static final String PAGE_STATE_JS = "(function(){"
            + "function vis(e){var r=e.getBoundingClientRect();var st=getComputedStyle(e);"
            + "return r.width>0&&r.height>0&&st.display!=='none'&&st.visibility!=='hidden';}"
            + "function txt(e){return ((e.innerText||e.textContent||'')+'').replace(/\\s+/g,' ').trim();}"
            + "var login=0,popup=0,qr=0,dialog=0,area='',dw=0;"
            + "var els=document.querySelectorAll('button,a,[role=\"button\"],div,span,li');"
            + "for(var i=0;i<els.length;i++){var e=els[i];if(!vis(e))continue;"
            + "var r=e.getBoundingClientRect(),t=txt(e);"
            + "if(t==='登录'&&r.top<320&&r.width>=20&&r.width<=300)login=1;"
            + "if(t==='扫码登录')popup=1;"
            + "if(t==='验证码登录'||t==='密码登录'||t.indexOf('登录后免费')===0){dialog=1;"
            + "var p=e;for(var k=0;k<6&&p;k++){var pr=p.getBoundingClientRect();"
            + "if(pr.width>dw&&pr.width<=innerWidth)dw=Math.round(pr.width);p=p.parentElement;}}"
            + "var am=t.match(/^\\+(\\d{1,4})$/);"
            + "if(am&&r.width<=160&&r.height<=80)area='+'+am[1];}"
            + "var imgs=document.querySelectorAll('img,canvas');"
            + "for(var j=0;j<imgs.length;j++){var im=imgs[j];if(!vis(im))continue;"
            + "var ir=im.getBoundingClientRect();"
            + "if(ir.width>=50&&ir.width<=520&&ir.height>=50&&ir.height<=520"
            + "&&Math.abs(ir.width-ir.height)<=ir.width*0.2)qr++;}"
            + "var uad=navigator.userAgentData;"
            + "var env=(uad?String(uad.mobile):'无')+'/'+(uad?uad.platform:'无')"
            + "+'/触摸'+navigator.maxTouchPoints"
            + "+'/'+(matchMedia('(pointer: fine)').matches?'fine':'-')"
            + "+(matchMedia('(pointer: coarse)').matches?'coarse':'-')"
            + "+'/'+(matchMedia('(hover: hover)').matches?'hover':'-')"
            + "+'/屏'+screen.width+'x'+screen.height+'/dpr'+window.devicePixelRatio;"
            + "return 'PAGE|'+document.readyState+'|'+login+'|'+popup+'|'+qr+'|'+location.pathname"
            + "+'|'+dialog+'|'+area+'|'+innerWidth+'|'+dw+'|'+env;"
            + "})()";
    static final String QR_RECT_JS = "(function(){"
            + "function vis(e){var r=e.getBoundingClientRect();var s=getComputedStyle(e);"
            + "return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';}"
            + "function txt(e){return ((e.innerText||e.textContent||'')+'').replace(/\\s+/g,' ').trim();}"
            + "function scan(doc,ox,oy){"
            + " var an=null,ae=doc.querySelectorAll('div,span,p');"
            + " for(var t=0;t<ae.length;t++){if(vis(ae[t])&&(txt(ae[t])==='扫码登录'||txt(ae[t])==='手机刷脸验证'||txt(ae[t])==='刷脸验证')){"
            + "  var ar=ae[t].getBoundingClientRect();"
            + "  if(!an||ar.width<an.width)an=ar;}}"
            + " var els=doc.querySelectorAll('img,canvas,div');"
            + " var best=null,bs=0;"
            + " for(var j=0;j<els.length;j++){var e=els[j];if(!vis(e))continue;"
            + "  var r=e.getBoundingClientRect();"
            + "  if(r.width<50||r.width>520||r.height<50||r.height>520)continue;"
            + "  if(Math.abs(r.width-r.height)>r.width*0.15)continue;"
            + "  var a='',p=e;"
            + "  for(var i=0;i<5&&p;i++){a+=txt(p).slice(0,200)+' ';p=p.parentElement;}"
            + "  var score=0;"
            + "  if(/二维码|扫码登录|扫一扫|打开抖音扫|打开微博扫|手机刷脸验证|刷脸验证/.test(a))score+=6;"
            + "  if(e.tagName==='IMG'||e.tagName==='CANVAS')score+=3;"
            + "  if(r.width>=90&&r.width<=380)score+=1;"
            + "  if(an){var dx=(r.left+r.width/2)-(an.left+an.width/2);"
            + "   var dy=r.top-an.bottom;"
            + "   if(Math.abs(dx)<Math.max(90,r.width)&&dy>-30&&dy<260)score+=8;"
            + "   else if(dy>=-30&&dy<400)score+=2;}"
            + "  if(score>bs){bs=score;best={x:r.left+ox,y:r.top+oy,w:r.width,h:r.height};}}"
            + " return bs>=8?best:null;"
            + "}"
            + "var b=scan(document,0,0);"
            + "if(!b){"
            + " var fr=document.querySelectorAll('iframe');"
            + " for(var k=0;k<fr.length&&!b;k++){"
            + "  try{var d=fr[k].contentDocument;if(!d)continue;"
            + "   var fr2=fr[k].getBoundingClientRect();"
            + "   b=scan(d,fr2.left,fr2.top);}catch(_){}"
            + " }"
            + "}"
            + "if(!b)return 'NONE';"
            + "return 'RECT|'+b.x+'|'+b.y+'|'+b.w+'|'+b.h+'|'+innerWidth+'|'+innerHeight;"
            + "})()";

    /** 登录后状态探测：登录双重验证/人脸/风险验证、已扫码待确认、页面已登录，只报告不点击。 */
    static final String LOGIN_STATE_JS = "(function(){"
            + "function vis(e){var r=e.getBoundingClientRect();var st=getComputedStyle(e);"
            + "return r.width>0&&r.height>0&&st.display!=='none'&&st.visibility!=='hidden';}"
            + "function txt(e){return ((e.innerText||e.textContent||'')+'').replace(/\\s+/g,' ').trim();}"
            + "function scan(doc){var out={verify:'',scanned:'',logged:0,loginBtn:0,dialog:0,avatar:0};"
            + "var els=doc.querySelectorAll('button,a,[role=\"button\"],div,span,p,li');"
            + "for(var i=0;i<els.length;i++){var e=els[i];if(!vis(e))continue;"
            + "var r=e.getBoundingClientRect(),t=txt(e);if(!t||t.length>120)continue;"
            + "var vm=t.match(/登录双重验证|双重验证|手机刷脸验证|人脸验证|刷脸验证|实名认证|身份验证|安全验证|风险验证|账号存在风险|存在风险|请完成验证|完成验证后|验证身份|滑块验证|拼图验证/);"
            + "if(vm&&!out.verify)out.verify=vm[0];"
            + "var sm=t.match(/已扫码|扫码成功|扫描成功|请在手机上确认|在抖音上确认|确认登录/);"
            + "if(sm&&!out.scanned)out.scanned=sm[0];"
            + "if(t==='退出登录'||t==='个人主页'||t==='我的主页')out.logged=1;"
            + "if(t==='登录'&&r.top<320&&r.width>=20&&r.width<=300)out.loginBtn=1;"
            + "if(t==='扫码登录'||t==='验证码登录'||t==='密码登录')out.dialog=1;}"
            + "var imgs=doc.querySelectorAll('img');"
            + "for(var j=0;j<imgs.length;j++){var im=imgs[j];if(!vis(im))continue;"
            + "var ir=im.getBoundingClientRect();var m=((im.className||'')+' '+(im.alt||''));"
            + "if(ir.top<160&&ir.width>=24&&ir.width<=80&&Math.abs(ir.width-ir.height)<=8"
            + "&&/avatar|头像|user/i.test(m))out.avatar=1;}"
            + "return out;}"
            + "var o=scan(document);"
            + "var fr=document.querySelectorAll('iframe');"
            + "for(var k=0;k<fr.length;k++){try{var d=fr[k].contentDocument;if(!d)continue;"
            + "var x=scan(d);if(x.verify&&!o.verify)o.verify=x.verify;"
            + "if(x.scanned&&!o.scanned)o.scanned=x.scanned;"
            + "o.logged=o.logged||x.logged;o.avatar=o.avatar||x.avatar;}catch(_){}}"
            + "if(o.verify)return 'STATE|verify|'+o.verify;"
            + "if(o.logged||(!o.loginBtn&&!o.dialog&&o.avatar))return 'STATE|logged|页面头像/退出登录';"
            + "if(o.scanned)return 'STATE|scanned|'+o.scanned;"
            + "return 'STATE|waiting|登录按钮'+(o.loginBtn?'有':'无')+'弹窗'+(o.dialog?'有':'无');"
            + "})()";

    /** 双重/风险验证弹窗里自动点刷脸选项：优先「手机刷脸验证」，其次人脸认证（之后由用户本人完成）。 */
    static final String FACE_CLICK_JS = "(function(){"
            + "function vis(e){var r=e.getBoundingClientRect();var st=getComputedStyle(e);"
            + "return r.width>0&&r.height>0&&st.display!=='none'&&st.visibility!=='hidden';}"
            + "function txt(e){return ((e.innerText||e.textContent||'')+'').replace(/\\s+/g,' ').trim();}"
            + "function scan(doc){var els=doc.querySelectorAll('button,a,[role=\"button\"],div,span,li,label');"
            + "var best=null,bs=-999;"
            + "for(var i=0;i<els.length;i++){var e=els[i];if(!vis(e))continue;"
            + "var r=e.getBoundingClientRect(),t=txt(e);"
            + "if(!t||t.length>60)continue;"
            + "if(!/手机刷脸验证|人脸认证|人脸识别|刷脸认证|刷脸验证|人脸验证/.test(t))continue;"
            + "var score=100-t.length;"
            + "if(t==='手机刷脸验证')score+=80;else if(t.indexOf('手机刷脸验证')>=0)score+=60;"
            + "else if(/人脸认证|人脸识别/.test(t))score+=40;else if(/刷脸/.test(t))score+=30;"
            + "if(e.tagName==='BUTTON'||e.tagName==='A')score+=20;"
            + "if(r.width>=60&&r.width<=520&&r.height>=28&&r.height<=160)score+=10;"
            + "if(score>bs){bs=score;best={e:e,t:t};}}"
            + "return best;}"
            + "var b=scan(document);"
            + "if(!b){var fr=document.querySelectorAll('iframe');"
            + "for(var k=0;k<fr.length&&!b;k++){try{var d=fr[k].contentDocument;"
            + "if(d)b=scan(d);}catch(_){}}}"
            + "if(!b)return 'NONE';"
            + "try{b.e.scrollIntoView({block:'center',inline:'center'});}catch(_){}"
            + "var r=b.e.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;"
            + "['pointerdown','mousedown','pointerup','mouseup','click'].forEach(function(type){"
            + "try{b.e.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,clientX:x,clientY:y,view:window}));}catch(_){}});"
            + "try{b.e.click();}catch(_){}"
            + "return 'CLICKED|'+b.t;"
            + "})()";

    private final Activity activity;
    private final FrameLayout root;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private FrameLayout container = null;
    private LinearLayout panel = null;
    private LinearLayout visualBar = null;
    private TextView visualLogView = null;
    private boolean visualMode = false;
    private String lastPageState = "";
    private WebView webView = null;
    private TextView statusView = null;
    private ImageView qrImageView = null;
    private ProgressBar progressBar = null;
    private Button saveButton = null;
    private Button fallbackButton = null;
    private Button loggedButton = null;
    private Bitmap qrBitmap = null;
    private String qrDataKey = "";
    private String rejectedQrKey = "";
    private String appName = "";
    private String pageUrl = "";
    private Checker checker = null;
    private Done done = null;
    private Runnable fallback = null;
    private boolean wasLoggedIn = false;
    private boolean qrFound = false;
    private long qrDeadline = 0;
    private boolean apiInjected = false;
    private long qrStartMs = 0;
    private long lastCropMs = 0;
    private Runnable loginPoller = null;
    private Runnable qrPoller = null;
    private TextView diagView = null;
    private View diagSection = null;
    private boolean diagVisible = false;
    private int titleTapCount = 0;
    private long titleTapFirstMs = 0;
    private boolean verifyPending = false;
    private boolean faceQrShown = false;
    private final StringBuilder diagLog = new StringBuilder();
    private String lastDiag = "";
    private boolean mobileUaTried = false;
    // 抖音路线状态：页面加载完等几秒 → 点登录 → 5 秒没弹窗补点（最多 3 次）
    // → 弹窗出现立刻停点、静等出码
    private boolean douyinPageOpened = false;
    private long douyinPageOpenedMs = 0;
    private int douyinClickCount = 0;
    private long douyinLastClickMs = 0;
    private boolean douyinClickPending = false;
    private boolean popupLogged = false;
    private boolean cropFailLogged = false;
    // 地区检测：弹窗只有验证码/密码且区号非 +86 = VPN 海外 IP，抖音不给扫码码
    private String overseasAreaCode = "";
    // 登录后确认：扫码后自动轮询 + 「我已登录」手动检查，人脸/风险验证明确提醒
    private String lastLoginState = "";
    private String verifyWarnedKey = "";
    private boolean pageLoggedConfirmed = false;
    private boolean faceOptionClicked = false;
    private boolean faceOptionWarned = false;
    private int pageFinishCount = 0;

    public QrLogin(Activity activity, FrameLayout root) {
        this.activity = activity;
        this.root = root;
    }

    private int dp(int v) {
        return (int) (v * activity.getResources().getDisplayMetrics().density + 0.5f);
    }

    public boolean isOpen() { return container != null; }

    private boolean isDouyin() { return "抖音".equals(appName); }

    /**
     * @param appName  抖音 / 微博
     * @param url      后台隐藏打开的桌面版页面（抖音为 jingxuan 精选页）
     * @param fallback 二维码超时未出现时「网页登录」备用入口
     */
    public void open(final String appName, String url, Checker checker, Done done,
                     Runnable fallback) {
        if (container != null) return;
        this.appName = appName;
        this.pageUrl = url;
        this.checker = checker;
        this.done = done;
        this.fallback = fallback;
        this.wasLoggedIn = checker.isLoggedIn();
        this.qrFound = false;
        this.qrBitmap = null;
        this.qrDataKey = "";
        this.rejectedQrKey = "";
        this.apiInjected = false;
        this.qrStartMs = System.currentTimeMillis();
        this.lastCropMs = 0;
        this.mobileUaTried = false;
        this.douyinPageOpened = false;
        this.douyinPageOpenedMs = 0;
        this.douyinClickCount = 0;
        this.douyinLastClickMs = 0;
        this.douyinClickPending = false;
        this.popupLogged = false;
        this.cropFailLogged = false;
        this.overseasAreaCode = "";
        this.pageFinishCount = 0;
        this.lastDiag = "";
        this.visualMode = false;
        this.lastPageState = "";
        this.lastLoginState = "";
        this.verifyWarnedKey = "";
        this.pageLoggedConfirmed = false;
        this.faceOptionClicked = false;
        this.faceOptionWarned = false;
        this.diagVisible = false;
        this.titleTapCount = 0;
        this.titleTapFirstMs = 0;
        this.verifyPending = false;
        this.faceQrShown = false;
        diagLog.setLength(0);

        container = new FrameLayout(activity);
        container.setBackgroundColor(Color.WHITE);
        container.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // 后台网页：透明、不可点、被原生卡片完全盖住，用户看不到
        webView = new WebView(activity);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUserAgentString(DESKTOP_UA);
        // 桌面视口：宽视口 + 概览缩放，配合下方 meta width=1280 注入，
        // 保证登录弹窗完整在一屏内（扫码二维码不被挤出屏幕），
        // 截图裁剪坐标按 innerWidth 换算，视口变宽自动适配。
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true);
        // 不设 alpha=0：透明 WebView 可能被节流渲染、截图裁剪拿不到画面；
        // 它被上方不透明原生卡片完全盖住，用户依然看不到网页。
        webView.setBackgroundColor(Color.WHITE);
        webView.setClickable(false);
        webView.setFocusable(false);
        webView.setFocusableInTouchMode(false);
        webView.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public android.webkit.WebResourceResponse shouldInterceptRequest(
                    WebView view, android.webkit.WebResourceRequest request) {
                // 抖音：文档解析前注入桌面 viewport（width=1280），实际布局
                // 才是桌面宽，登录弹窗才带左侧扫码二维码；加载后改 meta
                // 不重排、仍是手机窄屏，只会给无扫码的窄版弹窗。
                if (isDouyin()) return DouyinWeb.desktopDocumentResponse(request);
                return null;
            }
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                if (isDouyin()) { DouyinWeb.applyDesktopViewport(view); DouyinWeb.applyDesktopEnv(view); }
                if (!isDouyin()) logDiag("页面:开始加载 " + hostPath(url));
            }
            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
                if (isDouyin()) { DouyinWeb.applyDesktopViewport(view); DouyinWeb.applyDesktopEnv(view); }
                pageFinishCount++;
                if (isDouyin()) {
                    if (!douyinPageOpened) {
                        douyinPageOpened = true;
                        douyinPageOpenedMs = System.currentTimeMillis();
                        logDiag("页面:已打开 " + hostPath(url) + "，等页面稳几秒再点「登录」");
                    }
                } else {
                    logDiag("页面:加载完成(" + pageFinishCount + ") " + hostPath(url));
                    injectApiRoute(view);
                }
            }
            @Override
            public void onReceivedError(WebView view, android.webkit.WebResourceRequest req,
                                        android.webkit.WebResourceError err) {
                if (req != null && req.isForMainFrame()) {
                    logDiag("页面:加载失败 " + err.getErrorCode() + " " + err.getDescription());
                }
            }
            @Override
            public void onReceivedHttpError(WebView view, android.webkit.WebResourceRequest req,
                                            android.webkit.WebResourceResponse resp) {
                if (req != null && req.isForMainFrame()) {
                    logDiag("页面:HTTP " + resp.getStatusCode() + " " + hostPath(String.valueOf(req.getUrl())));
                }
            }
        });
        container.addView(webView);

        // 原生二维码卡片（不透明，盖住后台网页）
        panel = new LinearLayout(activity);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackgroundColor(Color.WHITE);
        panel.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(16), dp(12), dp(10), dp(8));
        TextView title = new TextView(activity);
        title.setText(appName + "二维码登录");
        title.setTextSize(18);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(Color.rgb(22, 35, 60));
        // 诊断日志默认隐藏：连点标题 5 下显示/隐藏（防普通用户误看日志）
        title.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) {
                long now = System.currentTimeMillis();
                if (now - titleTapFirstMs > 2500) { titleTapFirstMs = now; titleTapCount = 0; }
                titleTapCount++;
                if (titleTapCount >= 5) {
                    titleTapCount = 0;
                    titleTapFirstMs = 0;
                    setDiagVisible(!diagVisible);
                }
            }
        });
        bar.addView(title, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button close = new Button(activity);
        close.setText("关闭");
        close.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { confirmClose(); }
        });
        bar.addView(close);
        panel.addView(bar);

        statusView = new TextView(activity);
        statusView.setText("正在生成二维码…");
        statusView.setTextSize(14);
        statusView.setTextColor(Color.rgb(60, 78, 105));
        statusView.setGravity(Gravity.CENTER);
        statusView.setPadding(dp(16), dp(4), dp(16), dp(10));
        panel.addView(statusView);

        FrameLayout qrBox = new FrameLayout(activity);
        qrBox.setLayoutParams(new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(300)));
        progressBar = new ProgressBar(activity);
        FrameLayout.LayoutParams pp = new FrameLayout.LayoutParams(dp(48), dp(48));
        pp.gravity = Gravity.CENTER;
        progressBar.setLayoutParams(pp);
        qrBox.addView(progressBar);
        qrImageView = new ImageView(activity);
        qrImageView.setScaleType(ImageView.ScaleType.FIT_CENTER);
        qrImageView.setVisibility(View.GONE);
        int qrSize = dp(300);
        FrameLayout.LayoutParams qp = new FrameLayout.LayoutParams(qrSize, qrSize);
        qp.gravity = Gravity.CENTER;
        qrImageView.setLayoutParams(qp);
        qrBox.addView(qrImageView);
        panel.addView(qrBox);

        TextView hint = new TextView(activity);
        hint.setText("保存二维码后，去" + appName + "扫一扫从相册选图确认；扫完切回拾袋会自动确认，没反应就点「我已登录」。");
        hint.setTextSize(13);
        hint.setTextColor(Color.rgb(60, 78, 105));
        hint.setGravity(Gravity.CENTER);
        hint.setPadding(dp(16), dp(8), dp(16), dp(4));
        panel.addView(hint);

        LinearLayout actions = new LinearLayout(activity);
        actions.setOrientation(LinearLayout.HORIZONTAL);
        actions.setPadding(dp(12), dp(8), dp(12), dp(14));
        saveButton = new Button(activity);
        saveButton.setText("保存二维码到相册");
        saveButton.setTypeface(Typeface.DEFAULT_BOLD);
        saveButton.setEnabled(false);
        saveButton.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { saveQrToAlbum(); }
        });
        actions.addView(saveButton, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1.4f));
        Button refresh = new Button(activity);
        refresh.setText("刷新");
        refresh.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { refreshQr(); }
        });
        actions.addView(refresh, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button visual = new Button(activity);
        visual.setText("可视诊断");
        visual.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { setVisualMode(true); }
        });
        actions.addView(visual, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        panel.addView(actions);
        loggedButton = new Button(activity);
        loggedButton.setText("我已登录，检查一下");
        loggedButton.setTypeface(Typeface.DEFAULT_BOLD);
        loggedButton.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { checkLoginNow(true); }
        });
        LinearLayout.LayoutParams lbp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lbp.setMargins(dp(12), 0, dp(12), dp(4));
        loggedButton.setLayoutParams(lbp);
        panel.addView(loggedButton);
        TextView visualHint = new TextView(activity);
        visualHint.setText("二维码出不来？点「可视诊断」亲眼看后台页面停在哪一步，也可自己点登录。");
        visualHint.setTextSize(12);
        visualHint.setTextColor(Color.rgb(120, 130, 145));
        visualHint.setGravity(Gravity.CENTER);
        visualHint.setPadding(dp(16), 0, dp(16), dp(4));
        panel.addView(visualHint);

        LinearLayout diagBox = new LinearLayout(activity);
        diagBox.setOrientation(LinearLayout.VERTICAL);
        diagBox.setVisibility(View.GONE);
        diagSection = diagBox;
        TextView diagTitle = new TextView(activity);
        diagTitle.setText("诊断日志（出不来时截图这一块发给 EVA）");
        diagTitle.setTextSize(12);
        diagTitle.setTextColor(Color.rgb(120, 130, 145));
        diagTitle.setPadding(dp(16), dp(6), dp(16), dp(2));
        diagBox.addView(diagTitle);
        diagView = new TextView(activity);
        diagView.setTextSize(11);
        diagView.setTextColor(Color.rgb(90, 100, 115));
        diagView.setPadding(dp(16), dp(2), dp(16), dp(6));
        ScrollView diagScroll = new ScrollView(activity);
        diagScroll.addView(diagView);
        diagBox.addView(diagScroll, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(110)));
        panel.addView(diagBox);
        fallbackButton = new Button(activity);
        fallbackButton.setText("二维码没出来，改用网页登录");
        fallbackButton.setVisibility(View.GONE);
        fallbackButton.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { openFallback(); }
        });
        LinearLayout.LayoutParams fp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        fp.setMargins(dp(12), 0, dp(12), dp(16));
        fallbackButton.setLayoutParams(fp);
        panel.addView(fallbackButton);

        container.addView(panel);

        // 可视诊断顶部日志条：切到可视模式时显示，WebView 在其下方全屏可见可点
        visualBar = new LinearLayout(activity);
        visualBar.setOrientation(LinearLayout.VERTICAL);
        visualBar.setBackgroundColor(Color.rgb(18, 28, 48));
        visualBar.setPadding(dp(12), dp(8), dp(12), dp(8));
        visualBar.setVisibility(View.GONE);
        LinearLayout visualTop = new LinearLayout(activity);
        visualTop.setOrientation(LinearLayout.HORIZONTAL);
        visualTop.setGravity(Gravity.CENTER_VERTICAL);
        TextView visualTitle = new TextView(activity);
        visualTitle.setText("可视诊断 · 后台页面实况（可自己点页面）");
        visualTitle.setTextSize(14);
        visualTitle.setTypeface(Typeface.DEFAULT_BOLD);
        visualTitle.setTextColor(Color.WHITE);
        visualTop.addView(visualTitle, new LinearLayout.LayoutParams(0,
                ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        Button backCard = new Button(activity);
        backCard.setText("返回卡片");
        backCard.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { setVisualMode(false); }
        });
        visualTop.addView(backCard);
        Button visualClose = new Button(activity);
        visualClose.setText("关闭");
        visualClose.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { confirmClose(); }
        });
        visualTop.addView(visualClose);
        visualBar.addView(visualTop);
        visualLogView = new TextView(activity);
        visualLogView.setTextSize(11);
        visualLogView.setTextColor(Color.rgb(190, 215, 255));
        visualLogView.setMaxLines(6);
        visualLogView.setGravity(Gravity.BOTTOM);
        visualLogView.setVisibility(View.GONE);
        visualBar.addView(visualLogView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(96)));
        FrameLayout.LayoutParams vbp = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(150));
        vbp.gravity = Gravity.TOP;
        visualBar.setLayoutParams(vbp);
        container.addView(visualBar);
        root.addView(container);
        qrDeadline = System.currentTimeMillis() + QR_TIMEOUT_MS;
        logDiag("开始:" + appName + " 桌面UA " + hostPath(url)
                + (isDouyin() ? " 页面稳了再点登录、没弹窗补点最多3次，不注入直连、不换路" : ""));
        webView.loadUrl(url);
        startQrPolling();
        startLoginPolling();
    }

    // ---------- 后台点登录 + 提取二维码 ----------
    // 抖音路线：jingxuan 页加载 complete 后等 3 秒再点「登录」（刚进去
    // 点太早页面没反应过来、弹窗不出）；点后 5 秒没弹窗再补点，最多 3 次，
    // 弹窗一出现立刻停点、静等出码（DOM 提取/截图裁剪），不注入直连、不换路。
    // 微博保持原路线（接口直连 + 页面提取 + 截图裁剪）。
    private void startQrPolling() {
        stopQrPolling();
        qrPoller = new Runnable() {
            @Override public void run() {
                if (container == null || webView == null) return;
                long elapsedMs = System.currentTimeMillis() - qrStartMs;
                if (!isDouyin() && !qrFound && !mobileUaTried && elapsedMs > 14000) {
                    mobileUaTried = true;
                    apiInjected = false;
                    logDiag("换路:桌面UA没出码，改移动UA重新加载");
                    webView.getSettings().setUserAgentString(MOBILE_UA);
                    webView.loadUrl(pageUrl);
                }
                if (!qrFound && System.currentTimeMillis() > qrDeadline) {
                    logDiag(isDouyin()
                            ? "结果:60秒超时仍没出码（看上面卡在页面打开/点击/弹窗哪一步）"
                            : "结果:60秒超时仍没出码（看上面页面状态/接口 error_code）");
                    if (progressBar != null) progressBar.setVisibility(View.GONE);
                    if (statusView != null) {
                        statusView.setText(overseasAreaCode.length() > 0
                                ? "当前网络在国外（区号" + overseasAreaCode
                                    + "），抖音不给扫码二维码，请关掉 VPN 后点刷新"
                                : "二维码没能自动出来，点刷新再试，或改用网页登录。");
                    }
                    if (fallbackButton != null) fallbackButton.setVisibility(View.VISIBLE);
                    return;
                }
                if (isDouyin()) {
                    if (douyinPageOpened) {
                        // 页面稳 3 秒后首点；之后每 5 秒没弹窗补点，最多 3 次；
                        // 弹窗出现/已出码立刻停点。点击脚本本身也先查弹窗/二维码。
                        long nowClickMs = System.currentTimeMillis();
                        boolean mayClick = !popupLogged && !qrFound && overseasAreaCode.length() == 0
                                && douyinClickCount < 3 && !douyinClickPending
                                && nowClickMs - douyinPageOpenedMs >= 3000
                                && (douyinClickCount == 0
                                    || nowClickMs - douyinLastClickMs >= 5000);
                        if (mayClick) douyinClickPending = true;
                        webView.evaluateJavascript(
                                mayClick ? DOUYIN_CLICK_JS : QR_WAIT_JS,
                                new ValueCallback<String>() {
                                    @Override public void onReceiveValue(String value) {
                                        handleQrResult(value);
                                    }
                                });
                        webView.evaluateJavascript(PAGE_STATE_JS,
                                new ValueCallback<String>() {
                                    @Override public void onReceiveValue(String value) {
                                        handlePageState(value);
                                    }
                                });
                        // 弹窗出现后才截图裁剪兜底，静等页面自己把码加载出来
                        long nowMs = System.currentTimeMillis();
                        if ((!qrFound || (verifyPending && !faceQrShown)) && popupLogged && nowMs - lastCropMs > 2000) {
                            lastCropMs = nowMs;
                            webView.evaluateJavascript(QR_RECT_JS,
                                    new ValueCallback<String>() {
                                        @Override public void onReceiveValue(String value) {
                                            handleQrRect(value);
                                        }
                                    });
                        }
                    }
                    mainHandler.postDelayed(this, (qrFound && !verifyPending) ? QR_REFRESH_POLL_MS : QR_POLL_MS);
                    return;
                }
                webView.evaluateJavascript(API_STATE_JS, new ValueCallback<String>() {
                    @Override public void onReceiveValue(String value) {
                        handleApiState(value);
                    }
                });
                webView.evaluateJavascript(DIAG_JS, new ValueCallback<String>() {
                    @Override public void onReceiveValue(String value) { handleDiag(value); }
                });
                webView.evaluateJavascript(QR_JS, new ValueCallback<String>() {
                    @Override public void onReceiveValue(String value) {
                        handleQrResult(value);
                    }
                });
                // 截图裁剪兜底：接口与 DOM 提取 6 秒还没拿到，就截弹窗二维码区域
                long nowMs = System.currentTimeMillis();
                if (!qrFound && nowMs - qrStartMs > 4000 && nowMs - lastCropMs > 2000) {
                    lastCropMs = nowMs;
                    webView.evaluateJavascript(QR_RECT_JS, new ValueCallback<String>() {
                        @Override public void onReceiveValue(String value) {
                            handleQrRect(value);
                        }
                    });
                }
                mainHandler.postDelayed(this, qrFound ? QR_REFRESH_POLL_MS : QR_POLL_MS);
            }
        };
        mainHandler.postDelayed(qrPoller, 600);
    }

    private void stopQrPolling() {
        if (qrPoller != null) {
            mainHandler.removeCallbacks(qrPoller);
            qrPoller = null;
        }
    }

    private void handleQrResult(String value) {
        if (container == null || value == null) return;
        douyinClickPending = false;
        String result;
        try {
            Object parsed = new JSONTokener(value).nextValue();
            result = parsed == null ? "" : String.valueOf(parsed);
        } catch (Exception e) {
            return;
        }
        if (result.startsWith("POPUP|")) {
            if (isDouyin()) {
                if (!popupLogged) {
                    popupLogged = true;
                    logDiag("弹窗:扫码登录弹窗已出现，静等二维码加载");
                }
            }
            return;
        }
        if (result.startsWith("FOUND|")) {
            if (isDouyin() && !popupLogged) {
                popupLogged = true;
                logDiag("弹窗:扫码登录弹窗已出现，静等二维码加载");
            }
            String data = result.substring("FOUND|".length());
            if (data.length() == 0 || data.equals(qrDataKey)
                    || data.equals(rejectedQrKey)) return;
            qrDataKey = data;
            if (data.startsWith("data:")) {
                int comma = data.indexOf(',');
                if (comma < 0) return;
                try {
                    byte[] bytes = Base64.decode(data.substring(comma + 1), Base64.DEFAULT);
                    Bitmap bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                    if (bmp != null) showQr(bmp);
                } catch (Exception ignored) { }
            } else if (data.startsWith("http")) {
                downloadQr(data);
            }
        } else if (result.startsWith("CLICKED|")) {
            if (isDouyin()) {
                douyinClickCount++;
                douyinLastClickMs = System.currentTimeMillis();
                logDiag("页面:已点第" + douyinClickCount + "次「登录」，等弹窗出现"
                        + (douyinClickCount < 3 ? "（5秒没弹窗再补点）" : "（已达3次，不再点）"));
            } else {
                logDiag("页面:已自动点击「" + result.substring(8) + "」");
            }
            if (!qrFound && statusView != null) {
                statusView.setText("正在生成二维码…");
            }
        }
    }

    private void downloadQr(final String url) {
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
                    conn.setConnectTimeout(10000);
                    conn.setReadTimeout(10000);
                    conn.setRequestProperty("User-Agent", DESKTOP_UA);
                    conn.setRequestProperty("Referer", pageUrl);
                    String cookie = CookieManager.getInstance().getCookie(url);
                    if (cookie != null) conn.setRequestProperty("Cookie", cookie);
                    InputStream in = conn.getInputStream();
                    ByteArrayOutputStream bos = new ByteArrayOutputStream();
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                    in.close();
                    byte[] bytes = bos.toByteArray();
                    final Bitmap bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                    if (bmp == null) return;
                    mainHandler.post(new Runnable() {
                        @Override public void run() {
                            if (container != null && url.equals(qrDataKey)) showQr(bmp);
                        }
                    });
                } catch (Exception ignored) { }
            }
        }).start();
    }

    private void showQr(Bitmap bmp) {
        if (!looksLikeQr(bmp)) {
            logDiag("提取:图片不像二维码（可能是加载中占位图），继续等");
            rejectedQrKey = qrDataKey;
            qrDataKey = "";
            return;
        }
        if (!qrFound) {
            logDiag("二维码:已出现并显示 " + bmp.getWidth() + "x" + bmp.getHeight());
            if (visualMode) {
                Toast.makeText(activity, "二维码已提取，点「返回卡片」保存到相册",
                        Toast.LENGTH_LONG).show();
            }
        }
        qrBitmap = bmp;
        qrFound = true;
        if (qrImageView != null) {
            qrImageView.setImageBitmap(bmp);
            qrImageView.setVisibility(View.VISIBLE);
        }
        if (progressBar != null) progressBar.setVisibility(View.GONE);
        if (saveButton != null) saveButton.setEnabled(true);
        if (fallbackButton != null) fallbackButton.setVisibility(View.GONE);
        if (verifyPending && isDouyin()) {
            // 双重验证刷脸二维码已同步提取回卡片：不用停在可视页，
            // 保存到相册去抖音扫一扫选图刷脸，完事切回点「我已登录」。
            boolean firstFace = !faceQrShown;
            faceQrShown = true;
            if (statusView != null) {
                statusView.setText("双重验证：刷脸二维码已提取到卡片。保存后去抖音扫一扫选相册图刷脸，验证完切回点「我已登录」。");
            }
            if (firstFace) {
                logDiag("登录确认:刷脸二维码已同步提取回卡片，可保存扫码刷脸");
                if (visualMode) setVisualMode(false);
                Toast.makeText(activity,
                        "刷脸二维码已提取到卡片，保存后去抖音扫一扫选图刷脸",
                        Toast.LENGTH_LONG).show();
            }
            return;
        }
        if (statusView != null) {
            statusView.setText(wasLoggedIn
                    ? "扫码确认后切回拾袋即可。"
                    : "二维码好了，保存后去" + appName + "扫一扫选相册图。");
        }
    }

    private void refreshQr() {
        qrFound = false;
        qrBitmap = null;
        qrDataKey = "";
        rejectedQrKey = "";
        if (qrImageView != null) {
            qrImageView.setImageBitmap(null);
            qrImageView.setVisibility(View.GONE);
        }
        if (progressBar != null) progressBar.setVisibility(View.VISIBLE);
        if (saveButton != null) saveButton.setEnabled(false);
        if (fallbackButton != null) fallbackButton.setVisibility(View.GONE);
        if (statusView != null) statusView.setText("正在生成二维码…");
        qrDeadline = System.currentTimeMillis() + QR_TIMEOUT_MS;
        apiInjected = false;
        mobileUaTried = false;
        douyinPageOpened = false;
        douyinPageOpenedMs = 0;
        douyinClickCount = 0;
        douyinLastClickMs = 0;
        douyinClickPending = false;
        popupLogged = false;
        cropFailLogged = false;
        overseasAreaCode = "";
        lastLoginState = "";
        verifyWarnedKey = "";
        pageLoggedConfirmed = false;
        faceOptionClicked = false;
        faceOptionWarned = false;
        verifyPending = false;
        faceQrShown = false;
        qrStartMs = System.currentTimeMillis();
        lastCropMs = 0;
        logDiag("刷新:桌面UA重新加载" + (isDouyin() ? "jingxuan页，页面稳了再点登录、没弹窗补点" : ""));
        if (webView != null) {
            webView.getSettings().setUserAgentString(DESKTOP_UA);
            webView.loadUrl(pageUrl);
        }
        startQrPolling();
    }

    /** 可视诊断开关：开=WebView 前台全屏可见可点+顶部日志条；关=回二维码卡片。 */
    private void setVisualMode(boolean on) {
        if (container == null || webView == null || panel == null) return;
        visualMode = on;
        panel.setVisibility(on ? View.GONE : View.VISIBLE);
        if (visualBar != null) visualBar.setVisibility(on ? View.VISIBLE : View.GONE);
        // Via 浏览器式宽版：桌面布局 + 双指自由放大缩小 + 页面可点可操作
        webView.setClickable(on);
        webView.setFocusable(on);
        webView.setFocusableInTouchMode(on);
        if (on) webView.requestFocus();
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) webView.getLayoutParams();
        lp.topMargin = on ? dp(diagVisible ? 150 : 64) : 0;
        webView.setLayoutParams(lp);
        if (on) {
            updateVisualLog();
            logDiag("可视诊断:已切到后台页面实况，页面可自己点；看它停在哪一步");
            Toast.makeText(activity, "这是后台页面实况，可自己点右上角「登录」",
                    Toast.LENGTH_LONG).show();
        } else {
            logDiag("可视诊断:已返回二维码卡片");
        }
    }

    /** 诊断日志显隐：卡片日志区 + 可视模式日志条一起，默认隐藏。 */
    private void setDiagVisible(boolean on) {
        diagVisible = on;
        if (diagSection != null) diagSection.setVisibility(on ? View.VISIBLE : View.GONE);
        if (visualLogView != null) visualLogView.setVisibility(on ? View.VISIBLE : View.GONE);
        if (visualBar != null) {
            FrameLayout.LayoutParams vbp = (FrameLayout.LayoutParams) visualBar.getLayoutParams();
            if (vbp != null) { vbp.height = dp(on ? 150 : 64); visualBar.setLayoutParams(vbp); }
        }
        if (visualMode && webView != null) {
            FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) webView.getLayoutParams();
            lp.topMargin = dp(on ? 150 : 64);
            webView.setLayoutParams(lp);
        }
        Toast.makeText(activity, on ? "诊断日志已显示，再连点标题 5 下隐藏" : "诊断日志已隐藏",
                Toast.LENGTH_SHORT).show();
    }

    /** 关闭=关整个登录界面，未完成要重新登录；先确认防误触。返回卡片不走这里。 */
    private void confirmClose() {
        if (container == null) return;
        new AlertDialog.Builder(activity)
                .setTitle("关闭" + appName + "登录？")
                .setMessage("「关闭」会关掉整个登录界面。还没登录完成的话，之后要重新扫码登录一遍。只是想回二维码卡片，请点「返回卡片」。")
                .setNegativeButton("继续登录", null)
                .setPositiveButton("确认关闭", new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface d, int w) { finish(false); }
                })
                .show();
    }

    private void updateVisualLog() {
        if (visualLogView == null) return;
        String all = diagLog.toString();
        String[] lines = all.split("\n");
        StringBuilder sb = new StringBuilder();
        for (int i = Math.max(0, lines.length - 6); i < lines.length; i++) {
            if (sb.length() > 0) sb.append("\n");
            sb.append(lines[i]);
        }
        visualLogView.setText(sb.toString());
    }

    private void handlePageState(String value) {
        if (container == null || value == null) return;
        String result;
        try {
            Object parsed = new JSONTokener(value).nextValue();
            result = parsed == null ? "" : String.valueOf(parsed);
        } catch (Exception e) { return; }
        if (!result.startsWith("PAGE|") || result.equals(lastPageState)) return;
        lastPageState = result;
        String[] f = result.split("\\|", -1);
        if (f.length < 6) return;
        String dialog = f.length > 6 ? f[6] : "0";
        String area = f.length > 7 ? f[7] : "";
        String layoutW = f.length > 8 ? f[8] : "";
        String dialogW = f.length > 9 ? f[9] : "";
        String env = f.length > 10 ? f[10] : "";
        logDiag("页面实况:加载=" + f[1]
                + " 登录按钮=" + ("1".equals(f[2]) ? "有" : "无")
                + " 扫码弹窗=" + ("1".equals(f[3]) ? "有" : "无")
                + " 登录弹窗=" + ("1".equals(dialog) ? "有" : "无")
                + " 地区区号=" + (area.length() > 0 ? area : "未显示")
                + " 布局宽=" + layoutW
                + ("1".equals(dialog) ? " 弹窗宽=" + dialogW : "")
                + " 方形图候选=" + f[4] + " 路径=" + f[5]
                + (env.length() > 0 ? " 环境=" + env : ""));
        // 窄屏诊断：+86 正常但布局宽还是手机窄屏 = 桌面 viewport 没生效，
        // 抖音只给无扫码区的窄版弹窗（布局宽应为 1280）
        if (isDouyin() && "1".equals(dialog) && !"1".equals(f[3])
                && "+86".equals(area) && layoutW.length() > 0) {
            try {
                if (Integer.parseInt(layoutW) < 700) {
                    logDiag("布局检测:实际布局宽只有 " + layoutW
                            + "（手机窄屏），抖音按窄屏给无扫码弹窗；桌面布局应为 1280");
                }
            } catch (Exception ignored) { }
        }
        // 地区检测：登录弹窗已出、没有扫码区、区号非 +86
        // = 当前 IP 在国外（VPN），抖音只给海外版验证码/密码登录，不给扫码二维码。
        if (isDouyin() && !qrFound && "1".equals(dialog) && !"1".equals(f[3])
                && area.length() > 0 && !"+86".equals(area)
                && !area.equals(overseasAreaCode)) {
            overseasAreaCode = area;
            logDiag("地区检测:当前网络在国外（区号" + area
                    + "），抖音不给扫码二维码，请关掉 VPN 后点刷新");
            if (statusView != null) {
                statusView.setText("当前网络在国外（区号" + area
                        + "），抖音不给扫码二维码，请关掉 VPN 后点刷新");
            }
            if (progressBar != null) progressBar.setVisibility(View.GONE);
            if (fallbackButton != null) fallbackButton.setVisibility(View.VISIBLE);
            if (visualMode) {
                Toast.makeText(activity,
                        "当前网络在国外（区号" + area + "），请关掉 VPN 后点刷新",
                        Toast.LENGTH_LONG).show();
            }
        }
    }

    private void openFallback() {
        Runnable fb = fallback;
        finish(false);
        if (fb != null) fb.run();
    }


    // ---------- 微博：页面内直连二维码接口 ----------
    // 抖音不走这里：接口直连缺页面签名会被风控 4031，用户要求只点一次
    // 登录静等页面自己出码。微博接口可用，页面加载完成即注入：
    // sso/v2/qrcode/image 返回图片地址 + qrid，再轮询 qrcode/check，成功后
    // 请求 alt 跨域地址把登录 Cookie 落进本机 WebView。状态写到
    // window.__shidaiQrApi，原生层轮询读取，用户全程不见网页。
    private void injectApiRoute(WebView view) {
        if (apiInjected || container == null || isDouyin()) return;
        apiInjected = true;
        view.evaluateJavascript(WEIBO_API_JS, null);
    }

    private void handleApiState(String value) {
        if (container == null || value == null) return;
        String result;
        try {
            Object parsed = new JSONTokener(value).nextValue();
            result = parsed == null ? "" : String.valueOf(parsed);
        } catch (Exception e) {
            return;
        }
        if (result.startsWith("FOUND|")) {
            handleQrResult("\"" + result.replace("\\", "\\\\").replace("\"", "\\\"") + "\"");
        } else if (result.startsWith("STATUS|scanned")) {
            if (statusView != null) statusView.setText("已扫码，在" + appName + "里确认登录。");
        } else if (result.startsWith("STATUS|verify")) {
            if (statusView != null) {
                statusView.setText(appName + "要求身份验证，点刷新重扫，或改用网页登录完成验证。");
            }
            if (fallbackButton != null) fallbackButton.setVisibility(View.VISIBLE);
        } else if (result.startsWith("STATUS|expired")) {
            if (statusView != null) statusView.setText("二维码过期了，正在换一张新的…");
            qrFound = false;
            qrDataKey = "";
            if (saveButton != null) saveButton.setEnabled(false);
        }
    }

    // ---------- 路线三：截图裁剪弹窗二维码区域（兜底） ----------
    private void handleQrRect(String value) {
        if (container == null || webView == null || (qrFound && !(verifyPending && !faceQrShown)) || value == null) return;
        String result;
        try {
            Object parsed = new JSONTokener(value).nextValue();
            result = parsed == null ? "" : String.valueOf(parsed);
        } catch (Exception e) {
            return;
        }
        if (!result.startsWith("RECT|")) {
            if (isDouyin()) {
                if (!cropFailLogged) {
                    cropFailLogged = true;
                    logDiag("截图:弹窗二维码区域还没定位到，继续静等页面加载");
                }
            } else {
                logDiag("截图:没定位到弹窗二维码区域");
            }
            return;
        }
        logDiag("截图:定位到二维码区域，裁剪中");
        String[] parts = result.split("\\|");
        if (parts.length < 7) return;
        try {
            double x = Double.parseDouble(parts[1]);
            double y = Double.parseDouble(parts[2]);
            double w = Double.parseDouble(parts[3]);
            double h = Double.parseDouble(parts[4]);
            double innerW = Double.parseDouble(parts[5]);
            if (innerW <= 0 || webView.getWidth() <= 0 || webView.getHeight() <= 0) return;
            double scale = webView.getWidth() / innerW;
            Bitmap full = Bitmap.createBitmap(webView.getWidth(), webView.getHeight(),
                    Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(full);
            webView.draw(canvas);
            int pad = (int) (w * scale * 0.06);
            int cx = Math.max(0, (int) (x * scale) - pad);
            int cy = Math.max(0, (int) (y * scale) - pad);
            int cw = Math.min(full.getWidth() - cx, (int) (w * scale) + pad * 2);
            int ch = Math.min(full.getHeight() - cy, (int) (h * scale) + pad * 2);
            if (cw < 80 || ch < 80) { full.recycle(); return; }
            Bitmap crop = Bitmap.createBitmap(full, cx, cy, cw, ch);
            full.recycle();
            if (!looksLikeQr(crop)) { logDiag("截图:裁剪图不像二维码，已丢弃"); crop.recycle(); return; }
            logDiag("截图:裁剪成功");
            qrDataKey = "crop:" + System.currentTimeMillis();
            showQr(crop);
        } catch (Exception ignored) { }
    }

    /** 粗验裁剪图不像空白/纯色：采样像素明暗两类都要够多。 */
    static boolean looksLikeQr(Bitmap bmp) {
        int dark = 0, light = 0, total = 0;
        int stepX = Math.max(1, bmp.getWidth() / 40);
        int stepY = Math.max(1, bmp.getHeight() / 40);
        for (int yy = 0; yy < bmp.getHeight(); yy += stepY) {
            for (int xx = 0; xx < bmp.getWidth(); xx += stepX) {
                int c = bmp.getPixel(xx, yy);
                int lum = (Color.red(c) * 3 + Color.green(c) * 6 + Color.blue(c)) / 10;
                if (lum < 90) dark++;
                else if (lum > 180) light++;
                total++;
            }
        }
        return total > 0 && dark > total * 0.08 && light > total * 0.25;
    }

    // ---------- 诊断日志 ----------
    private static String hostPath(String url) {
        if (url == null) return "";
        try {
            java.net.URI u = new java.net.URI(url);
            return u.getHost() + (u.getPath() == null ? "" : u.getPath());
        } catch (Exception e) { return url.length() > 60 ? url.substring(0, 60) : url; }
    }

    private void logDiag(String line) {
        if (line == null || line.length() == 0) return;
        long sec = Math.max(0, (System.currentTimeMillis() - qrStartMs) / 1000);
        String entry = "[" + sec + "s] " + line;
        if (diagLog.indexOf(entry) >= 0) return;
        if (diagLog.length() > 0) diagLog.append("\n");
        diagLog.append(entry);
        if (diagView != null) diagView.setText(diagLog.toString());
        updateVisualLog();
    }

    private void handleDiag(String value) {
        if (container == null || value == null) return;
        String result;
        try {
            Object parsed = new JSONTokener(value).nextValue();
            result = parsed == null ? "" : String.valueOf(parsed);
        } catch (Exception e) { return; }
        if (result.equals(lastDiag)) return;
        lastDiag = result;
        String[] lines = result.split("\n");
        for (String line : lines) {
            if (line.startsWith("页面:") && line.contains("readyState")) continue;
            logDiag(line);
        }
    }

    // ---------- 登录状态检测 ----------
    private void startLoginPolling() {
        stopLoginPolling();
        loginPoller = new Runnable() {
            @Override public void run() {
                if (container == null) return;
                CookieManager.getInstance().flush();
                boolean now = checker != null && checker.isLoggedIn();
                if (now && !wasLoggedIn) {
                    logDiag("登录确认:检测到登录态 Cookie，保存并关闭");
                    finish(true);
                    return;
                }
                // 扫码后自动轮询页面状态：人脸/风险验证、已扫码待确认、页面已登录
                if (qrFound && webView != null) {
                    webView.evaluateJavascript(LOGIN_STATE_JS,
                            new ValueCallback<String>() {
                                @Override public void onReceiveValue(String value) {
                                    handleLoginState(value, false);
                                }
                            });
                }
                mainHandler.postDelayed(this, 2000);
            }
        };
        mainHandler.postDelayed(loginPoller, 2000);
    }

    /** 「我已登录」：查 Cookie 登录态 + 页面状态（头像/登录按钮/验证文案）。 */
    private void checkLoginNow(final boolean manual) {
        if (container == null) return;
        CookieManager.getInstance().flush();
        if (checker != null && checker.isLoggedIn()) {
            logDiag("登录确认:手动检查检测到登录态 Cookie，保存并关闭");
            finish(true);
            return;
        }
        if (manual && statusView != null) statusView.setText("正在检查登录状态…");
        if (webView == null) return;
        webView.evaluateJavascript(LOGIN_STATE_JS, new ValueCallback<String>() {
            @Override public void onReceiveValue(String value) {
                handleLoginState(value, manual);
            }
        });
    }

    private void handleLoginState(String value, boolean manual) {
        if (container == null || value == null) return;
        String result;
        try {
            Object parsed = new JSONTokener(value).nextValue();
            result = parsed == null ? "" : String.valueOf(parsed);
        } catch (Exception e) { return; }
        if (!result.startsWith("STATE|")) return;
        CookieManager.getInstance().flush();
        if (checker != null && checker.isLoggedIn() && !wasLoggedIn) {
            logDiag("登录确认:检测到登录态 Cookie，保存并关闭");
            finish(true);
            return;
        }
        String[] f = result.split("\\|", -1);
        if (f.length < 2) return;
        String kind = f[1];
        String detail = f.length > 2 ? f[2] : "";
        if ("verify".equals(kind)) {
            verifyPending = true;
            // 刷脸二维码同步提取回卡片：放宽出码等待，轮询继续找新二维码
            qrDeadline = Math.max(qrDeadline, System.currentTimeMillis() + QR_TIMEOUT_MS);
            String msg = appName + "要求" + detail + "：已自动选「手机刷脸验证」，"
                    + "刷脸二维码会同步提取回卡片，保存后去抖音扫一扫选图刷脸；"
                    + "验证完切回点「我已登录」确认保存。";
            if (!detail.equals(verifyWarnedKey)) {
                verifyWarnedKey = detail;
                logDiag("登录确认:检测到验证要求「" + detail + "」，自动切可视页面选手机刷脸验证");
                Toast.makeText(activity, msg, Toast.LENGTH_LONG).show();
            } else if (manual) {
                Toast.makeText(activity, msg, Toast.LENGTH_LONG).show();
            }
            if (statusView != null) statusView.setText(msg);
            if (fallbackButton != null) {
                fallbackButton.setText("去网页登录完成验证");
                fallbackButton.setVisibility(View.VISIBLE);
            }
            // 扫码后网页弹登录双重验证/风险验证弹窗：自动切到可视页面让他操作，
            // 自动点「手机刷脸验证」（优先）或人脸认证选项，之后由他本人完成。
            // 只点一次，避免轮询反复点击把验证流程点乱。
            if (!visualMode) {
                setVisualMode(true);
                logDiag("登录确认:已自动切到可视页面，自动选手机刷脸验证，请本人完成刷脸");
            }
            if (webView != null && !faceOptionClicked) {
                webView.evaluateJavascript(FACE_CLICK_JS, new ValueCallback<String>() {
                    @Override public void onReceiveValue(String value) {
                        String r;
                        try {
                            Object parsed = new JSONTokener(value).nextValue();
                            r = parsed == null ? "" : String.valueOf(parsed);
                        } catch (Exception e) { return; }
                        if (r.startsWith("CLICKED|")) {
                            faceOptionClicked = true;
                            logDiag("登录确认:已自动点「" + r.substring(8)
                                    + "」，请本人对着手机完成刷脸验证");
                            Toast.makeText(activity,
                                    "已选手机刷脸验证，请本人完成刷脸，完成后点返回卡片再点「我已登录」",
                                    Toast.LENGTH_LONG).show();
                        } else if (!faceOptionWarned) {
                            faceOptionWarned = true;
                            logDiag("登录确认:没找到可自动点的刷脸选项，请在页面里自己选「手机刷脸验证」");
                            Toast.makeText(activity,
                                    "请在页面里选「手机刷脸验证」，本人完成刷脸",
                                    Toast.LENGTH_LONG).show();
                        }
                    }
                });
            }
            lastLoginState = result;
            return;
        }
        if ("logged".equals(kind)) {
            // 页面已是登录态（头像在/登录按钮消失）但 Cookie 检测还没跟上：
            // 刷新页面让登录态落稳，轮询/手动再查；仍查不到也按已登录关闭，
            // 登录态在 WebView Cookie 存储里，评论抓取同存储可用。
            if (!pageLoggedConfirmed) {
                pageLoggedConfirmed = true;
                logDiag("登录确认:页面已是登录态（" + detail + "），刷新页面确认 Cookie");
                if (statusView != null) statusView.setText("页面已登录，正在确认登录态…");
                if (webView != null) webView.reload();
                mainHandler.postDelayed(new Runnable() {
                    @Override public void run() { checkLoginNow(false); }
                }, 3000);
            } else {
                logDiag("登录确认:页面已登录，保存登录态并关闭");
                finish(true);
            }
            lastLoginState = result;
            return;
        }
        if ("scanned".equals(kind)) {
            if (!result.equals(lastLoginState)) {
                logDiag("登录确认:已扫码（" + detail + "），等在" + appName + "里确认/验证");
            }
            if (statusView != null) {
                statusView.setText("已扫码，请在" + appName
                        + "里确认登录；若弹出人脸/安全验证，先完成验证，再切回拾袋。");
            }
            lastLoginState = result;
            return;
        }
        // waiting
        if (manual) {
            String msg = "还没检测到登录（" + detail + "）。若已扫码，看看"
                    + appName + "里有没有人脸/安全验证要完成，完成后切回再点「我已登录」；"
                    + "二维码可能已过期，可点刷新重扫。";
            logDiag("登录确认:手动检查未登录 " + detail);
            if (statusView != null) statusView.setText(msg);
            Toast.makeText(activity, "还没检测到登录，看卡片提示", Toast.LENGTH_LONG).show();
            if (fallbackButton != null) {
                fallbackButton.setText("改用网页登录");
                fallbackButton.setVisibility(View.VISIBLE);
            }
        }
        lastLoginState = result;
    }

    private void stopLoginPolling() {
        if (loginPoller != null) {
            mainHandler.removeCallbacks(loginPoller);
            loginPoller = null;
        }
    }

    /** 把二维码图本身（加白边）存到相册 Pictures/拾袋。 */
    private void saveQrToAlbum() {
        if (qrBitmap == null) {
            Toast.makeText(activity, "二维码还没出来，等一下再保存", Toast.LENGTH_SHORT).show();
            return;
        }
        try {
            int pad = Math.max(24, qrBitmap.getWidth() / 8);
            Bitmap outBmp = Bitmap.createBitmap(
                    qrBitmap.getWidth() + pad * 2, qrBitmap.getHeight() + pad * 2,
                    Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(outBmp);
            canvas.drawColor(Color.WHITE);
            canvas.drawBitmap(qrBitmap, pad, pad, null);
            String name = "shidai-qr-" + System.currentTimeMillis() + ".png";
            OutputStream out;
            Uri uri = null;
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
                v.put(MediaStore.MediaColumns.MIME_TYPE, "image/png");
                v.put(MediaStore.MediaColumns.RELATIVE_PATH,
                        Environment.DIRECTORY_PICTURES + "/拾袋");
                v.put(MediaStore.MediaColumns.IS_PENDING, 1);
                uri = activity.getContentResolver().insert(
                        MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
                if (uri == null) throw new Exception("无法在相册创建图片");
                out = activity.getContentResolver().openOutputStream(uri);
            } else {
                File dir = new File(Environment.getExternalStoragePublicDirectory(
                        Environment.DIRECTORY_PICTURES), "拾袋");
                if (!dir.exists()) dir.mkdirs();
                out = new FileOutputStream(new File(dir, name));
            }
            if (out == null) throw new Exception("无法打开相册文件");
            outBmp.compress(Bitmap.CompressFormat.PNG, 100, out);
            out.flush();
            out.close();
            outBmp.recycle();
            if (uri != null && Build.VERSION.SDK_INT >= 29) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.MediaColumns.IS_PENDING, 0);
                activity.getContentResolver().update(uri, v, null, null);
            }
            Toast.makeText(activity,
                    "二维码已存到相册，去" + appName + "扫一扫从相册选图确认",
                    Toast.LENGTH_LONG).show();
            if (statusView != null) {
                statusView.setText("已保存。去" + appName + "扫一扫选相册图确认，再切回拾袋。");
            }
        } catch (Exception e) {
            Toast.makeText(activity, "保存二维码失败：" + e.getMessage(),
                    Toast.LENGTH_LONG).show();
        }
    }

    private void finish(boolean checkDone) {
        stopQrPolling();
        stopLoginPolling();
        CookieManager.getInstance().flush();
        boolean loggedIn = checker != null && checker.isLoggedIn();
        if (container != null) {
            root.removeView(container);
            container = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        statusView = null;
        qrImageView = null;
        progressBar = null;
        saveButton = null;
        fallbackButton = null;
        loggedButton = null;
        diagView = null;
        diagSection = null;
        panel = null;
        visualBar = null;
        visualLogView = null;
        visualMode = false;
        qrBitmap = null;
        if (checkDone) {
            Toast.makeText(activity,
                    (loggedIn || pageLoggedConfirmed) ? appName + "登录成功，登录态已保存" : "还没检测到登录，扫码确认后再回来看看",
                    Toast.LENGTH_SHORT).show();
        }
        Done d = done;
        done = null;
        checker = null;
        fallback = null;
        // 持久修复：页面已确认登录（头像在）也算登录成功触发保存，
        // 此前只认 Cookie 判定，页面登录了却没保存登录态。
        if (d != null) d.onDone(loggedIn || pageLoggedConfirmed);
    }

    public boolean handleBack() {
        if (container != null) {
            if (visualMode) { setVisualMode(false); return true; }
            confirmClose();
            return true;
        }
        return false;
    }

    public void destroy() {
        stopQrPolling();
        stopLoginPolling();
        if (container != null) {
            root.removeView(container);
            container = null;
        }
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        statusView = null;
        qrImageView = null;
        progressBar = null;
        saveButton = null;
        fallbackButton = null;
        loggedButton = null;
        diagView = null;
        diagSection = null;
        panel = null;
        visualBar = null;
        visualLogView = null;
        visualMode = false;
        qrBitmap = null;
        done = null;
        checker = null;
        fallback = null;
    }
}
