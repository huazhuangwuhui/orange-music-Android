/* 橙汁音乐 · 移动端独立界面逻辑
 * 只走本地引擎的 /api/*，与桌面端共用同一套后端。
 * 状态持久化到 localStorage：Activity 重建/页面重载后恢复播放，根治 P0。 */
'use strict';
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const audio = $('#audio');

/* ---------- 常量与工具 ---------- */
const COVER_PH = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#ffc061'/><stop offset='.5' stop-color='#ff8a3d'/><stop offset='1' stop-color='#f4681c'/></linearGradient></defs><rect width='240' height='240' fill='#2a211b'/><circle cx='120' cy='126' r='66' fill='url(#g)'/><ellipse cx='96' cy='98' rx='20' ry='12' fill='#fff' opacity='.3' transform='rotate(-34 96 98)'/><path d='M121 62c6-26 32-38 55-32-3 26-26 46-55 41z' fill='#4fb763'/></svg>");
document.addEventListener('error', e => {
  const el = e.target;
  if (el && el.tagName === 'IMG' && el.src !== COVER_PH) {
    el.src = COVER_PH;
    queueMicrotask(() => { el.style.opacity = '1'; el.style.visibility = 'visible'; el.style.display = ''; });
  }
}, true);

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function ico(name) { return '<svg class="ico"><use href="#i-' + name + '"/></svg>'; }
function pic(u) {
  const s = String(u || '');
  if (!s) return COVER_PH;
  return /hdslb\.com|bilivideo\.com|music\.126\.net|gtimg\.cn|qqmusic\.qq\.com|qlogo\.cn|y\.qq\.com/i.test(s)
    ? '/img?url=' + encodeURIComponent(s) : s;
}
function secStr(s) { s = Math.max(0, Math.floor(Number(s) || 0)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }

/* ---------- 封面取色（氛围光）----------
 * 玻璃 UI 的关键是"底下有东西可透"。这里从封面缩略图取两个主色，
 * 写进 CSS 变量 --tint-1/--tint-2，驱动全局氛围光、播放页背景和进度条。
 * 取色在 canvas 上做，跨域图会抛 SecurityError —— 封面都走 /img 代理，
 * 但还是 try/catch 兜底，失败就保持默认的橘色。 */
let lastTintSrc = '';
function applyTint(r1, g1, b1, r2, g2, b2) {
  const root = document.documentElement.style;
  root.setProperty('--tint-1', r1 + ', ' + g1 + ', ' + b1);
  root.setProperty('--tint-2', r2 + ', ' + g2 + ', ' + b2);
}
function boost(rgb, k) {
  // 提亮并保证不会灰成一团：把过暗的色往亮处推
  return rgb.map(v => Math.min(255, Math.max(38, Math.round(v * k + 18))));
}
function hsl2rgb(h, s, l) {
  h = ((h % 360) + 360) % 360 / 360;
  const q = l < .5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = t => {
    t = (t + 1) % 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [Math.round(f(h + 1 / 3) * 255), Math.round(f(h) * 255), Math.round(f(h - 1 / 3) * 255)];
}
function extractTint(url) {
  // ⚠️ 封面走的是同源相对路径 /img?url=...，不能只认 http/data 前缀。
  if (!url || url === lastTintSrc || /^data:image\/svg/i.test(url)) return;
  lastTintSrc = url;
  const img = new Image();
  // 不设 crossOrigin：封面走同源 /img 代理，设了反而会被浏览器判成跨域而取色失败；
  // 万一真的跨域，getImageData 会抛 SecurityError，由下面的 catch 兜底。
  img.onload = () => {
    try {
      const N = 24;
      const cv = document.createElement('canvas');
      cv.width = N; cv.height = N;
      const ctx = cv.getContext('2d');
      ctx.drawImage(img, 0, 0, N, N);
      const data = ctx.getImageData(0, 0, N, N).data;

      // 按色相分桶，取「出现最多」和「最饱和」两个代表色
      const buckets = {};
      let bestSat = null, bestSatScore = -1;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
        if (a < 128) continue;
        const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
        const sat = mx === 0 ? 0 : (mx - mn) / mx;
        const lum = (r * 299 + g * 587 + b * 114) / 1000;
        if (lum < 18 || lum > 244) continue;            // 跳过死黑死白
        const key = (Math.round(r / 32) << 6) | (Math.round(g / 32) << 3) | Math.round(b / 32);
        const e = buckets[key] || (buckets[key] = { r: 0, g: 0, b: 0, n: 0, sat: 0 });
        e.r += r; e.g += g; e.b += b; e.n++; e.sat += sat;
        const score = sat * 1.4 + (1 - Math.abs(lum - 150) / 150) * 0.6;
        if (score > bestSatScore) { bestSatScore = score; bestSat = [r, g, b]; }
      }
      let dominant = null, maxN = -1;
      for (const k in buckets) {
        const e = buckets[k];
        // 数量为主、饱和度为辅，避免整张图都被背景色占满
        const score = e.n * (0.55 + e.sat / e.n * 1.6);
        if (score > maxN) { maxN = score; dominant = [e.r / e.n, e.g / e.n, e.b / e.n]; }
      }
      const c1 = boost(dominant || [255, 146, 69], 1.35);
      const c2 = boost(bestSat || [255, 92, 46], 1.15);
      // 氛围光需要「明亮饱和」的色，直接用量到的原始色会发灰发脏：
      // 转到 HSL 把亮度抬到 0.56、饱和度抬到 0.78，再回到 RGB。
      const vivid = (rgb, l, s) => {
        const mx = Math.max(...rgb), mn = Math.min(...rgb);
        const d = mx - mn;
        let h = 0;
        if (d) {
          if (mx === rgb[0]) h = ((rgb[1] - rgb[2]) / d) % 6;
          else if (mx === rgb[1]) h = (rgb[2] - rgb[0]) / d + 2;
          else h = (rgb[0] - rgb[1]) / d + 4;
          h *= 60;
        }
        return hsl2rgb(h, s, l);
      };
      const v1 = vivid(c1, .55, .82);
      const v2 = vivid(c2, .46, .9);
      applyTint(v1[0], v1[1], v1[2], v2[0], v2[1], v2[2]);
      // 播放页背景直接用封面图铺底
      const bg = $('#playerBg');
      if (bg) bg.style.backgroundImage = 'url("' + url.replace(/"/g, '\\"') + '")';
    } catch (e) {
      // 跨域或解码失败：用封面地址哈希出一个稳定色相兜底，至少每次换歌氛围会变
      let h = 0;
      for (let i = 0; i < url.length; i++) h = (h * 31 + url.charCodeAt(i)) >>> 0;
      const hue = h % 360;
      const [r1, g1, b1] = hsl2rgb(hue, .62, .58);
      const [r2, g2, b2] = hsl2rgb((hue + 32) % 360, .72, .46);
      applyTint(r1, g1, b1, r2, g2, b2);
      const bg = $('#playerBg');
      if (bg) bg.style.backgroundImage = 'url("' + url.replace(/"/g, '\\"') + '")';
    }
  };
  img.src = url;
}

function songSource(s) {
  if (!s) return 'bili';
  const o = String(s.originSource || s.source || '').toLowerCase();
  if (o === 'netease' || o === 'nc') return 'netease';
  if (o === 'qq') return 'qq';
  if (o === 'bili' || o === 'bilibili') return 'bili';
  const id = String(s.id || '');
  if (id.startsWith('nc-')) return 'netease';
  if (id.startsWith('qq-')) return 'qq';
  return 'bili';
}
const srcName = s => s === 'netease' ? '网易云' : (s === 'qq' ? 'QQ' : 'B站');

let toastTimer = null;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2000);
}
async function api(path, opts) {
  try { const r = await fetch(path, opts); return await r.json(); }
  catch (e) { toast('网络异常'); return { code: -1, message: e.message }; }
}

/* ---------- 状态 ---------- */
// 安卓端：手机扫自己屏幕上的码没有意义，登录默认引导到「登录窗口」（真实浏览器内核）
const IS_ANDROID = /Android/i.test(navigator.userAgent);
/* 存储层：localStorage 为主，**同时镜像一份到原生文件**。
 *
 * 为什么不能只靠 localStorage：
 * 安卓每次 adb install -r 升级（或清数据重装）都会重置 WebView 的 localStorage，
 * 用户装一次数据就没了——歌单、收藏、播放队列全丢。
 * 所以每次写入都往原生侧同步一份（window.czStore），启动时如果 localStorage 空了
 * 就从文件里读回来。原生侧不存在时（浏览器调试）自动降级，不影响。
 */
const store = {
  get(k, def) {
    try {
      const v = localStorage.getItem('cz_' + k);
      if (v != null) return JSON.parse(v);
    } catch (e) {}
    // localStorage 没有 → 尝试从原生文件备份读回
    try {
      const raw = window.czStore && window.czStore.read('cz_' + k);
      if (raw) {
        localStorage.setItem('cz_' + k, raw);      // 回填，后续读就走本地了
        return JSON.parse(raw);
      }
    } catch (e) {}
    return def;
  },
  set(k, v) {
    let raw = null;
    try { raw = JSON.stringify(v); localStorage.setItem('cz_' + k, raw); } catch (e) {}
    // 同步到原生文件（尽量写，失败不影响主流程）
    try { if (raw && window.czStore) window.czStore.write('cz_' + k, raw); } catch (e) {}
  }
};
let library = store.get('library', null) || { favorites: [], history: [], playlists: [], settings: {} };
let queue = store.get('queue', []);
let qIndex = store.get('qIndex', -1);
let current = store.get('current', null);
let mode = store.get('mode', 0);              // 0 顺序 1 单曲 2 随机
let lyricLines = [], lyricActive = -1, currentLyricSrc = '';
let searchSrc = 'qq', rankSrc = 'bili';   // 搜索默认 QQ 音乐（用户反馈指定）
let rankCache = [], recCache = [];
let searchResults = [], searchKeyword = '', searchReq = 0;
let lyricReq = 0, playReq = 0;
let playerOpen = false, seekDragging = false;
let backStack = [];
// 偏好设置：主题 + 推荐音源（对齐 PC 端 library.settings）
library.settings = Object.assign({ theme: 'dark', radioSource: ['bili', 'nc', 'qq'] }, library.settings || {});
if (!Array.isArray(library.settings.radioSource) || !library.settings.radioSource.length) library.settings.radioSource = ['bili', 'nc', 'qq'];
const LOGIN_SOURCES = [
  { k: 'nc',   name: '网易云', statusApi: '/api/nc/status' },
  { k: 'qq',   name: 'QQ音乐', statusApi: '/api/qq/status' },
  { k: 'bili', name: 'B站',    statusApi: '/api/status' }
];

const MODE_ICON = ['repeat', 'repeat1', 'shuffle'];

/* ---------- 持久化 ---------- */
function saveLibrary() { store.set('library', library); }
function saveQueue() { store.set('queue', queue); store.set('qIndex', qIndex); store.set('current', current); }
function isLiked(id) { return library.favorites.some(s => s.id === id); }
function toggleLike(song) {
  if (!song) return;
  const i = library.favorites.findIndex(s => s.id === song.id);
  if (i >= 0) { library.favorites.splice(i, 1); toast('已取消收藏'); }
  else { library.favorites.unshift({ ...song }); toast('已加入我喜欢的'); }
  saveLibrary(); refreshLikeUI(); renderListPage();
}
function addHistory(song) {
  if (!song) return;
  library.history = [song, ...library.history.filter(s => s.id !== song.id)].slice(0, 100);
  saveLibrary();
}

/* ============ 发现页 ============ */
let rankAll = [];          // 榜单全量数据
let rankOffset = 0;        // 换一批偏移
let rankLimit = 20;        // 当前展示条数（加载更多递增）
let recBatch = 0;          // 推荐换一批轮转计数
async function loadRank(src, keepOffset) {
  rankSrc = src;
  if (!keepOffset) { rankOffset = 0; rankLimit = 20; }
  const el = $('#rankList');
  el.innerHTML = '<div class="skeleton-row"></div><div class="skeleton-row"></div><div class="skeleton-row"></div>';
  let list = [];
  try {
    if (src === 'qq') { const r = await api('/api/qq/toplist?id=26&n=100'); list = (r && (r.list || r.songs)) || []; }
    else if (src === 'nc') { const r = await api('/api/nc/toplist?id=3778678'); list = (r && (r.list || r.songs)) || []; }
    else {
      const r = await api('/api/recommend');
      // 合并 popular + rank + newlist 并去重，凑出更长的榜单供换一批/加载更多
      const seen = new Set();
      list = [];
      for (const key of ['popular', 'rank', 'newlist']) {
        const arr = (r && r[key]) || [];
        for (const s of arr) { if (!seen.has(s.id)) { seen.add(s.id); list.push(s); } }
      }
    }
  } catch (e) {}
  if (rankSrc !== src) return;
  rankAll = list;
  applyRankOffset();
}
// 换一批：在全量榜单里换个起点截取，形成新的一批
function applyRankOffset() {
  if (!rankAll.length) { $('#rankList').innerHTML = '<div class="empty">暂时没有内容，稍后重试</div>'; $('#rankMore').style.display = 'none'; return; }
  const span = Math.min(rankLimit, rankAll.length);
  const maxStart = Math.max(0, rankAll.length - span);
  if (rankOffset > maxStart) rankOffset = 0;
  rankCache = rankAll.slice(rankOffset, rankOffset + span);
  renderRank(rankCache);
  $('#rankMore').style.display = (rankOffset + span < rankAll.length) ? '' : 'none';
}
function renderRank(list) {
  const el = $('#rankList');
  if (!list.length) { el.innerHTML = '<div class="empty">暂时没有内容，稍后重试</div>'; return; }
  el.innerHTML = list.map((s, i) => rankRow(s, i)).join('');
}
function rankNextBatch() {
  if (rankAll.length <= rankLimit) { toast('已经是全部内容了'); return; }
  const span = Math.min(rankLimit, rankAll.length);
  rankOffset = (rankOffset + span) % Math.max(1, rankAll.length - span + 1);
  if (rankOffset === 0) rankOffset = Math.min(span, Math.max(0, rankAll.length - span));
  applyRankOffset();
  toast('换了一批');
}
function rankRow(s, i) {
  const liked = isLiked(s.id);
  return '<div class="rank-row" data-play="' + esc(s.id) + '" data-i="' + i + '">' +
    '<div class="rank-idx">' + (i + 1) + '</div>' +
    '<div class="rank-thumb"><img src="' + esc(pic(s.pic)) + '" alt=""></div>' +
    '<div class="rank-info"><div class="rank-name">' + esc(s.title) + '</div><div class="rank-sub">' + esc(s.author || '') + ' · ' + srcName(songSource(s)) + '</div></div>' +
    '<button class="rank-like' + (liked ? ' liked' : '') + '" data-like="' + esc(s.id) + '">' + ico('heart') + '</button></div>';
}

async function loadRec(force) {
  const picked = (library.settings.radioSource && library.settings.radioSource.length) ? library.settings.radioSource : ['bili', 'nc', 'qq'];
  recBatch = (force ? recBatch + 1 : recBatch);
  const merged = [];
  const seen = new Set();
  // 按用户勾选的推荐音源取歌；多源时轮转起点，让"换一批"真的换到不同内容
  for (const src of picked) {
    let list = [];
    try {
      if (src === 'nc') { const r = await api('/api/nc/recommend'); list = (r && (r.list || r.songs)) || []; }
      else if (src === 'qq') { const r = await api('/api/qq/toplist?id=26&n=60'); list = (r && (r.list || r.songs)) || []; }
      else {
        const r = await api('/api/recommend');
        const seenB = new Set(); list = [];
        for (const key of ['popular', 'rank', 'newlist']) for (const s of ((r && r[key]) || [])) {
          if (!seenB.has(s.id)) { seenB.add(s.id); list.push(s); }
        }
      }
    } catch (e) {}
    if (list.length) {
      const off = (recBatch * 6) % list.length;
      const rotated = list.slice(off).concat(list.slice(0, off));
      for (const s of rotated) { if (!seen.has(s.id)) { seen.add(s.id); merged.push(s); } }
    }
  }
  if (!merged.length) {
    // 兜底：所有源都失败时用每日推荐缓存
    try {
      const r = await api('/api/library');
      if (r && r.dailyRec && r.dailyRec.list) recCache = r.dailyRec.list;
    } catch (e) {}
  } else recCache = merged;
  renderRec(recCache);
}
function renderRec(list) {
  const el = $('#recTrack');
  if (!list.length) { el.innerHTML = '<div class="empty">暂无推荐</div>'; return; }
  el.innerHTML = list.slice(0, 12).map((s, i) =>
    '<div class="rec-card" data-play="' + esc(s.id) + '" data-i="' + i + '" style="animation-delay:' + (i * 30) + 'ms">' +
      '<div class="rec-cover-wrap"><img src="' + esc(pic(s.pic)) + '" alt=""><span class="rec-badge">' + (i === 0 ? '每日推荐' : (i + 1)) + '</span><span class="rec-play">' + ico('play') + '</span></div>' +
      '<div class="rec-name">' + esc(s.title) + '</div><div class="rec-artist">' + esc(s.author || '') + '</div></div>').join('');
  // 首屏还没播放时，用第一张封面给全局氛围光定色，让玻璃一开始就有东西可透
  const seed = (current && current.pic) ? current.pic : (list[0] && list[0].pic);
  if (seed) extractTint(pic(seed));
}

/* ============ 搜索页 ============ */
/* 三种结果类型共用一套分页状态：
 *   song     → 歌曲列表（可直接播放）
 *   playlist → 歌单网格（点进去看歌单详情）
 *   artist   → 歌手列表（点进去看该歌手的热门歌曲）
 * 分页用后端 page 参数，触底"加载更多"追加。 */
let searchKind = 'song';
let searchPage = 1, searchHasMore = false, searchLoading = false;

function searchEndpoint(src, kind) {
  if (src === 'nc') return kind === 'song' ? '/api/nc/search' : (kind === 'playlist' ? '/api/nc/search-playlist' : '/api/nc/search-artist');
  if (src === 'qq') return kind === 'song' ? '/api/qq/search' : (kind === 'playlist' ? '/api/qq/search-playlist' : '/api/qq/search-artist');
  return '/api/search';   // B站只有歌曲搜索
}
// B 站没有歌单/歌手分类，切到 B 站时把分类栏整条隐藏
function syncSearchKindVisibility() {
  const w = $('#searchKind');
  if (w) w.style.display = (searchSrc === 'bili') ? 'none' : '';
}

async function doSearch(append) {
  const kw = searchKeyword.trim();
  if (!kw) return;
  if (searchLoading) return;
  if (!append) { searchResults = []; searchPage = 1; }

  const myReq = ++searchReq;
  searchLoading = true;
  const el = $('#searchList');
  if (!append) {
    el.innerHTML = '<div class="loading-tip">正在搜索…</div>';
    $('#searchMore').innerHTML = '';
    $('#hotWords').innerHTML = '';
  } else {
    $('#searchMore').innerHTML = '<div class="loading-tip" style="padding:14px">加载中…</div>';
  }

  const kind = (searchSrc === 'bili') ? 'song' : searchKind;
  const url = searchEndpoint(searchSrc, kind) +
    '?keyword=' + encodeURIComponent(kw) + '&page=' + searchPage;
  const r = await api(url);
  if (myReq !== searchReq) { searchLoading = false; return; }

  const list = (r && (r.list || r.songs)) || [];
  searchHasMore = !!(r && (r.hasMore || r.more)) || list.length >= 20;
  if (append) searchResults = searchResults.concat(list);
  else searchResults = list;
  searchLoading = false;
  renderSearch();
}

function renderSearch() {
  const el = $('#searchList');
  const kind = (searchSrc === 'bili') ? 'song' : searchKind;

  if (!searchResults.length) {
    el.innerHTML = '<div class="empty">没有找到相关' + (kind === 'song' ? '歌曲' : kind === 'playlist' ? '歌单' : '歌手') + '</div>';
    $('#searchMore').innerHTML = '';
    return;
  }

  if (kind === 'playlist') {
    el.className = 'pl-result-grid';
    el.innerHTML = searchResults.map((p, i) =>
      '<button class="pl-result" data-ncpl="' + esc(p.rawId || p.id) + '" data-src="' + searchSrc + '">' +
        '<div class="pl-result-cover"><img src="' + esc(pic(p.cover || p.pic)) + '" alt="">' +
          (p.count ? '<span class="cnt">' + p.count + ' 首</span>' : '') + '</div>' +
        '<div class="pl-result-info"><div class="pl-result-name">' + esc(p.name || p.title) + '</div>' +
        '<div class="pl-result-sub">' + esc(p.creator || p.author || '') + '</div></div></button>').join('');
  } else if (kind === 'artist') {
    el.className = 'result-list';
    el.innerHTML = searchResults.map((a, i) =>
      '<div class="ar-result" data-ar="' + esc(a.rawId || a.id) + '" data-src="' + searchSrc + '">' +
        '<div class="ar-avatar"><img src="' + esc(pic(a.cover || a.pic)) + '" alt=""></div>' +
        '<div class="ar-info"><div class="ar-name">' + esc(a.name || a.title) + '</div>' +
        '<div class="ar-sub">' + (a.songCount ? a.songCount + ' 首歌 · ' : '') + esc(a.alias || '') + '</div></div></div>').join('');
  } else {
    el.className = 'result-list';
    el.innerHTML = searchResults.map((s, i) => resultRow(s, i)).join('');
  }

  // 加载更多
  const more = $('#searchMore');
  if (searchHasMore && searchResults.length >= 20) {
    more.innerHTML = '<button id="searchMoreBtn">加载更多</button>';
    $('#searchMoreBtn').onclick = () => { searchPage++; doSearch(true); };
  } else more.innerHTML = '';
}

/* 打开远程歌单（网易云 / QQ 的榜单、搜索结果歌单都走这里） */
let remotePlSongs = [], remotePlTitle = '';
async function openRemotePlaylist(src, id) {
  const p = await api((src === 'nc' ? '/api/nc/playlist?id=' : '/api/qq/playlist?id=') + encodeURIComponent(id));
  const songs = (p && (p.list || p.songs)) || [];
  remotePlSongs = songs;
  remotePlTitle = (p && (p.name || p.title)) || '歌单';
  curPlaylistId = null;          // 远程歌单不可编辑
  $('#plTitle').textContent = remotePlTitle;
  renderRemotePlaylistPage(p, songs);
  showPage('playlist', true);
}
function renderRemotePlaylistPage(meta, songs) {
  const cover = pic((meta && (meta.cover || meta.pic)) || (songs[0] && songs[0].pic));
  $('#plHero').innerHTML =
    '<div class="pl-hero-card">' +
      '<div class="pl-hero-cover">' + (cover ? '<img src="' + esc(cover) + '" alt="">' : ico('list')) + '</div>' +
      '<div class="pl-hero-info">' +
        '<div class="pl-hero-name">' + esc(remotePlTitle) + '</div>' +
        '<div class="pl-hero-meta">' + songs.length + ' 首歌曲' + (meta && meta.creator ? ' · ' + esc(meta.creator) : '') + '</div>' +
        '<div class="pl-hero-acts">' +
          '<button class="pl-act primary" id="plPlayAll">播放全部</button>' +
          '<button class="pl-act" id="plShuffle">随机播放</button>' +
          '<button class="pl-act" id="plImport">导入我的歌单</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  $('#plSongs').innerHTML = songs.length ? songs.map((s, i) => resultRow(s, i)).join('') : '<div class="empty">这个歌单没有可播放的歌曲</div>';

  $('#plPlayAll').onclick = () => { if (songs.length) playSong(songs[0], songs.slice(), 0); else toast('歌单是空的'); };
  $('#plShuffle').onclick = () => {
    if (!songs.length) { toast('歌单是空的'); return; }
    mode = 2; $('#btnMode').innerHTML = ico(MODE_ICON[mode]); $('#btnMode').classList.add('active'); store.set('mode', mode);
    const i = Math.floor(Math.random() * songs.length);
    playSong(songs[i], songs.slice(), i);
  };
  $('#plImport').onclick = async () => {
    if (!songs.length) { toast('歌单是空的'); return; }
    const name = await askText({ title: '导入为我的歌单', value: remotePlTitle, ok: '导入' });
    if (!name) return;
    ensurePlaylists().unshift({ id: 'pl-' + Date.now(), name: name, songs: songs.map(s => ({ ...s })), at: Date.now() });
    saveLibrary(); renderPlaylistChips();
    toast('已导入「' + name + '」');
  };
}

/* 打开歌手热门歌曲 */
async function openArtist(src, id) {
  const r = await api((src === 'nc' ? '/api/nc/artist-songs?id=' : '/api/qq/artist-songs?id=') + encodeURIComponent(id));
  const songs = (r && (r.list || r.songs)) || [];
  remotePlSongs = songs;
  remotePlTitle = (r && (r.name || r.artist)) || '歌手';
  curPlaylistId = null;
  $('#plTitle').textContent = remotePlTitle;
  renderRemotePlaylistPage(r, songs);
  showPage('playlist', true);
}
function resultRow(s, i) {
  const playing = current && current.id === s.id;
  const liked = isLiked(s.id);
  return '<div class="result-row' + (playing ? ' playing' : '') + '" data-play="' + esc(s.id) + '" data-i="' + i + '">' +
    '<div class="result-thumb"><img src="' + esc(pic(s.pic)) + '" alt=""></div>' +
    '<div class="result-info"><div class="result-name">' + esc(s.title) + '</div><div class="result-meta"><span>' + esc(s.author || '') + '</span><span class="src-pill">' + srcName(songSource(s)) + '</span></div></div>' +
    '<button class="result-like' + (liked ? ' liked' : '') + '" data-like="' + esc(s.id) + '">' + ico('heart') + '</button>' +
    '<button class="result-more" data-more="' + esc(s.id) + '">' + ico('more') + '</button></div>';
}

/* 单曲三点菜单：对应 PC 端的右键菜单 */
/* 歌曲操作菜单：照 QQ 音乐那套版式——
 * 顶部一张歌卡（封面/曲名/歌手 + 主操作），中间 5 个大图标（常用操作），
 * 下面竖排次要项（歌手、专辑、评论、复制…）。
 * 比原来一列纯文字菜单清楚得多，常用操作也不用滚。 */
async function openSongMenu(song) {
  if (!song) return;
  const liked = isLiked(song.id);
  const cover = song.pic ? pic(song.pic) : '';

  // 1) 顶部歌曲卡
  const card = $('#dlgSong');
  if (card) {
    card.innerHTML =
      '<div class="ds-cover">' + (cover ? '<img src="' + esc(cover) + '" alt="">' : ico('music')) + '</div>' +
      '<div class="ds-info"><div class="ds-name">' + esc(song.title || '未知歌曲') + '</div>' +
        '<div class="ds-sub">' + esc(song.author || '未知歌手') + (song.source ? ' · ' + srcName(songSource(song)) : '') + '</div></div>' +
      '<button class="ds-main" id="dsPlay">播放</button>';
    card.style.display = '';
    const dp = $('#dsPlay');
    if (dp) dp.onclick = () => { closeDlg(null); playSong(song, [song], 0); };
  }

  // 2) 大图标区（常用）
  const bigs = [
    { id: 'next', icon: 'clock', text: '下一首播放' },
    { id: 'like', icon: 'heart', text: liked ? '取消收藏' : '收藏', on: liked },
    { id: 'pl', icon: 'plus', text: '加到歌单' },
    { id: 'share', icon: 'share', text: '分享' }
  ];
  // 3) 竖排次要项
  const rows = [
    { id: 'artist', icon: 'user', text: '歌手：' + (song.author || '—') },
    { id: 'cm', icon: 'comment', text: '评论' },
    { id: 'copy', icon: 'copy', text: '复制歌曲信息' },
    { id: 'queue', icon: 'list', text: '查看播放队列' }
  ];

  const body =
    '<div class="dlg-bigs">' + bigs.map(b =>
      '<button class="dlg-big" data-bi="' + b.id + '">' +
        '<span class="db-ico' + (b.on ? ' on' : '') + '">' + ico(b.icon) + '</span>' +
        '<span class="db-txt">' + b.text + '</span></button>').join('') + '</div>' +
    '<div class="dlg-rows">' + rows.map(r =>
      '<button class="dlg-row" data-ri="' + r.id + '">' + ico(r.icon) +
        '<span class="grow">' + esc(r.text) + '</span>' +
        '<svg class="ico dr-arrow"><use href="#i-back"/></svg></button>').join('') + '</div>';

  const r = await openDlg({
    title: '',
    body: body,
    acts: [{ text: '取消', value: null }],
    onOpen: () => {
      $$('.dlg-big').forEach(b => b.onclick = () => {
        const id = b.dataset.bi; closeDlg(null); doSongAction(id, song);
      });
      $$('.dlg-row').forEach(b => b.onclick = () => {
        const id = b.dataset.ri; closeDlg(null); doSongAction(id, song);
      });
    }
  });
  const card2 = $('#dlgSong'); if (card2) card2.style.display = 'none';
}
function doSongAction(id, song) {
  switch (id) {
    case 'next': insertNext(song); break;
    case 'like': toggleLike(song); break;
    case 'pl': addSongToPlaylist(song); break;
    case 'share': copyText([song.title, song.author].filter(Boolean).join(' - ') + '\n' + (song.url || '')); break;
    case 'artist': if (song.author) doSearch('artist', song.author); break;
    case 'cm': openComments(song); break;
    case 'copy': copyText([song.title, song.author].filter(Boolean).join(' - ')); break;
    case 'queue': openQueue(); break;
  }
}

/* 插到当前播放的下一首 */
function insertNext(song) {
  if (!queue.length) { playlist = [song]; queue = [song]; playSong(song, queue, 0); return; }
  const at = Math.max(0, queueIndex + 1);
  queue.splice(at, 0, song);
  playlist = queue;
  toast('已插到下一首：' + (song.title || ''));
}

function copyText(t) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).then(() => toast('已复制'), () => toast('复制失败'));
      return;
    }
  } catch (e) {}
  const ta = document.createElement('textarea');
  ta.value = t; document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); toast('已复制'); } catch (e) { toast('复制失败'); }
  document.body.removeChild(ta);
}

/* ============ 列表页 ============ */
let listKind = 'favorite';
function openList(kind) {
  listKind = kind;
  const titles = { favorite: '我喜欢的', history: '最近播放', daily: '每日推荐' };
  $('#listTitle').textContent = titles[kind] || '列表';
  $('#listClear').style.display = kind === 'history' ? '' : 'none';
  renderListPage();
  showPage('list', true);
}
function listSongs(kind) {
  if (kind === 'favorite') return library.favorites;
  if (kind === 'history') return library.history;
  if (kind === 'daily') {
    const d = library.dailyRec;
    return (d && d.list) || [];
  }
  return [];
}
async function loadDailyRec() {
  // 每日推荐由后端按账号 / 日期算好，缓存在 /api/library 的 dailyRec
  try {
    const r = await api('/api/library');
    if (r && r.dailyRec) { library.dailyRec = r.dailyRec; saveLibrary(); }
  } catch (e) {}
}
function renderListPage() {
  const list = listSongs(listKind);
  const el = $('#listContent');
  if (!list.length) {
    const tips = {
      favorite: '还没有收藏的歌曲<br>在歌曲右侧点心形收藏',
      history: '还没有播放记录',
      daily: '每日推荐还没生成<br>登录网易云后内容更准'
    };
    el.innerHTML = '<div class="empty">' + (tips[listKind] || '这里是空的') + '</div>';
    if (listKind === 'daily') loadDailyRec().then(() => { if (listSongs('daily').length) renderListPage(); });
    return;
  }
  el.innerHTML = list.map((s, i) => resultRow(s, i)).join('');
}

/* ============ 播放核心 ============ */
function playFrom(view, id) {
  let list = [];
  if (view === 'rec') { list = recCache; }
  else if (view === 'rank') { list = rankCache; }
  else if (view === 'search') { list = searchResults; }
  else if (view === 'list') { list = listSongs(listKind); }
  else if (view === 'playlist') { const pl = plById(curPlaylistId); list = (pl && pl.songs) || []; }
  else if (view === 'queue') { list = queue; }
  const idx = list.findIndex(s => s.id === id);
  if (idx < 0) { toast('未找到歌曲'); return; }
  playSong(list[idx], list.slice(), idx);
}
async function playSong(song, list, index) {
  if (!song || !song.id) return;
  const myReq = ++playReq;
  if (list && list.length) { queue = list.slice(); qIndex = index == null ? queue.findIndex(s => s.id === song.id) : index; }
  else if (qIndex < 0 || !queue[qIndex] || queue[qIndex].id !== song.id) { queue = [song]; qIndex = 0; }
  current = song;
  addHistory(song);
  saveQueue();
  updatePlayerUI();
  renderQueue();
  toast('正在解析音源…');
  audio.pause();

  const src = songSource(song);
  let res = null, cid = song.cid || 0;
  current._alt = false;          // 每次重新解析都要清掉上次的换源标记
  try {
    if (src === 'qq') {
      const mid = song.mid || String(song.id).replace(/^qq-/, '');
      res = await api('/api/qq/stream?id=' + encodeURIComponent(mid));
    } else if (src === 'netease') {
      // 自动降音质：优先用用户设定，放不出来就逐级往下退
      res = await ncStreamWithFallback(song);
    } else {
      const info = await api('/api/video?bvid=' + encodeURIComponent(song.id));
      cid = song.cid || (info && info.cid);
      if (cid) res = await api('/api/playurl?bvid=' + encodeURIComponent(song.id) + '&cid=' + cid + '&qn=80');
    }
    // 原平台放不了 → B 站换源兜底
    if (!res || res.code !== 0) {
      const f = await api('/api/fallback?title=' + encodeURIComponent(song.title || '') + '&artist=' + encodeURIComponent(song.author || '') + '&duration=' + Math.round(parseDur(song.duration) || 0));
      if (f && (f.candidates || f.list || []).length) {
        const c = (f.candidates || f.list)[0];
        const info = await api('/api/video?bvid=' + encodeURIComponent(c.bvid || c.id));
        const c2 = await api('/api/playurl?bvid=' + encodeURIComponent(c.bvid || c.id) + '&cid=' + (info && info.cid || '') + '&qn=80');
        if (c2 && c2.code === 0) { res = c2; current._alt = true; }
      }
    }
  } catch (e) { res = null; }
  if (myReq !== playReq) return;
  if (!res || res.code !== 0 || !res.src) {
    toast('这首歌暂时放不出来，点下一首试试');
    $('#qualityTag').textContent = '';
    return;
  }
  audio.src = res.src;
  audio.currentTime = 0;
  // 续播时由 boot 里的逻辑跳到上次进度，这里只保证新歌从 0 开始
  audio.play().then(() => { setPlaying(true); applySpeed(Number(library.settings.speed) || 1); })
    .catch(() => { toast('点播放键开始'); setPlaying(false); });
  $('#qualityTag').textContent = res.quality || '';
  $('#sourceTag').textContent = srcName(src) + (current._alt ? '换源' : '') + (current._level ? ' · ' + current._level : '');
  loadLyrics(song, cid);
  saveQueue();
}

/* 网易云音质逐级降级：无损 → 极高 → 较高 → 标准
 * 会员到期或版权受限时高音质拿不到地址，不降级就会直接"放不出来"。 */
const NC_LEVELS = ['lossless', 'exhigh', 'higher', 'standard'];
async function ncStreamWithFallback(song) {
  const want = library.settings.quality || 'exhigh';
  const start = Math.max(0, NC_LEVELS.indexOf(want));
  const levels = NC_LEVELS.slice(start).concat(NC_LEVELS.slice(0, start));
  for (const lv of levels) {
    const r = await api('/api/nc/stream?id=' + encodeURIComponent(song.id) + '&level=' + lv);
    if (r && r.code === 0 && r.src) { current._level = lv; return r; }
  }
  current._level = '';
  return null;
}
function parseDur(d) {
  const s = String(d || '');
  if (/^\d+$/.test(s)) return Number(s);
  const p = s.split(':').map(Number);
  return p.length === 2 ? p[0] * 60 + p[1] : 0;
}

function setPlaying(on) {
  $('#playerSheet').classList.toggle('playing', on);
  $('#coverDisc').classList.toggle('spinning', on);
  $('#coverDisc').classList.toggle('paused', !on);
  const icon = on ? 'pause' : 'play';
  const ib = $('#btnPlay'); if (ib) ib.innerHTML = ico(icon);
  const mb = $('#miniPlay'); if (mb) mb.innerHTML = ico(icon);
  // 歌词页那个播放键也必须跟着变，否则歌在放它还是显示三角形
  const lb = $('#lyPlay'); if (lb) lb.innerHTML = ico(icon);
}
function togglePlay() {
  if (!audio.src) { if (current) playSong(current, queue, qIndex); else toast('先选一首歌'); return; }
  if (audio.paused) audio.play().then(() => setPlaying(true)).catch(() => toast('播放失败'));
  else { audio.pause(); setPlaying(false); }
}
function next(manual) {
  if (!queue.length) return;
  let i;
  if (mode === 2 && manual) i = Math.floor(Math.random() * queue.length);
  else i = qIndex + 1;
  if (i >= queue.length) {
    if (mode === 1 && !manual) { audio.currentTime = 0; audio.play(); return; }
    i = 0;
  }
  playSong(queue[i], queue, i);
}
function prev() {
  if (!queue.length) return;
  const i = (qIndex - 1 + queue.length) % queue.length;
  playSong(queue[i], queue, i);
}
function cycleMode() {
  mode = (mode + 1) % 3;
  $('#btnMode').innerHTML = ico(MODE_ICON[mode]);
  $('#btnMode').classList.toggle('active', mode !== 0);
  store.set('mode', mode);
  toast(['顺序播放', '单曲循环', '随机播放'][mode]);
}

/* ============ 歌词 ============ */
/* B站标题形如「【Hi-Res】《晴天》- 周杰伦 -‘副标题’」：
 * 歌名取《》内，歌手取《》后紧跟的一段，而不是上传者名（author 字段是上传者）。 */
function cleanTitle(t) {
  const s = String(t || '').trim();
  const m = s.match(/《([^》]+)》/);
  if (m) return m[1].trim();
  return s.replace(/【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, '')
    .split(/\s*[-–—|｜]\s*/)[0].trim();
}
function cleanArtist(title, fallback) {
  const s = String(title || '');
  const after = s.split('》')[1] || s;
  const part = after.split(/[-–—|｜]/).map(x => x.trim()).find(x => x && x.length <= 20);
  if (part && !/^(完整版|官方|MV|高清|无损|纯音乐)/.test(part)) return part.replace(/^[''"']|[''"']$/g, '');
  return fallback || '';
}

// 歌词偏移（秒）：正值=歌词提前，负值=延后。存进设置，跨次记忆。
function lyricOffset() { return Number(library.settings.lyricOffset) || 0; }

async function loadLyrics(song, cid) {
  const myReq = ++lyricReq;
  lyricLines = []; lyricActive = -1;
  const el = $('#lyricScroll');
  el.innerHTML = '<div class="lyric-empty">正在读取歌词…</div>';
  el.style.transform = 'translateY(0)';
  const src = songSource(song);
  let r;
  try {
    if (src === 'qq') r = await api('/api/qq/lyric?id=' + encodeURIComponent(String(song.id).replace(/^qq-/, '')));
    else if (src === 'netease') r = await api('/api/nc/lyric?id=' + encodeURIComponent(String(song.id).replace(/^nc-/, '')));
    else r = await api('/api/subtitle?bvid=' + encodeURIComponent(song.id) + '&cid=' + (cid || 0));
    if (!((r && r.lines) || []).length && song.title) {
      const title = cleanTitle(song.title);
      const artist = cleanArtist(song.title, song.author);
      const durMs = Math.round((isFinite(audio.duration) ? audio.duration : parseDur(song.duration)) * 1000);
      r = await api('/api/nc/lyric-match?title=' + encodeURIComponent(title) + '&author=' + encodeURIComponent(artist) + '&duration=' + durMs);
    }
  } catch (e) {}
  if (myReq !== lyricReq) return;
  lyricLines = (r && r.lines) || [];
  currentLyricSrc = src;
  if (!lyricLines.length) { el.innerHTML = '<div class="lyric-empty">这首歌没有歌词<br>好好听歌吧 ♪</div>'; return; }
  renderLyrics();
}

function renderLyrics() {
  const el = $('#lyricScroll');
  if (!lyricLines.length) return;
  el.innerHTML = lyricLines.map((l, i) => {
    const tr = (l.trans || '').trim();
    return '<div class="lyric-line" data-i="' + i + '" data-t="' + (Number(l.t) || 0) + '">' +
      '<span class="ly-text">' + esc(l.text || '') + '</span>' +
      (tr ? '<span class="ly-trans">' + esc(tr) + '</span>' : '') + '</div>';
  }).join('');
  lyricActive = -1;
  updateLyric(audio.currentTime || 0);
}

function updateLyric(curSec) {
  if (!lyricLines.length || !playerOpen) return;
  // 把用户设定的偏移加进去：偏移为正表示歌词提前显示
  const t = curSec + lyricOffset();
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) {
    if ((Number(lyricLines[i].t) || 0) <= t + 0.15) idx = i; else break;
  }
  if (idx === lyricActive) return;
  lyricActive = idx;
  const lines = $$('#lyricScroll .lyric-line');
  lines.forEach((el, i) => el.classList.toggle('active', i === idx));
  if (idx >= 0 && lines[idx]) {
    const wrap = $('#playerLyric');
    const target = lines[idx].offsetTop - wrap.clientHeight / 2 + lines[idx].offsetHeight / 2;
    $('#lyricScroll').style.transform = 'translateY(' + (-Math.max(0, target)) + 'px)';
  }
}

/* 歌词偏移设置 */
async function adjustLyricOffset() {
  const cur = lyricOffset();
  const items = [
    { text: '提前 0.5 秒', sub: '', icon: 'down' },
    { text: '延后 0.5 秒', sub: '', icon: 'down' },
    { text: '重置为 0', sub: cur === 0 ? '当前' : '', icon: 'refresh' }
  ];
  const r = await askPick({ title: '歌词偏移（当前 ' + cur.toFixed(1) + ' 秒）', items: items });
  if (!r) return;
  let v = cur;
  if (r.index === 0) v = Math.round((cur + 0.5) * 10) / 10;
  else if (r.index === 1) v = Math.round((cur - 0.5) * 10) / 10;
  else v = 0;
  library.settings.lyricOffset = v;
  saveLibrary();
  renderLyrics();
  toast('歌词偏移 ' + (v > 0 ? '+' : '') + v.toFixed(1) + ' 秒');
}

/* 手动换歌词源：按歌名+歌手去网易云再找一次 */
async function rematchLyric() {
  if (!current) { toast('先播放一首歌'); return; }
  const title = cleanTitle(current.title);
  const artist = cleanArtist(current.title, current.author);
  const durMs = Math.round((isFinite(audio.duration) ? audio.duration : parseDur(current.duration)) * 1000);
  toast('正在重新匹配歌词…');
  const r = await api('/api/nc/lyric-match?title=' + encodeURIComponent(title) + '&author=' + encodeURIComponent(artist) + '&duration=' + durMs);
  const lines = (r && r.lines) || [];
  if (!lines.length) { toast('没找到匹配的歌词'); return; }
  lyricLines = lines;
  renderLyrics();
  toast('已换到新歌词（' + lines.length + ' 行）');
}

/* 清除当前歌词 */
function clearLyrics() {
  lyricLines = []; lyricActive = -1;
  $('#lyricScroll').innerHTML = '<div class="lyric-empty">这首歌没有歌词<br>好好听歌吧 ♪</div>';
  toast('已清除歌词');
}

/* ============ 播放页 ============ */
function updatePlayerUI() {
  const s = current;
  const cover = s ? pic(s.pic) : COVER_PH;
  $('#miniTitle').textContent = s ? s.title : '还没有播放的歌曲';
  $('#miniArtist').textContent = s ? (s.author || '') : '选一首歌开始吧';
  $('#miniCoverImg').src = cover;
  $('#playerCover').src = cover;
  $('#pttName').textContent = s ? s.title : '正在播放';
  $('#pttSub').textContent = s ? (s.author || '') : '—';
  // 第 1 屏（封面页）底部的大号曲名与歌手
  const ccT = $('#ccTitle'), ccA = $('#ccArtist');
  if (ccT) ccT.textContent = s ? s.title : '—';
  if (ccA) ccA.textContent = s ? (s.author || '') : '—';
  // 歌词页顶部：歌手 + 音源，避免那页只有一屏歌词显得空
  const lp = $('#lpMeta');
  if (lp) lp.textContent = s ? ((s.author || '未知歌手') + ' · ' + srcName(songSource(s))) : '—';
  // 评论角标：切歌就预取一次总数，否则要等打开评论才知道有多少条
  refreshCommentCount(s);
  syncLyricPage();
  $('#miniLike').classList.toggle('liked', !!(s && isLiked(s.id)));
  $('#btnFav').classList.toggle('liked', !!(s && isLiked(s.id)));
  $('#btnFav').classList.toggle('active', !!(s && isLiked(s.id)));
  // 氛围光随封面取色；播放页背景用封面模糊铺底（在 extractTint 里顺手设置）
  if (s && s.pic) extractTint(cover);
  if (!s) { $('#miniLike').style.display = 'none'; } else { $('#miniLike').style.display = ''; }
}
function refreshLikeUI() {
  $('#miniLike').classList.toggle('liked', !!(current && isLiked(current.id)));
  $('#btnFav').classList.toggle('liked', !!(current && isLiked(current.id)));
  $('#btnFav').classList.toggle('active', !!(current && isLiked(current.id)));
}
function openPlayer() {
  if (!current) { toast('先选一首歌'); return; }
  playerOpen = true;
  $('#playerSheet').classList.add('open');
  document.body.classList.add('player-open');   // 沉浸式：藏掉底部导航
  // 每次打开都回到封面页：否则上次停在歌词页时，lyric-mode 还留着，
  // 控制卡片是 display:none，看起来像"控件消失了"
  setPane(0, false);
  setPlaying(!audio.paused);
  setTimeout(() => updateLyric(audio.currentTime), 100);
}
function closePlayer() {
  playerOpen = false;
  $('#playerSheet').classList.remove('open');
  document.body.classList.remove('player-open');
  closeComments();
}

/* ============ 播放页两屏滑动（封面 ⇄ 歌词） ============
 * 参照 QQ 音乐：第 1 屏只放封面（构图从容），左滑进入歌词。
 * 用 pointer 事件统一处理触摸与鼠标，拖动时实时跟手，松手按位移判断翻页。
 */
let paneIdx = 0;
function setPane(i, animate) {
  paneIdx = Math.max(0, Math.min(1, i));
  const track = $('#paneTrack');
  if (!track) return;
  // 歌词页走全屏模式：藏掉播放页顶栏/控制卡片，让歌词铺满
  const sheet = $('#playerSheet');
  if (sheet) sheet.classList.toggle('lyric-mode', paneIdx === 1);
  track.classList.toggle('dragging', animate === false);
  track.style.transform = 'translateX(' + (-paneIdx * 50) + '%)';
  if (animate === false) requestAnimationFrame(() => track.classList.remove('dragging'));
  const dots = $$('#paneDots i');
  dots.forEach((d, k) => d.classList.toggle('on', k === paneIdx));
}

function bindSwipe() {
  const swipe = $('#playerSwipe');
  const track = $('#paneTrack');
  if (!swipe || !track || swipe.dataset.bound) return;
  swipe.dataset.bound = '1';

  // 左滑进歌词、右滑回封面。同时保留点击切换（有人就是习惯点）。
  // 关键在方向判定：横向位移明显大于纵向才接管，否则让给歌词滚动。
  let sx = 0, sy = 0, dx = 0, dy = 0, active = false, locked = false;

  swipe.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) return;
    sx = e.touches[0].clientX; sy = e.touches[0].clientY;
    dx = dy = 0; active = true; locked = false;
  }, { passive: true });

  swipe.addEventListener('touchmove', e => {
    if (!active) return;
    dx = e.touches[0].clientX - sx;
    dy = e.touches[0].clientY - sy;
    if (!locked) {
      if (Math.abs(dx) < 10) return;
      if (Math.abs(dy) > Math.abs(dx)) { active = false; return; }  // 竖向手势交还滚动
      locked = true;
      track.classList.add('dragging');
    }
    // 边界阻尼
    let mv = dx;
    if ((paneIdx === 0 && dx > 0) || (paneIdx === 1 && dx < 0)) mv = dx * 0.3;
    track.style.transform = 'translateX(' + (-paneIdx * 50 + (mv / swipe.clientWidth) * 50) + '%)';
  }, { passive: true });

  const end = () => {
    if (!active) { return; }
    active = false;
    if (!locked) return;                    // 没锁定方向，交给 click
    locked = false;
    track.classList.remove('dragging');
    const th = swipe.clientWidth * 0.18;
    if (dx < -th) setPane(paneIdx + 1);
    else if (dx > th) setPane(paneIdx - 1);
    else setPane(paneIdx);
    // 阻止紧随其后的 click，避免滑动完又触发一次点击切换
    swipe.dataset.suppressClick = '1';
    setTimeout(() => { delete swipe.dataset.suppressClick; }, 350);
  };
  swipe.addEventListener('touchend', end);
  swipe.addEventListener('touchcancel', end);

  // 点击切换（鼠标/无触摸时也可用）
  swipe.addEventListener('click', e => {
    if (swipe.dataset.suppressClick) return;
    if (e.target.closest('button')) return;
    if (e.target.closest('.lyric-line')) return;   // 歌词行点击是跳进度
    setPane(paneIdx === 0 ? 1 : 0);
  });

  $$('#paneDots i').forEach((d, k) => {
    d.onclick = ev => { ev.stopPropagation(); setPane(k); };
  });
}
function renderQueue() {
  $('#queueCount').textContent = queue.length ? queue.length + ' 首' : '';
  $('#queueList').innerHTML = queue.length ? queue.map((s, i) =>
    '<div class="queue-row' + (current && current.id === s.id ? ' playing' : '') + '" data-qi="' + i + '">' +
    '<div class="qi">' + (i === qIndex ? '♪' : (i + 1)) + '</div>' +
    '<div class="qn"><b>' + esc(s.title) + '</b><small>' + esc(s.author || '') + ' · ' + srcName(songSource(s)) + '</small></div>' +
    '<button class="qdel" data-qdel="' + i + '">' + ico('trash-sm') + '</button></div>').join('')
    : '<div class="empty">播放队列是空的</div>';
}
function openQueue() { renderQueue(); $('#queueMask').classList.add('open'); $('#queueSheet').classList.add('open'); }
function closeQueue() { $('#queueMask').classList.remove('open'); $('#queueSheet').classList.remove('open'); }

/* ============ 登录 ============ */
async function openLogin() {
  $('#loginMask').classList.add('open');
  $('#loginSheet').classList.add('open');
  // 先把三源登录态刷到最新：否则刚登录完再打开面板，
  // loginStates 还停在旧值，会又摆出一张二维码（顶部却写着「已登录」）。
  await syncLogin();
  // 默认停在第一个「未登录」的平台；全登录了才停在网易云（显示账号卡片）
  const target = LOGIN_SOURCES.find(s => !loginStates[s.k]) || LOGIN_SOURCES[0];
  $$('#loginTabs button').forEach(b => b.classList.toggle('active', b.dataset.src === target.k));
  loadLogin(target.k);
}
function closeLogin() { clearInterval(qrTimer); $('#loginMask').classList.remove('open'); $('#loginSheet').classList.remove('open'); syncLogin(); }
let qrTimer = null;
let curLoginSrc = 'nc';
async function loadLogin(src) {
  clearInterval(qrTimer);
  curLoginSrc = src;
  const body = $('#loginBody');
  renderLoginStatus();

  // 该平台已登录：不该再摆一张二维码（顶部写着「已登录」、下面却在扫码，
  // 逻辑上是矛盾的，用户也分不清自己到底登没登）。
  // 直接展示账号卡片，只留一个「重新登录」的次要入口。
  if (loginStates[src]) {
    const p = loginProfiles[src] || {};
    const meta = LOGIN_SOURCES.find(s => s.k === src) || {};
    const name = p.nickname || p.name || (meta.name + '用户');
    const av = p.avatar || p.avatarUrl || p.pic || '';
    body.innerHTML =
      '<div class="login-account">' +
        '<div class="la-avatar">' + (av ? '<img src="' + esc(pic(av)) + '" alt="">' : ico('user')) + '</div>' +
        '<div class="la-name">' + esc(name) + '</div>' +
        '<div class="la-sub">' + esc(meta.name) + ' 已登录</div>' +
        '<div class="la-acts">' +
          '<button class="la-btn" id="laSwitch">换一个账号</button>' +
          '<button class="la-btn ghost" id="laLogout">退出登录</button>' +
        '</div>' +
      '</div>';
    $('#laSwitch').onclick = () => { loginStates[src] = false; loadLogin(src); };
    $('#laLogout').onclick = () => logoutOne(src);
    return;
  }

  body.innerHTML = '<div class="qr-box"><img src="' + COVER_PH + '" alt=""><div class="qr-tip">正在生成二维码…</div></div>';
  const prefix = src === 'nc' ? '/api/nc' : src === 'qq' ? '/api/qq' : '/api';
  const r = await api(prefix + '/qr/generate');
  // 引擎直接返回 png（dataUrl）和 key，无需前端再画二维码
  const png = (r && r.png) || '';
  const key = (r && (r.key || r.unikey || r.qrKey)) || '';
  if (!png) { body.innerHTML = '<div class="empty">' + esc((r && r.message) || '二维码生成失败，请稍后重试') + '</div>' + altLoginHtml(src, false, true); bindAltLogin(src); return; }
  const qrUrl = (r && r.url) || '';
  body.innerHTML = qrBoxHtml(png, src) + altLoginHtml(src);
  bindAltLogin(src);
  bindQrCopy(qrUrl);
  let n = 0;
  qrTimer = setInterval(async () => {
    if (++n > 90) { clearInterval(qrTimer); const tip = $('#qrTip'); if (tip) tip.textContent = '二维码已过期，请重新打开登录'; return; }
    const p = await api(prefix + '/qr/poll?key=' + encodeURIComponent(key));
    const tip = $('#qrTip');
    if (tip && p && p.message && p.status !== 'ok') tip.textContent = p.message;
    if (p && (p.status === 'ok' || p.logged === true || p.success === true)) {
      clearInterval(qrTimer);
      body.innerHTML = '<div class="login-done">登录成功 ✓</div>';
      syncLogin();
      setTimeout(() => { closeLogin(); }, 900);
    } else if (p && p.status === 'risk') {
      // 8821 风控：扫码被账号级拦截，停轮询，摊开兜底入口（对齐 PC 端）
      clearInterval(qrTimer);
      if (tip) tip.textContent = p.message || '扫码被风控拦截';
      showAltLogin(src, p.message);
    } else if (p && (p.status === 'error')) {
      // 扫码已确认但换凭证失败：摊开 Cookie 兜底
      clearInterval(qrTimer);
      if (tip) tip.textContent = p.message || '凭证换取失败';
      showAltLogin(src, p.message);
    } else if (p && p.status === 'expired') {
      clearInterval(qrTimer);
      if (tip) tip.textContent = '二维码已过期，请重新打开登录';
    }
  }, 2000);
}
// 二维码展示区：安卓端额外给「复制登录链接」和长按识别提示，
// 因为同一台手机扫码不方便，复制链接到别的设备/浏览器打开更实际。
function qrBoxHtml(png, src) {
  return '<div class="qr-box">' +
    '<img src="' + esc(png) + '" alt="扫码登录" id="qrImg">' +
    '<div class="qr-tip" id="qrTip">用手机 App 扫一扫 · 登录后自动关闭</div>' +
    (IS_ANDROID ? '<div class="qr-hint">扫不了？点下面复制链接，<br>发到另一台设备用浏览器打开即可完成登录</div>' +
      '<button class="alt-btn small" id="qrCopy">复制登录链接</button>' : '') +
    '</div>';
}
// 兜底区：直连扫码不可用或风控拦截时的替代入口
// noBrowser=true 时省略「浏览器登录」按钮（安卓面板自己已经放了主按钮，避免重复）
function altLoginHtml(src, noBrowser, force) {
  // 默认不展示任何兜底入口：用户明确要求「不跳转网页」，
  // 正常能扫码时就只给二维码 + 复制链接，界面上不出现网页登录的字样。
  // 只有在扫码真的被风控拒绝（8821）或换凭证失败时，才由 showAltLogin 传 force 展开。
  if (!force) return '';
  const isBili = src === 'bili';
  let h = '<div class="qr-alt"><div class="qr-alt-title">扫码被拒绝，改用下面的方式</div>';
  if (src === 'nc' && !noBrowser) h += '<button class="alt-btn" id="altBrowser">在浏览器登录网易云</button>';
  if (!isBili) {
    h += '<div class="alt-paste"><div class="alt-hint" id="altHint">' +
      (src === 'qq'
        ? '浏览器打开 y.qq.com 登录 → F12 → Network → 复制整段 Cookie（含 qm_keyst=）'
        : '浏览器登录 music.163.com → F12 → Network → 复制整段 Cookie（含 MUSIC_U=）') +
      '</div><textarea id="altCookie" placeholder="粘贴浏览器 Cookie…"></textarea><button class="alt-save" id="altSave">使用 Cookie 登录</button></div>';
  }
  h += '</div>';
  return h;
}
function bindAltLogin(src) {
  const browser = $('#altBrowser');
  if (browser) browser.onclick = () => ncBrowserLogin();
  const save = $('#altSave');
  if (save) save.onclick = () => importCookie(src);
}

/* 登录面板的事件委托：DOM 被 innerHTML 重写过好几次，逐个挂 onclick 容易漏，
 * 这里在容器上兜一次底，保证「打开登录窗口」和「Cookie 登录」一定有效。 */
function bindLoginDelegate() {
  const body = $('#loginBody');
  if (!body || body.dataset.delegated) return;
  body.dataset.delegated = '1';
  body.addEventListener('click', e => {
    const b = e.target.closest('#altBrowser');
    if (b) { e.preventDefault(); e.stopPropagation(); ncBrowserLogin(); return; }
    const s = e.target.closest('#altSave');
    if (s) { e.preventDefault(); e.stopPropagation(); importCookie(curLoginSrc); }
  });
}

/* 复制登录链接：同一台手机扫自己屏幕不方便，复制出去到别的设备打开更实际 */
function bindQrCopy(url) {
  const btn = $('#qrCopy');
  if (!btn) return;
  btn.onclick = async () => {
    if (!url) { toast('链接还没生成好'); return; }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
        toast('登录链接已复制');
      } else throw new Error('no clipboard');
    } catch (e) {
      // 老 WebView 没有 clipboard API：用隐藏 textarea + execCommand 兜底
      try {
        const ta = document.createElement('textarea');
        ta.value = url;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        toast('登录链接已复制');
      } catch (e2) {
        // 再不行就把链接显示出来让用户手动选择
        const box = $('#qrTip');
        if (box) box.textContent = url;
        toast('请长按上面的链接复制');
      }
    }
  };
}
function showAltLogin(src, msg) {
  const body = $('#loginBody');
  const hint = $('#altHint');
  if (hint && msg) hint.textContent = msg + ' · ' + hint.textContent;
  const alt = body.querySelector('.qr-alt');
  if (alt) return; // 兜底区已在，直接露出提示即可
  body.insertAdjacentHTML('beforeend', altLoginHtml(src, false, true));
  bindAltLogin(src);
}
async function loginDone(name) {
  clearInterval(qrTimer);
  const body = $('#loginBody');
  body.innerHTML = '<div class="login-done">登录成功 ✓</div>';
  await syncLogin();
  toast('登录成功' + (name ? '：' + name : ''));
  setTimeout(() => closeLogin(), 800);
}
async function ncBrowserLogin() {
  const body = $('#loginBody');
  const btn = $('#altBrowser');
  if (btn) { btn.disabled = true; btn.textContent = '正在打开登录窗口…'; }
  // 先给出可见反馈：这一步能显示，说明点击确实进来了
  body.innerHTML = '<div class="qr-box"><div class="qr-tip">正在打开登录窗口…<br><span style="font-size:11px;opacity:.75">登录成功后窗口会自动关闭并返回</span></div></div>';
  let r = null;
  try { r = await api('/api/nc/browser-login'); } catch (e) { r = { ok: false, message: '请求异常：' + e.message }; }
  const s = await api('/api/nc/status').catch(() => null);
  if ((r && (r.ok || r.logged)) || (s && s.logged)) {
    loginDone((r && r.profile && r.profile.name) || (s && s.profile && s.profile.name));
  } else {
    const why = (r && r.message) || '未获取到登录凭证';
    body.innerHTML = '<div class="empty">' + esc(why) + '</div>' + altLoginHtml('nc');
    bindAltLogin('nc');
    bindLoginDelegate();
  }
}
async function importCookie(src) {
  const ta = $('#altCookie');
  const raw = (ta && ta.value || '').trim();
  if (!raw) { toast('请先粘贴 Cookie'); return; }
  const save = $('#altSave'); if (save) { save.disabled = true; save.textContent = '校验中…'; }
  const ep = src === 'qq' ? '/api/qq/import-cookie' : '/api/nc/import-cookie';
  let r = null;
  try { r = await api(ep + '?cookie=' + encodeURIComponent(raw)); } catch (e) { r = null; }
  if (save) { save.disabled = false; save.textContent = '使用 Cookie 登录'; }
  if (r && r.ok) {
    loginDone((r.profile && (r.profile.name || r.profile.nickname)) || src);
  } else {
    toast((r && r.message) || 'Cookie 无效');
  }
}
let loginStates = { nc: false, qq: false, bili: false };
// 各平台资料缓存：登录面板里「已登录」时展示昵称与头像，而不是再摆二维码
let loginProfiles = {};
async function syncLogin() {
  // 并发查询三源登录态，避免"登录成功后重开还是二维码"的错觉
  const results = await Promise.all(LOGIN_SOURCES.map(s => api(s.statusApi).catch(() => null)));
  LOGIN_SOURCES.forEach((s, i) => {
    const r = results[i];
    loginStates[s.k] = !!(r && (r.logged === true || r.profile || r.name));
    // 顺手把各平台资料存一份，登录面板「已登录」的账号卡片要用
    const p = (r && (r.profile || r.user)) || null;
    if (loginStates[s.k] && p && (p.nickname || p.name || p.avatar || p.avatarUrl)) loginProfiles[s.k] = p;
    else if (!loginStates[s.k]) delete loginProfiles[s.k];
  });
  renderLoginStatus();
  const onCount = Object.values(loginStates).filter(Boolean).length;
  const firstOn = LOGIN_SOURCES.find(s => loginStates[s.k]);
  if (firstOn) {
    const r = results[LOGIN_SOURCES.indexOf(firstOn)];
    const p = (r && (r.profile || r.user)) || {};
    const _pn = $('#profileName'); if (_pn) _pn.textContent = p.nickname || p.name || (firstOn.name + '已登录');
    const _pt = $('#profileTip'); if (_pt) _pt.textContent = onCount > 1 ? ('已连接 ' + onCount + ' 个平台账号') : (firstOn.name + '账号已连接');
    const _bl2 = $('#btnLogin'); if (_bl2) _bl2.textContent = '已登录';
    // 首页右上角：登录后显示头像
    const bt = $('#btnUser');
    if (bt) {
      const headUrl = p.avatar || p.avatarUrl || p.pic || '';
      if (headUrl) {
        bt.innerHTML = '<img src="' + esc(pic(headUrl)) + '" alt="">';
        bt.classList.add('has-photo');
        bt.title = p.nickname || p.name || '已登录';
      } else {
        bt.innerHTML = ico('user');
        bt.classList.add('has-photo');   // 有账号但没头像，用图标也说明已登录
      }
    }
    // 头像：登录后换成真实头像，没登录才留占位图标
    const av = $('#profileAvatar');
    if (av) {
      const url = p.avatar || p.avatarUrl || p.pic || '';
      if (url) av.innerHTML = '<img src="' + esc(pic(url)) + '" alt="">';
      else av.innerHTML = ico('user');
    }
  } else {
    const _pn2 = $('#profileName'); if (_pn2) _pn2.textContent = '未登录';
    const _pt2 = $('#profileTip'); if (_pt2) _pt2.textContent = '登录可同步歌单';
    const _bl3 = $('#btnLogin'); if (_bl3) _bl3.textContent = '登录';
    // 首页右上角：没登录就摆一个二维码，点进去直接扫码
    const bt = $('#btnUser');
    if (bt) {
      bt.innerHTML = ico('qr');
      bt.classList.remove('has-photo');
      bt.title = '扫码登录';
    }
    const av = $('#profileAvatar');
    if (av) av.innerHTML = ico('user');
  }
}
function renderLoginStatus() {
  const el = $('#loginStatus');
  if (!el) return;
  el.innerHTML = LOGIN_SOURCES.map(s =>
    '<span class="login-state' + (loginStates[s.k] ? ' on' : '') + '"><i class="dot"></i>' + s.name + (loginStates[s.k] ? ' 已登录' : ' 未登录') + '</span>'
  ).join('');
}

/* ============ 通用弹窗 ============ */
/* 移动端很多操作需要「输入名字」「选一个歌单」「确认删除」，
 * PC 端用的是 prompt/confirm 自绘弹窗，这里做一套等价实现，
 * 因为 WebView 里的原生 prompt 既难看又会被部分系统拦掉。 */
let dlgResolve = null;
function closeDlg(val) {
  $('#dlgMask').classList.remove('open');
  $('#dlg').classList.remove('open');
  const r = dlgResolve; dlgResolve = null;
  if (r) r(val);
}
function openDlg(cfg) {
  $('#dlgTitle').textContent = cfg.title || '';
  $('#dlgBody').innerHTML = cfg.body || '';
  $('#dlgActs').innerHTML = (cfg.acts || []).map((a, i) =>
    '<button class="dlg-btn' + (a.kind ? ' ' + a.kind : '') + '" data-ai="' + i + '">' + esc(a.text) + '</button>').join('');
  $('#dlgMask').classList.add('open');
  $('#dlg').classList.add('open');
  // 按钮回调：onClick 返回 false 表示校验失败、不关闭；
  // 返回其它值（含字符串）时，把它当作最终结果回传——这样输入框的值能直接带出来。
  $$('#dlgActs .dlg-btn').forEach(b => {
    b.onclick = () => {
      const a = (cfg.acts || [])[Number(b.dataset.ai)];
      let v = a && a.onClick ? a.onClick() : undefined;
      if (v === false) return;                       // 校验不通过，留在弹窗里
      if (v === undefined) v = a && a.value !== undefined ? a.value : true;
      closeDlg(v);
    };
  });
  if (cfg.onOpen) cfg.onOpen();
  if (cfg.input) setTimeout(() => { const i = $('#dlgBody .dlg-input'); if (i) { i.focus(); i.select(); } }, 220);
  return new Promise(res => { dlgResolve = res; });
}
// 输入框弹窗
function askText(cfg) {
  return openDlg({
    title: cfg.title || '输入',
    input: true,
    body: '<input class="dlg-input" id="dlgInput" placeholder="' + esc(cfg.placeholder || '') + '" value="' + esc(cfg.value || '') + '">',
    acts: [
      { text: '取消', value: null },
      { text: cfg.ok || '确定', kind: 'primary', onClick: () => { const v = ($('#dlgInput').value || '').trim(); return v || false; } }
    ],
    onOpen: () => {
      const i = $('#dlgInput');
      if (i) i.addEventListener('keydown', e => { if (e.key === 'Enter') { const btn = $('#dlgActs .dlg-btn.primary'); if (btn) btn.click(); } });
    }
  }).then(v => v || null);
}
// 确认弹窗
function askConfirm(cfg) {
  return openDlg({
    title: cfg.title || '确认',
    body: '<div style="font-size:13.5px;line-height:1.7;color:var(--txt-2)">' + esc(cfg.message || '') + '</div>',
    acts: [
      { text: '取消', value: false },
      { text: cfg.ok || '确定', kind: cfg.danger ? 'danger' : 'primary', value: true }
    ]
  });
}
// 列表选择弹窗
function askPick(cfg) {
  return openDlg({
    title: cfg.title || '请选择',
    body: '<div class="dlg-list" id="dlgList">' + (cfg.items || []).map((it, i) =>
      '<button class="dlg-item" data-pi="' + i + '">' + (it.icon ? ico(it.icon) : '') +
        '<span class="grow">' + esc(it.text) + '</span>' +
        (it.sub ? '<span class="sub">' + esc(it.sub) + '</span>' : '') + '</button>').join('') + '</div>',
    acts: [{ text: '取消', value: null }],
    onOpen: () => {
      $$('#dlgList .dlg-item').forEach(b => {
        b.onclick = () => closeDlg({ index: Number(b.dataset.pi), item: (cfg.items || [])[Number(b.dataset.pi)] });
      });
    }
  });
}

/* ============ 歌单管理 ============ */
function plById(id) { return (library.playlists || []).find(p => p.id === id); }
function ensurePlaylists() { if (!Array.isArray(library.playlists)) library.playlists = []; return library.playlists; }

let plFilter = 'all';   // all | local | netease | qq

/* 歌单来源：与 PC 端一致，靠 importedFrom 区分 */
function plSource(p) {
  const f = p && (p.importedFrom || p.imported);
  if (f === 'netease' || f === 'nc') return 'netease';
  if (f === 'qq') return 'qq';
  return 'local';
}
const PL_SRC_LABEL = { local: '本地', netease: '网易云', qq: 'QQ音乐' };

function renderPlaylistChips() {
  const el = $('#plGrid');
  if (!el) return;
  const all = ensurePlaylists();

  // 统计各来源数量，用于筛选条上的数字
  const counts = { all: all.length, local: 0, netease: 0, qq: 0 };
  all.forEach(p => counts[plSource(p)]++);
  $$('#plFilter .pl-f').forEach(b => {
    const f = b.dataset.f;
    const base = { all: '全部', local: '本地歌单', netease: '网易云', qq: 'QQ音乐' }[f] || f;
    b.textContent = base + (counts[f] ? ' ' + counts[f] : '');
    b.classList.toggle('on', f === plFilter);
  });

  const list = plFilter === 'all' ? all : all.filter(p => plSource(p) === plFilter);
  if (!list.length) {
    el.innerHTML = '<div class="pl-empty">' +
      (all.length ? '这个来源下还没有歌单' : '还没有歌单，点上面「新建」或「导入」') + '</div>';
    return;
  }

  el.innerHTML = list.map(p => {
    const songs = p.songs || [];
    const cover = (songs.find(x => x && x.pic) || {}).pic || p.cover || '';
    const src = plSource(p);
    return '<button class="pl-card" data-pl="' + esc(p.id) + '">' +
      '<div class="plc-cover">' +
        (cover ? '<img src="' + esc(pic(cover)) + '" alt="">' : '<svg class="ico"><use href="#i-list"/></svg>') +
        '<span class="plc-src ' + src + '">' + PL_SRC_LABEL[src] + '</span>' +
      '</div>' +
      '<div class="plc-name">' + esc(p.name) + '</div>' +
      '<div class="plc-num">' + songs.length + ' 首</div>' +
    '</button>';
  }).join('');

  $$('#plGrid .pl-card').forEach(b => {
    b.onclick = () => openPlaylist(b.dataset.pl);
  });
}

async function createPlaylist() {
  const name = await askText({ title: '新建歌单', placeholder: '给歌单起个名字', value: '', ok: '创建' });
  if (!name) return;
  ensurePlaylists().unshift({ id: 'pl-' + Date.now(), name: name, songs: [], at: Date.now() });
  saveLibrary(); renderPlaylistChips();
  toast('已创建「' + name + '」');
}
// 把某首歌加入指定歌单
async function addSongToPlaylist(song) {
  if (!song) { toast('先选一首歌'); return; }
  const list = ensurePlaylists();
  const items = list.map(p => ({
    text: p.name,
    sub: (p.songs || []).some(s => s.id === song.id) ? '已在其中' : ((p.songs || []).length + ' 首'),
    icon: 'list',
    id: p.id
  }));
  items.push({ text: '新建歌单…', icon: 'plus', id: '__new__' });

  const r = await askPick({ title: '收藏到歌单', items: items });
  if (!r) return;
  let pid = r.item && r.item.id;
  if (pid === '__new__') {
    const name = await askText({ title: '新建歌单', placeholder: '给歌单起个名字', ok: '创建' });
    if (!name) return;
    const pl = { id: 'pl-' + Date.now(), name: name, songs: [], at: Date.now() };
    ensurePlaylists().unshift(pl);
    pid = pl.id;
  }
  const pl = plById(pid);
  if (!pl) return;
  pl.songs = pl.songs || [];
  if (pl.songs.some(s => s.id === song.id)) { toast('这首歌已经在「' + pl.name + '」里了'); return; }
  pl.songs.push({ ...song });
  saveLibrary(); renderPlaylistChips();
  toast('已加入「' + pl.name + '」');
}

async function renamePlaylist(id) {
  const pl = plById(id);
  if (!pl) return;
  const name = await askText({ title: '重命名歌单', value: pl.name, ok: '保存' });
  if (!name || name === pl.name) return;
  pl.name = name;
  saveLibrary(); renderPlaylistChips();
  if (curPlaylistId === id) { $('#plTitle').textContent = name; renderPlaylistPage(); }
  toast('已重命名为「' + name + '」');
}

async function deletePlaylist(id) {
  const pl = plById(id);
  if (!pl) return;
  const ok = await askConfirm({
    title: '删除歌单',
    message: '确定删除「' + pl.name + '」吗？里面的 ' + ((pl.songs || []).length) + ' 首歌会一并移除（收藏与历史不受影响）。',
    ok: '删除', danger: true
  });
  if (!ok) return;
  library.playlists = ensurePlaylists().filter(p => p.id !== id);
  saveLibrary(); renderPlaylistChips();
  if (curPlaylistId === id) { curPlaylistId = null; showPage('mine'); }
  toast('已删除歌单');
}

/* 歌单详情页 */
let curPlaylistId = null;
function openPlaylist(id) {
  const pl = plById(id);
  if (!pl) { toast('歌单不存在'); return; }
  curPlaylistId = id;
  $('#plTitle').textContent = pl.name;
  renderPlaylistPage();
  showPage('playlist', true);
}
function renderPlaylistPage() {
  const pl = plById(curPlaylistId);
  if (!pl) return;
  const songs = pl.songs || [];
  const covers = songs.slice(0, 4).map(s => pic(s.pic)).filter(Boolean);
  $('#plHero').innerHTML =
    '<div class="pl-hero-card">' +
      '<div class="pl-hero-cover">' +
        (covers[0] ? '<img src="' + esc(covers[0]) + '" alt="">' : ico('list')) +
      '</div>' +
      '<div class="pl-hero-info">' +
        '<div class="pl-hero-name">' + esc(pl.name) + '</div>' +
        '<div class="pl-hero-meta">' + songs.length + ' 首歌曲</div>' +
        '<div class="pl-hero-acts">' +
          '<button class="pl-act primary" id="plPlayAll">播放全部</button>' +
          '<button class="pl-act" id="plShuffle">随机播放</button>' +
        '</div>' +
      '</div>' +
    '</div>';
  const el = $('#plSongs');
  el.innerHTML = songs.length ? songs.map((s, i) => resultRow(s, i)).join('') : '<div class="empty">歌单还是空的<br>在歌曲上用「收藏到歌单」添加</div>';

  const pa = $('#plPlayAll');
  if (pa) pa.onclick = () => { if (!songs.length) { toast('歌单是空的'); return; } playSong(songs[0], songs.slice(), 0); };
  const ps = $('#plShuffle');
  if (ps) ps.onclick = () => {
    if (!songs.length) { toast('歌单是空的'); return; }
    mode = 2; $('#btnMode').innerHTML = ico(MODE_ICON[mode]); $('#btnMode').classList.add('active'); store.set('mode', mode);
    const i = Math.floor(Math.random() * songs.length);
    playSong(songs[i], songs.slice(), i);
  };
}

/* ============ 播放倍速 / 定时关闭 ============ */
const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
let sleepTimer = null, sleepEndAt = 0, sleepTick = null;

function applySpeed(v) {
  audio.playbackRate = v;
  const sv = $('#speedVal'); if (sv) sv.textContent = v.toFixed(2).replace(/0$/, '') + 'x';
  const bs = $('#btnSpeed'); if (bs) bs.classList.toggle('on', v !== 1);
  library.settings.speed = v;
  saveLibrary();
  syncSettingsPage();
}
async function pickSpeed() {
  const cur = Number(library.settings.speed) || 1;
  const items = SPEEDS.map(s => ({ text: s + 'x', sub: s === cur ? '当前' : '', icon: s === cur ? 'check' : null }));
  const r = await askPick({ title: '播放速度', items: items });
  if (!r) return;
  const v = SPEEDS[r.index];
  applySpeed(v);
  toast('播放速度 ' + v + 'x');
}
async function pickSleep() {
  const opts = [
    { text: '关闭定时', icon: 'x', v: 0 },
    { text: '10 分钟', icon: 'timer', v: 10 },
    { text: '20 分钟', icon: 'timer', v: 20 },
    { text: '30 分钟', icon: 'timer', v: 30 },
    { text: '60 分钟', icon: 'timer', v: 60 },
    { text: '播完当前这首', icon: 'timer', v: -1 }
  ];
  const r = await askPick({ title: '定时关闭', items: opts });
  if (!r) return;
  const v = opts[r.index].v;
  stopSleep();
  if (v === 0) { toast('已关闭定时'); return; }
  if (v === -1) {
    sleepEndAt = -1;
    const sv = $('#sleepVal'); if (sv) sv.textContent = '本曲后';
    const bs = $('#btnSleep'); if (bs) bs.classList.add('on');
    toast('播完这首后暂停');
    return;
  }
  sleepEndAt = Date.now() + v * 60000;
  const bs2 = $('#btnSleep'); if (bs2) bs2.classList.add('on');
  sleepTick = setInterval(() => {
    const left = Math.max(0, sleepEndAt - Date.now());
    if (left <= 0) { stopSleep(); audio.pause(); setPlaying(false); toast('定时结束，已暂停播放'); return; }
    const m = Math.ceil(left / 60000);
    const sv2 = $('#sleepVal'); if (sv2) sv2.textContent = m + '分';
  }, 1000);
  const sv3 = $('#sleepVal'); if (sv3) sv3.textContent = v + '分';
  toast(v + ' 分钟后暂停');
}
function stopSleep() {
  if (sleepTick) { clearInterval(sleepTick); sleepTick = null; }
  sleepEndAt = 0;
  const v = $('#sleepVal'); if (v) v.textContent = '定时';
  const b = $('#btnSleep'); if (b) b.classList.remove('on');
}

/* ============ 音质偏好 ============ */
const QUALITIES = [
  { v: 'standard', t: '标准' },
  { v: 'higher', t: '较高' },
  { v: 'exhigh', t: '极高' },
  { v: 'lossless', t: '无损' }
];
function qualityLabel(v) {
  const q = QUALITIES.find(x => x.v === v);
  return q ? q.t : '极高';
}
async function pickQuality() {
  const cur = library.settings.quality || 'exhigh';
  const items = QUALITIES.map(q => ({ text: q.t, sub: q.v === cur ? '当前' : '', icon: q.v === cur ? 'check' : null }));
  const r = await askPick({ title: '音质偏好', items: items });
  if (!r) return;
  library.settings.quality = QUALITIES[r.index].v;
  saveLibrary();
  const _qv = $('#qualityVal'); if (_qv) _qv.textContent = qualityLabel(library.settings.quality);
  syncSettingsPage();
  toast('音质设为 ' + qualityLabel(library.settings.quality) + '（下一首生效）');
}

/* ============ 队列编辑 ============ */
function removeFromQueue(i) {
  if (i < 0 || i >= queue.length) return;
  const wasCurrent = i === qIndex;
  queue.splice(i, 1);
  if (wasCurrent) {
    if (!queue.length) { qIndex = -1; current = null; audio.pause(); audio.removeAttribute('src'); updatePlayerUI(); }
    else { qIndex = Math.min(i, queue.length - 1); playSong(queue[qIndex], queue, qIndex); }
  } else if (i < qIndex) qIndex--;
  saveQueue(); renderQueue();
  toast('已从队列移除');
}

/* ============ 评论 ============ */
/* 只有网易云 / QQ 有评论接口；B站视频走它的评论接口但字段不同，
 * 这里统一按「网易云风格」渲染，字段缺失时静默降级。 */
let cmPage = 1, cmHasMore = false, cmLoading = false, cmSong = null, cmSrc = 'nc';

/* 歌词页状态同步：收藏高亮、按钮开关态 */
function syncLyricFav() {
  const b = $('#lyFav');
  if (b) b.classList.toggle('liked', !!(current && isLiked(current.id)));
}
function syncLyricBar() {
  const t = $('#lyToggleTrans');
  const hidden = !!library.settings.hideTrans;
  if (t) t.classList.toggle('on', !hidden);
  // 译文用根节点属性控制，CSS 里一条选择器就够
  document.documentElement.setAttribute('data-hidetrans', hidden ? '1' : '0');
}
function applyLyricSize() {
  const v = Number(library.settings.lyricSize) || 17;
  document.documentElement.style.setProperty('--ly-size', v + 'px');
}
/* 播放页打开、切歌时都同步一次歌词页 */
function syncLyricPage() {
  const t = $('#lyTitle'), m = $('#lpMeta');
  if (t) t.textContent = current ? (current.title || '—') : '—';
  if (m && current) m.textContent = (current.author || '未知歌手') + ' · ' + srcName(songSource(current));
  syncLyricFav(); syncLyricBar(); applyLyricSize();
}

/* 预取评论总数，显示成按钮角标。失败就静默隐藏，不打扰用户 */
let cmCountToken = 0;
async function refreshCommentCount(song) {
  const badge = $('#cmBadge');
  if (!badge) return;
  badge.textContent = '';
  badge.classList.remove('show');
  if (!song) return;
  const src = songSource(song);
  if (src === 'bili') return;                       // B站没有评论接口
  const token = ++cmCountToken;
  const isNc = src === 'nc' || src === 'netease';
  const rawId = String(song.id).replace(/^(nc|qq)-/, '');
  try {
    const r = await api('/api/' + (isNc ? 'nc/comments' : 'qq/comments') + '?id=' +
      encodeURIComponent(rawId) + '&page=1');
    if (token !== cmCountToken) return;              // 期间又切歌了，丢弃旧结果
    const total = r && (r.total != null ? r.total : (r.list || []).length);
    if (total > 0) {
      badge.textContent = total > 999 ? Math.round(total / 1000) + 'k' : String(total);
      badge.classList.add('show');
    }
  } catch (e) { /* 静默 */ }
}

async function openComments(song) {
  if (!song) { toast('先播放一首歌'); return; }
  const src = songSource(song);
  if (src === 'bili') { toast('B站歌曲暂不支持评论'); return; }
  cmSong = song; cmSrc = src; cmPage = 1; cmHasMore = false;
  $('#cmCount').textContent = '';
  $('#cmList').innerHTML = '<div class="loading-tip">正在加载评论…</div>';
  // 用浮层而不是页面跳转：播放页 z-index 高于普通页面，跳页会被整个盖住
  const sheet = $('#cmSheet');
  if (sheet) sheet.classList.add('open');
  await loadComments(false);
}
function closeComments() {
  const sheet = $('#cmSheet');
  if (sheet) sheet.classList.remove('open');
}

async function loadComments(append) {
  if (!cmSong || cmLoading) return;
  cmLoading = true;
  const rawId = String(cmSong.id).replace(/^(nc|qq)-/, '');
  // songSource 返回的是 'netease'/'qq'/'bili'，这里统一成接口前缀
  const isNc = cmSrc === 'nc' || cmSrc === 'netease';
  const url = '/api/' + (isNc ? 'nc/comments' : 'qq/comments') + '?id=' +
    encodeURIComponent(rawId) + '&page=' + cmPage;
  const r = await api(url);
  const list = (r && (r.list || r.comments)) || [];
  cmHasMore = !!(r && (r.hasMore || r.more)) || list.length >= 20;
  cmLoading = false;

  const el = $('#cmList');
  if (!append) el.innerHTML = '';
  if (!list.length && !append) { el.innerHTML = '<div class="empty">还没有评论</div>'; return; }
  if (r && r.total != null) $('#cmCount').textContent = r.total + ' 条';

  el.insertAdjacentHTML('beforeend', list.map(c => {
    const replies = (c.replies || []).slice(0, 3).map(rp =>
      '<div class="cm-reply"><b>' + esc(rp.user || '') + '：</b>' + esc(rp.text || '') + '</div>').join('');
    const liked = c.like || c.likedCount || c.likeCount || 0;
    return '<div class="cm-item">' +
      '<div class="cm-avatar">' + (c.avatar ? '<img src="' + esc(pic(c.avatar)) + '" alt="">' : '') + '</div>' +
      '<div class="cm-main"><div class="cm-user">' + esc(c.user || '匿名') + '</div>' +
        '<div class="cm-text">' + esc(c.text || '') + '</div>' +
        (liked ? '<div class="cm-meta"><span>♥ ' + liked + '</span>' + (c.time ? '<span>' + esc(c.time) + '</span>' : '') + '</div>' : '') +
        (replies ? '<div class="cm-replies">' + replies + '</div>' : '') +
      '</div></div>';
  }).join(''));

  if (cmHasMore) {
    el.insertAdjacentHTML('beforeend', '<div class="search-more" id="cmMore"><button>加载更多评论</button></div>');
    $('#cmMore').querySelector('button').onclick = () => { cmPage++; loadComments(true); };
  } else {
    const m = $('#cmMore'); if (m) m.remove();
  }
}

/* ============ 导入歌单（从网易云 / QQ 音乐账号里搬过来） ============
 * 与 PC 端同一套思路：读账号下的歌单列表 → 勾选 → 拉每张歌单的歌曲 →
 * 存成本地歌单。歌曲保留原始来源前缀（nc-/qq-），
 * 这样播放时若原平台放不了，换源逻辑还能按歌名去 B 站找替代。
 */
let impSrc = 'nc';
let impPicked = new Set();

async function openImport(src) {
  impSrc = src || 'nc';
  impPicked = new Set();
  showPage('import', true);
  renderImportHeader();
  await loadImportList();
}

function renderImportHeader() {
  $('#impTitle').textContent = impSrc === 'nc' ? '导入网易云歌单' : '导入QQ音乐歌单';
  $('#impSwitch').textContent = impSrc === 'nc' ? '切到QQ音乐' : '切到网易云';
  $('#impTip').textContent = '勾选后导入到本机；原平台放不了的歌会自动去 B 站找替代音源';
  $('#impSel').textContent = '已选 0 个';
}

async function loadImportList() {
  const el = $('#impList');
  el.innerHTML = '<div class="loading-tip">正在读取歌单…</div>';
  const url = impSrc === 'nc' ? '/api/nc/user-playlists' : '/api/qq/playlists';
  let r = null;
  try { r = await api(url); } catch (e) { r = null; }

  if (!r || (r.code !== 0 && !Array.isArray(r.list))) {
    const platform = impSrc === 'nc' ? '网易云' : 'QQ音乐';
    el.innerHTML = '<div class="empty">' + esc((r && r.message) || '读取失败') +
      '<br><br>请先在「设置 → 账号」里登录' + platform + '</div>';
    return;
  }
  const list = (r.list || []).filter(p => p && p.id);
  if (!list.length) { el.innerHTML = '<div class="empty">这个账号下还没有歌单</div>'; return; }

  el.innerHTML = list.map(p =>
    '<div class="imp-row" data-id="' + esc(String(p.id)) + '" data-name="' + esc(p.name || '') + '">' +
      '<div class="imp-cover">' + (p.cover ? '<img src="' + esc(pic(p.cover)) + '" alt="">' : ico('music')) + '</div>' +
      '<div class="imp-info"><div class="imp-name">' + esc(p.name || '未命名') + '</div>' +
        '<div class="imp-count">' + (p.count || 0) + ' 首</div></div>' +
      '<div class="imp-check"></div>' +
    '</div>').join('');

  $$('#impList .imp-row').forEach(row => {
    row.onclick = () => {
      const id = row.dataset.id;
      if (impPicked.has(id)) { impPicked.delete(id); row.classList.remove('on'); }
      else { impPicked.add(id); row.classList.add('on'); }
      syncImpSel();
    };
  });
  syncImpSel();
}

function syncImpSel() {
  const total = $$('#impList .imp-row').length;
  const n = impPicked.size;
  $('#impSel').textContent = '已选 ' + n + ' 个';
  $('#impAll').textContent = (total && n === total) ? '取消全选' : '全选';
}

function toggleImpAll() {
  const rows = $$('#impList .imp-row');
  const allOn = rows.length && impPicked.size === rows.length;
  impPicked = new Set(allOn ? [] : rows.map(r => r.dataset.id));
  rows.forEach(r => r.classList.toggle('on', !allOn));
  syncImpSel();
}

async function doImport() {
  if (!impPicked.size) { toast('先勾选要导入的歌单'); return; }
  const btn = $('#impDo');
  const ids = Array.from(impPicked);
  btn.disabled = true;
  let done = 0, songs = 0;
  try {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const row = $('#impList .imp-row[data-id="' + CSS_ESC(id) + '"]');
      const name = (row && row.dataset.name) || ('导入歌单 ' + (i + 1));
      btn.textContent = '导入 ' + (i + 1) + '/' + ids.length;
      const url = impSrc === 'nc'
        ? '/api/nc/playlist?id=' + encodeURIComponent(id)
        : '/api/qq/playlist?id=' + encodeURIComponent(id);
      let r = null;
      try { r = await api(url); } catch (e) { r = null; }
      const raw = ((r && r.list) || []).filter(s => s && s.id);
      if (!raw.length) continue;
      const pl = { id: 'pl-' + Date.now() + '-' + i, name: name, songs: raw, at: Date.now(), imported: impSrc };
      ensurePlaylists().unshift(pl);
      done++; songs += raw.length;
    }
    saveLibrary();
    renderPlaylistChips();
    btn.textContent = '导入';
    btn.disabled = false;
    if (done) {
      toast('已导入 ' + done + ' 个歌单，共 ' + songs + ' 首');
      showPage('mine');
    } else {
      toast('这些歌单里没有可导入的歌曲');
    }
  } catch (e) {
    btn.textContent = '导入';
    btn.disabled = false;
    toast('导入失败：' + e.message);
  }
}

// CSS 属性选择器里 id 可能含引号/反斜杠，转义一下
function CSS_ESC(s) { return String(s).replace(/["\\]/g, '\\$&'); }

/* ============ 偏好设置 ============ */
const SRC_LABEL = { bili: 'B站', nc: '网易云', qq: 'QQ音乐' };
function applyTheme() {
  const th = library.settings.theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = th;
  const v = $('#themeVal'); if (v) v.textContent = th === 'light' ? '浅色' : '深色';
  saveLibrary();
}
function toggleTheme() {
  library.settings.theme = library.settings.theme === 'light' ? 'dark' : 'light';
  applyTheme();
  syncSettingsPage();
  toast('已切换到' + (library.settings.theme === 'light' ? '浅色' : '深色') + '主题');
}
function showSourceSetting() {
  // 轻量轮转：点一次在 [三源, 仅B站, 仅网易云, 仅QQ音乐] 间循环，够用且直观
  const picked = library.settings.radioSource;
  const presets = [
    { list: ['bili', 'nc', 'qq'], label: '三源' },
    { list: ['bili'], label: '仅B站' },
    { list: ['nc'], label: '仅网易云' },
    { list: ['qq'], label: '仅QQ音乐' }
  ];
  let idx = presets.findIndex(p => p.list.slice().sort().join() === picked.slice().sort().join());
  idx = (idx + 1) % presets.length;
  library.settings.radioSource = presets[idx].list.slice();
  saveLibrary();
  const v = $('#sourceVal'); if (v) v.textContent = presets[idx].label;
  syncSettingsPage();
  toast('推荐音源：' + presets[idx].label);
  loadRec(true); // 立即按新音源刷新推荐
}
/* 检查更新（安卓版）
 *
 * PC 版走引擎的 /api/update/check：那是「下载 exe → 自替换 → 重启」的桌面更新器，
 * UpdateManager 只在 WinUI 外壳里注册，安卓端根本没挂，所以请求会 404「接口不存在」。
 * 安卓的更新形态是「下载 APK 手动安装」，这里直接查 GitHub Release：
 *   直连失败 → 退回本机代理（桌面调试时用得上）→ 再失败才报错。
 */
/* 发版仓库分工（不要合并！）：
 *   安卓 → huazhuangwuhui/orange-music-Android   （tag 形如 v1.13.1.0-android）
 *   PC   → huazhuangwuhui/orange-music           （msix / portable.zip）
 * 安卓端只能查安卓仓库：主仓库里的版本号是 PC 的，
 * 混着查会拿 PC 的 tag 跟安卓版本比，判断就乱了。
 */
const GH_REPO = 'huazhuangwuhui/orange-music-Android';

// 版本号比较：把 "1.11.0" / "v1.11.0-android" 拆成数字数组逐位比
function cmpVer(a, b) {
  const norm = s => String(s || '').match(/\d+/g) || [];
  const x = norm(a), y = norm(b);
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const xi = Number(x[i] || 0), yi = Number(y[i] || 0);
    if (xi !== yi) return xi > yi ? 1 : -1;
  }
  return 0;
}

async function checkUpdate() {
  const v = $('#updateVal');
  if (v) v.textContent = '检查中…';

  let rel = null, err = '';
  // 1) 直连 GitHub API
  try {
    const r = await fetch('https://api.github.com/repos/' + GH_REPO + '/releases/latest', {
      headers: { Accept: 'application/vnd.github+json' }
    });
    if (r.ok) rel = await r.json();
    else err = 'HTTP ' + r.status;
  } catch (e) { err = e.message; }

  // 2) 直连被墙/被拦时，退回本机代理（引擎里的 /img 代理只处理图片，这里用 PC 的 check 兜底）
  if (!rel) {
    try {
      const r2 = await api('/api/update/check?repo=' + encodeURIComponent(GH_REPO));
      if (r2 && r2.ok && r2.tag) { rel = { tag_name: r2.tag, html_url: r2.page, body: r2.note || '' }; }
    } catch (e) {}
  }

  if (!rel || !rel.tag_name) {
    if (v) v.textContent = '检查失败';
    toast('连不上 GitHub，稍后再试' + (err ? '（' + err + '）' : ''));
    return;
  }

  const remoteTag = rel.tag_name;
  let localVer = '';
  try {
    const lv = await api('/api/version');
    localVer = (lv && lv.version) || '';
  } catch (e) {}

  const hasNew = cmpVer(remoteTag, localVer) > 0;
  if (v) v.textContent = hasNew ? ('有新版本 ' + remoteTag) : '已是最新';

  // 找出 APK 资产
  const apk = (rel.assets || []).find(a => /\.apk$/i.test(a.name || ''));
  const notes = String(rel.body || '').slice(0, 200);

  await askConfirm({
    title: hasNew ? '发现新版本 ' + remoteTag : '已是最新版本',
    message: hasNew
      ? '当前版本：' + (localVer || '未知') + '\n最新版本：' + remoteTag +
        (apk ? '\n\n安装包大小 ' + (apk.size / 1048576).toFixed(1) + ' MB' : '') +
        (notes ? '\n\n' + notes + '…' : '')
      : '当前已是最新版本（' + (localVer || remoteTag) + '）。',
    ok: hasNew ? '去下载' : '知道了'
  }).then(ok => {
    if (ok && hasNew) doAppUpdate(apk ? apk.browser_download_url : rel.html_url, remoteTag, apk ? apk.name : '', apk ? apk.size : 0);
  });
}

/* 应用内更新：交给系统 DownloadManager 下载，下完自动拉起安装器。
 *
 * 不跳浏览器：那样用户得自己去通知栏找 apk 再点，多三四步还容易找不到。
 * 也不用自己写下载：DownloadManager 在系统进程里下，切后台/App 被杀都能续，
 * 自带通知栏进度与断点续传（PC 端的 UpdateManager 也是一样的思路：引擎内部下，不交给浏览器）。
 * 原生侧见 android/CzUpdater.cs。 */
function doAppUpdate(url, tag, assetName, expectedSize) {
  const ver = String(tag || '').replace(/^v/, '').replace(/[^0-9.]/g, '') || 'latest';
  const fileName = 'orangejuice-' + ver + '.apk';

  if (window.czUpdate) {
    try {
      window.czUpdate.start(url, fileName, '正在下载 ' + (tag || '更新'), expectedSize || 0);
      toast('已开始下载，进度可在通知栏查看');
      pollInstall();
    } catch (e) {
      toast('启动下载失败：' + e.message);
    }
    return;
  }
  // 没有原生桥（浏览器调试）才退化成新窗口
  window.open(url, '_blank');
}

/* 下载完成后主动查一次，找到就拉安装器。
 * 不能只靠原生 BroadcastReceiver：Android 8+ 对隐式广播有限制，
 * 后台时收不到 ACTION_DOWNLOAD_COMPLETE，下载完了却毫无反应。
 * 这里每 3 秒问一次系统下载目录，找到"已下好且未安装"就交给原生装。 */
function pollInstall() {
  let n = 0;
  const timer = setInterval(() => {
    n++;
    try {
      if (window.czUpdate && window.czUpdate.checkPending()) { clearInterval(timer); return; }
    } catch (e) {}
    if (n > 200) clearInterval(timer);   // 最多盯 10 分钟
  }, 3000);
}

/* 设置页里的值统一刷一遍：设置页在「我的」旁边，可能随时切过去看 */
function syncSettingsPage() {
  const th = $('#themeVal2');
  if (th) th.textContent = (document.documentElement.dataset.theme === 'light') ? '浅色' : '深色';
  const sv = $('#sourceVal2');
  if (sv) {
    const all = ['bili', 'nc', 'qq'].sort().join();
    const cur = (library.settings.radioSource || []).slice().sort().join();
    sv.textContent = cur === all ? '三源'
      : ((library.settings.radioSource || []).length === 1 ? (SRC_LABEL[library.settings.radioSource[0]] || '自定义') : '自定义');
  }
  const qv = $('#qualityVal2');
  if (qv) qv.textContent = qualityLabel(library.settings.quality || 'exhigh');
  const sp = $('#speedVal2');
  if (sp) sp.textContent = (Number(library.settings.speed) || 1).toFixed(2).replace(/0$/, '') + 'x';
  const lv = $('#loginVal2');
  if (lv) {
    const on = Object.values(loginStates || {}).filter(Boolean).length;
    lv.textContent = on ? ('已登录 ' + on + ' 个平台') : '未登录';
  }
  const vt = $('#versionTip2');
  if (vt) {
    const v1 = $('#versionTip');
    if (v1 && v1.textContent) vt.textContent = v1.textContent;
  }
}

/* 退出单个平台 */
async function logoutOne(src) {
  const meta = LOGIN_SOURCES.find(s => s.k === src) || { name: '该平台' };
  const ok = await askConfirm({
    title: '退出登录',
    message: '确定要退出' + meta.name + '账号吗？\n本地的歌单、收藏和播放记录不受影响。',
    ok: '退出', danger: true
  });
  if (!ok) return;
  const ep = src === 'nc' ? '/api/nc/logout' : src === 'qq' ? '/api/qq/logout' : '/api/logout';
  try { await api(ep); } catch (e) {}
  await syncLogin();
  loadLogin(src);
  toast('已退出' + meta.name);
}

/* 退出全部账号：三个源各调一次退出接口，再刷新登录态 */
async function logoutAll() {
  const ok = await askConfirm({
    title: '退出全部账号',
    message: '将退出网易云、QQ音乐、B站三个平台的登录。\n本地的歌单、收藏和播放记录不受影响。',
    ok: '退出', danger: true
  });
  if (!ok) return;
  const apis = ['/api/nc/logout', '/api/qq/logout', '/api/logout'];
  for (const u of apis) { try { await api(u); } catch (e) {} }
  await syncLogin();
  toast('已退出全部账号');
}

/* ============ 页面导航 ============ */
function showPage(name, push) {
  $$('.page').forEach(p => p.classList.toggle('active', p.id === 'page-' + name));
  $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.page === name));
  if (push && backStack[backStack.length - 1] !== name) backStack.push(name);
  if (name === 'home' || name === 'mine' || name === 'settings') backStack = [name];
  if (name === 'settings') syncSettingsPage();
  // 导入页有自己的底部操作条，隐藏全局 tabbar 与迷你播放条
  document.body.classList.toggle('import-open', name === 'import');
  const scroller = $('#page-' + name + (name === 'home' ? '' : '') + ' .page-scroll') || $('#homeScroll');
}
function goBack() {
  if (playerOpen) { closePlayer(); return; }
  if ($('#queueSheet').classList.contains('open')) { closeQueue(); return; }
  if ($('#loginSheet').classList.contains('open')) { closeLogin(); return; }
  const active = $('.page.active');
  if (active && active.id !== 'page-home' && active.id !== 'page-search' && active.id !== 'page-mine') {
    showPage('home'); return;
  }
  window.czDoubleBack && window.czDoubleBack();
}

/* ============ 音频事件 ============ */
audio.addEventListener('timeupdate', () => {
  const d = audio.duration || 0, c = audio.currentTime || 0;
  if (!seekDragging) {
    $('#seekCur').textContent = secStr(c);
    $('#seekBar').value = d ? Math.round(c / d * 1000) : 0;
  }
  $('#miniProgressFill').style.width = (d ? c / d * 100 : 0) + '%';
  if (Math.floor(c) % 2 === 0) updateLyric(c);
});
audio.addEventListener('loadedmetadata', () => { $('#seekDur').textContent = secStr(audio.duration); });
audio.addEventListener('play', () => setPlaying(true));
audio.addEventListener('pause', () => setPlaying(false));
audio.addEventListener('ended', () => {
  // 定时播放选了「播完本曲」：这一首结束就停，不自动切下一首
  if (sleepEndAt === -1) { stopSleep(); setPlaying(false); toast('本曲已播完，定时结束'); return; }
  next(false);
});
audio.addEventListener('error', () => { if (audio.src) toast('音频加载失败'); });

/* ============ 事件绑定 ============ */
function bind() {
  // 底部 tab
  $$('.tab').forEach(t => t.onclick = () => showPage(t.dataset.page));
  // 返回
  $$('[data-back]').forEach(b => b.onclick = () => showPage('home'));
  // 搜索
  $('#heroSearch').onclick = () => { showPage('search'); setTimeout(() => $('#searchInput').focus(), 200); };
  $('#searchInput').addEventListener('input', e => {
    searchKeyword = e.target.value;
    $('#searchClear').classList.toggle('show', !!searchKeyword);
    if (!searchKeyword) { searchResults = []; $('#hotWords').innerHTML = ''; renderSearch(); }
  });
  $('#searchInput').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doSearch(false); } });
  $('#searchClear').onclick = () => { $('#searchInput').value = ''; searchKeyword = ''; $('#searchClear').classList.remove('show'); searchResults = []; renderSearch(); };
  $$('#searchSrc button').forEach(b => b.onclick = () => {
    $$('#searchSrc button').forEach(x => x.classList.remove('active')); b.classList.add('active');
    searchSrc = b.dataset.src;
    // B站没有歌单/歌手搜索，切到 B站时强制回到歌曲并隐藏分类栏
    syncSearchKindVisibility();
    if (searchSrc === 'bili' && searchKind !== 'song') {
      searchKind = 'song';
      $$('#searchKind button').forEach(x => x.classList.toggle('active', x.dataset.kind === 'song'));
    }
    if (searchKeyword) doSearch(false);
  });
  $$('#searchKind button').forEach(b => b.onclick = () => {
    $$('#searchKind button').forEach(x => x.classList.remove('active')); b.classList.add('active');
    searchKind = b.dataset.kind;
    if (searchKeyword) doSearch(false);
  });
  // 搜索结果里的歌单 / 歌手点击
  $('#searchList').addEventListener('click', e => {
    const pl = e.target.closest('[data-ncpl]');
    if (pl) { openRemotePlaylist(pl.dataset.src || 'nc', pl.dataset.ncpl); return; }
    const ar = e.target.closest('[data-ar]');
    if (ar) { openArtist(ar.dataset.src || 'nc', ar.dataset.ar); }
  });
  // 榜单 tab
  $$('#rankTabs button').forEach(b => b.onclick = () => {
    $$('#rankTabs button').forEach(x => x.classList.remove('active')); b.classList.add('active');
    loadRank(b.dataset.src);
  });
  $('#rankRefresh').onclick = rankNextBatch;
  // 加载更多：本地榜单数据用尽时，引导去该源的完整榜单（网易云/QQ 有完整歌单）
  $('#rankMoreBtn').onclick = () => {
    if (rankOffset + rankLimit < rankAll.length) { rankLimit += 20; applyRankOffset(); return; }
    if (rankSrc === 'nc') { openRemotePlaylist('nc', '3778678'); return; }
    if (rankSrc === 'qq') { openRemotePlaylist('qq', '26'); return; }
    toast('已经是全部内容了');
  };
  // 推荐换一批
  $('#recRefresh').onclick = () => { toast('已刷新推荐'); loadRec(true); };
  // 快捷入口
  $$('[data-go]').forEach(b => b.onclick = () => openList(b.dataset.go));
  $('#quickRandom').onclick = randomPlay;
  // 列表清空
  $('#listClear').onclick = () => {
    if (listKind !== 'history') return;
    library.history = []; saveLibrary(); renderListPage(); toast('已清空播放记录');
  };
  // 迷你播放条
  $('#miniPlay').onclick = togglePlay;
  $('#miniLike').onclick = () => toggleLike(current);
  $('#miniList').onclick = openQueue;
  $('#miniCover').onclick = openPlayer;
  $('.mini-info').onclick = openPlayer;
  // 播放页
  $('#playerClose').onclick = closePlayer;
  $('#btnPlay').onclick = togglePlay;
  $('#btnPrev').onclick = prev;
  $('#btnNext').onclick = () => next(true);
  $('#btnMode').onclick = cycleMode;
  $('#btnFav').onclick = () => toggleLike(current);
  $('#playerLyric').onclick = e => {
    const line = e.target.closest('.lyric-line');
    if (line && audio.duration) {
      // 歌词时间要减掉偏移量，才是音频里对应的真实位置
      audio.currentTime = Math.max(0, (Number(line.dataset.t) || 0) - lyricOffset());
      toast('已跳转');
    }
  };
  // 播放页「更多」：队列 + 歌词操作
  bindSwipe();
  $('#playerMore').onclick = () => {
    // 低频操作都收在这里：主界面只留播放键 + 爱心 + 评论
    const spd = Number(library.settings.speed) || 1;
    askPick({
      title: '更多',
      items: [
        { text: '收藏到歌单', icon: 'add-list' },
        { text: '播放速度', icon: 'gauge', sub: spd.toFixed(2).replace(/0$/, '') + 'x' },
        { text: '定时关闭', icon: 'timer', sub: (library.settings.sleepMin ? library.settings.sleepMin + ' 分钟' : '未开启') },
        { text: '播放队列', icon: 'list' },
        { text: '查看评论', icon: 'comment' },
        { text: '重新匹配歌词', icon: 'lyric' },
        { text: '歌词偏移', icon: 'timer', sub: (lyricOffset() > 0 ? '+' : '') + lyricOffset().toFixed(1) + 's' },
        { text: '清除当前歌词', icon: 'trash-sm' }
      ]
    }).then(r => {
      if (!r) return;
      switch (r.index) {
        case 0: addSongToPlaylist(current); break;
        case 1: pickSpeed(); break;
        case 2: pickSleep(); break;
        case 3: openQueue(); break;
        case 4: openComments(current); break;
        case 5: rematchLyric(); break;
        case 6: adjustLyricOffset(); break;
        case 7: clearLyrics(); break;
      }
    });
  };
  // 主界面上的评论按钮
  $('#btnCm').onclick = () => openComments(current);
  $('#cmClose').onclick = closeComments;
  const _dl = $('#btnDownload');
  if (_dl) _dl.onclick = () => toast('下载功能开发中');
  // 右侧播放列表按钮：直接开队列抽屉
  $('#btnQueue').onclick = openQueue;
  // ---- 歌词页底部功能条 ----
  $('#lyFav').onclick = () => { toggleLike(current); syncLyricFav(); };
  $('#lyMore').onclick = () => { $('#playerMore').click(); };        // 复用同一个「更多」菜单
  $('#lyPlay').onclick = togglePlay;
  $('#lyToggleTrans').onclick = () => {
    library.settings.hideTrans = !library.settings.hideTrans;
    saveLibrary(); syncLyricBar(); updateLyric(audio.currentTime, true);
  };
  $('#lyFont').onclick = () => {
    const sizes = [15, 17, 19, 22];
    const cur = Number(library.settings.lyricSize) || 17;
    const idx = (sizes.indexOf(cur) + 1) % sizes.length;
    library.settings.lyricSize = sizes[idx];
    saveLibrary(); applyLyricSize(); syncLyricBar();
    toast('歌词字号 ' + sizes[idx]);
  };
  $('#lyOffset').onclick = adjustLyricOffset;
  // 音效按钮：只负责音质（播放速度已经在右上角「…」菜单里）
  $('#btnEffect').onclick = () => pickQuality();
  // 进度拖动
  const seek = $('#seekBar');
  seek.addEventListener('input', () => { seekDragging = true; $('#seekCur').textContent = secStr(audio.duration * seek.value / 1000); });
  seek.addEventListener('change', () => { if (audio.duration) audio.currentTime = audio.duration * seek.value / 1000; seekDragging = false; });
  // 队列
  $('#miniList').onclick = openQueue;
  $('#queueClose').onclick = closeQueue;
  $('#queueMask').onclick = closeQueue;
  $('#queueList').onclick = e => {
    const del = e.target.closest('[data-qdel]');
    if (del) { e.stopPropagation(); removeFromQueue(Number(del.dataset.qdel)); return; }
    const row = e.target.closest('[data-qi]'); if (!row) return;
    const i = Number(row.dataset.qi); playSong(queue[i], queue, i);
  };
  // 登录
  $('#btnUser').onclick = openLogin;
  const _bl = $('#btnLogin'); if (_bl) _bl.onclick = openLogin;   // 账号栏已移除，保留兼容
  $('#loginClose').onclick = closeLogin;
  $('#loginMask').onclick = closeLogin;
  $$('#loginTabs button').forEach(b => b.onclick = () => {
    $$('#loginTabs button').forEach(x => x.classList.remove('active')); b.classList.add('active'); loadLogin(b.dataset.src);
  });
  // 偏好设置：换肤 / 推荐音源 / 检查更新
  // 设置页
  $('#setTheme2').onclick = toggleTheme;
  $('#setSource2').onclick = showSourceSetting;
  $('#setQuality2').onclick = pickQuality;
  $('#setSpeed2').onclick = pickSpeed;
  $('#setUpdate2').onclick = checkUpdate;
  $('#setLogin2').onclick = () => openLogin();
  $('#setLogout2').onclick = logoutAll;
  // 歌单
  $('#btnNewPlaylist').onclick = createPlaylist;
  // 歌单来源筛选
  $$('#plFilter .pl-f').forEach(b => {
    b.onclick = () => { plFilter = b.dataset.f; renderPlaylistChips(); };
  });
  const u2 = $('#btnUser2');
  if (u2) u2.onclick = () => openLogin();
  // 导入歌单：先选平台（有登录的优先），再进导入页
  $('#btnImportPlaylist').onclick = () => openImport(loginStates.nc ? 'nc' : (loginStates.qq ? 'qq' : 'nc'));
  $('#impSwitch').onclick = () => { impSrc = impSrc === 'nc' ? 'qq' : 'nc'; impPicked = new Set(); renderImportHeader(); loadImportList(); };
  $('#impAll').onclick = toggleImpAll;
  $('#impDo').onclick = doImport;
  // 歌单卡片现在是 .pl-grid 里逐个绑定 onclick（见 renderPlaylistChips），
  // 原来那层 chips 容器已删除，这段委托一并移除。
  $('#plEdit').onclick = () => {
    if (!curPlaylistId) return;
    askPick({
      title: '歌单操作',
      items: [{ text: '重命名', icon: 'source' }, { text: '删除歌单', icon: 'trash-sm' }]
    }).then(r => {
      if (!r) return;
      if (r.index === 0) renamePlaylist(curPlaylistId);
      else deletePlaylist(curPlaylistId);
    });
  };
  // 播放器副控制
  // 每日推荐
  // 弹窗遮罩
  $('#dlgMask').onclick = () => closeDlg(null);
  // 播放列表点击（事件委托到页面容器）
  $('#pages').addEventListener('click', e => {
    // 三点菜单：先于行点击处理，否则会直接开始播放
    const moreBtn = e.target.closest('[data-more]');
    if (moreBtn) {
      e.stopPropagation();
      e.preventDefault();
      const id = moreBtn.dataset.more;
      const s = findSong(id);
      openSongMenu(s || { id });
      return;
    }
    const likeBtn = e.target.closest('[data-like]');
    if (likeBtn) {
      e.stopPropagation();
      const id = likeBtn.dataset.like;
      const s = findSong(id) || { id };
      toggleLike(s);
      // 就地刷新所有同名 like 按钮
      $$('[data-like="' + CSS.escape(id) + '"]').forEach(b => b.classList.toggle('liked', isLiked(id)));
      return;
    }
    const row = e.target.closest('[data-play]');
    if (row) {
      const id = row.dataset.play;
      let view = 'queue';
      if (row.closest('#recTrack')) view = 'rec';
      else if (row.closest('#rankList')) view = 'rank';
      else if (row.closest('#searchList')) view = 'search';
      else if (row.closest('#plSongs')) view = 'playlist';
      else if (row.closest('#listContent')) view = 'list';
      playFrom(view, id);
    }
  });
}
function findSong(id) {
  const pools = [current, ...queue, ...recCache, ...rankCache, ...searchResults,
                 ...(library.favorites || []), ...(library.history || [])];
  // 歌单里的歌也要能找到，否则从歌单点三点菜单会拿不到歌曲信息
  (library.playlists || []).forEach(p => pools.push(...(p.songs || [])));
  return pools.find(s => s && s.id === id);
}
function randomPlay() {
  const pool = rankCache.length ? rankCache : (library.favorites.length ? library.favorites : queue);
  if (!pool.length) { toast('还没有可播放的歌曲'); return; }
  const i = Math.floor(Math.random() * pool.length);
  playSong(pool[i], pool.slice(), i);
}

/* ============ 启动 ============ */
// 调试用：在页面上角显示视口信息，方便排查 WebView 缩放导致的点击偏移
function showDebugHud() {
  if (!/[?&]debug=1/.test(location.search)) return;
  const d = document.createElement('div');
  d.style.cssText = 'position:fixed;left:0;top:0;z-index:9999;background:#000c;color:#0f0;font:11px monospace;padding:4px 6px;pointer-events:none;white-space:pre';
  d.textContent = 'iw=' + innerWidth + ' ih=' + innerHeight + '\ndpr=' + devicePixelRatio;
  document.body.appendChild(d);
}

function restore() {
  // P0 核心：页面重建后，若之前在播放，恢复 current 并续播到上次的进度
  const savedTime = store.get('time', 0);
  if (current) {
    updatePlayerUI();
    renderQueue();
    if (savedTime > 0 && audio.src) { /* src 会被重新解析，见下 */ }
  }
  $('#btnMode').innerHTML = ico(MODE_ICON[mode]);
  $('#btnMode').classList.toggle('active', mode !== 0);
}
async function boot() {
  // 关键：单步失败不能中断整条启动链。
  // 之前 bind() 里有个元素被删掉，抛 null 异常直接让后面的 loadRec 全部没执行，
  // 表现就是"页面能开但什么都加载不出来"。
  try { bind(); } catch (e) { console.warn('bind 部分失败', e); }
  restore();
  applyTheme();
  // 设置项初始值
  const sv = $('#sourceVal');
  if (sv) {
    const p = library.settings.radioSource.slice().sort().join();
    sv.textContent = p === ['bili','nc','qq'].sort().join() ? '三源'
      : (library.settings.radioSource.length === 1 ? (SRC_LABEL[library.settings.radioSource[0]] || '自定义') : '自定义');
  }
  const qv = $('#qualityVal'); if (qv) qv.textContent = qualityLabel(library.settings.quality || 'exhigh');
  applySpeed(Number(library.settings.speed) || 1);
  renderPlaylistChips();
  syncSearchKindVisibility();
  syncSettingsPage();
  // 缓存推荐/榜单供点击播放用（推荐按用户设置的音源取）
  try { await loadRec(false); } catch (e) { console.warn('loadRec 失败', e); }
  try { await loadRank('bili'); } catch (e) { console.warn('loadRank 失败', e); }
  syncLogin();
  api('/api/version').then(v => { const _vt = $('#versionTip'); if (v && v.version && _vt) _vt.textContent = '橙汁音乐 · 安卓版 ' + v.version; }).catch(() => {});
  const _f = $('#mineFavNum'); if (_f) _f.textContent = library.favorites.length;
  const _h = $('#mineHistNum'); if (_h) _h.textContent = library.history.length;
  // ---- 冷启动恢复（对齐 PC 端）----
  // 规则：
  //   1) 有上次播放的歌 → 把它和整个队列都恢复，并续播到上次进度；
  //      上次是暂停的就保持暂停，别一开 App 就出声。
  //   2) 没有（第一次装）→ 从推荐里挑第一首**只装载不播放**，让播放条有内容。
  const savedTime = store.get('time', 0);
  const wasPlaying = store.get('wasPlaying', false);
  if (current && current.id) {
    playSong(current, (queue && queue.length) ? queue : [current], qIndex);
    const wait = setInterval(() => {
      if (audio.readyState >= 1 && isFinite(audio.duration)) {
        if (savedTime > 0 && savedTime < audio.duration - 1) audio.currentTime = savedTime;
        // 上次没在播就手动暂停（playSong 里会尝试自动播）
        if (!wasPlaying) { audio.pause(); setPlaying(false); }
        clearInterval(wait);
      }
    }, 200);
    setTimeout(() => {
      clearInterval(wait);
      if (!wasPlaying) { audio.pause(); setPlaying(false); }
    }, 8000);
  } else if (recCache && recCache.length) {
    // 首次打开：装载推荐第一首，不播放
    const s0 = recCache[0];
    current = s0;
    queue = recCache.slice();
    qIndex = 0;
    store.set('current', current);
    store.set('queue', queue);
    store.set('qIndex', 0);
    store.set('wasPlaying', false);
    updatePlayerUI();
    renderQueue();
  }
  hideBoot();
}

/* 启动屏淡出：至少展示 900ms（让品牌动画走完），最多兜底 4s，
   避免网络慢时一直卡在启动屏 */
let bootHidden = false;
function hideBoot() {
  if (bootHidden) return;
  bootHidden = true;
  const el = $('#boot');
  if (!el) return;
  const shown = performance.now();
  const wait = Math.max(0, 900 - shown);
  setTimeout(() => {
    el.classList.add('hide');
    setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 600);
  }, wait);
}
// 兜底：4 秒内无论数据有没有回来，都不让用户盯着启动屏
setTimeout(hideBoot, 4000);
// 保存播放进度 + 是否在播，供页面重建恢复
setInterval(() => {
  if (current) { store.set('time', audio.currentTime || 0); store.set('wasPlaying', !audio.paused); }
}, 2000);
window.addEventListener('pagehide', () => {
  store.set('time', audio.currentTime || 0);
  store.set('wasPlaying', !audio.paused);
  store.set('queue', queue); store.set('qIndex', qIndex); store.set('current', current);
});
// 供安卓返回键调用
window.czAndroidBack = function () { goBack(); return true; };
window.czDoubleBack = function () {};
boot();
showDebugHud();
