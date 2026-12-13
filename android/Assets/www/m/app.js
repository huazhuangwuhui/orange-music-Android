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
const store = {
  get(k, def) { try { const v = localStorage.getItem('cz_' + k); return v == null ? def : JSON.parse(v); } catch (e) { return def; } },
  set(k, v) { try { localStorage.setItem('cz_' + k, JSON.stringify(v)); } catch (e) {} }
};
let library = store.get('library', null) || { favorites: [], history: [], playlists: [], settings: {} };
let queue = store.get('queue', []);
let qIndex = store.get('qIndex', -1);
let current = store.get('current', null);
let mode = store.get('mode', 0);              // 0 顺序 1 单曲 2 随机
let lyricLines = [], lyricActive = -1, currentLyricSrc = '';
let searchSrc = 'bili', rankSrc = 'bili';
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
    '<button class="result-like' + (liked ? ' liked' : '') + '" data-like="' + esc(s.id) + '">' + ico('heart') + '</button></div>';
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
  $('#btnPlay').innerHTML = ico(icon);
  $('#miniPlay').innerHTML = ico(icon);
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
  setPlaying(!audio.paused);
  setTimeout(() => updateLyric(audio.currentTime), 100);
}
function closePlayer() {
  playerOpen = false;
  $('#playerSheet').classList.remove('open');
}

/* ============ 队列抽屉 ============ */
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
function openLogin() { $('#loginMask').classList.add('open'); $('#loginSheet').classList.add('open'); loadLogin('nc'); }
function closeLogin() { clearInterval(qrTimer); $('#loginMask').classList.remove('open'); $('#loginSheet').classList.remove('open'); syncLogin(); }
let qrTimer = null;
let curLoginSrc = 'nc';
async function loadLogin(src) {
  clearInterval(qrTimer);
  curLoginSrc = src;
  const body = $('#loginBody');
  renderLoginStatus();
  body.innerHTML = '<div class="qr-box"><img src="' + COVER_PH + '" alt=""><div class="qr-tip">正在生成二维码…</div></div>';
  const prefix = src === 'nc' ? '/api/nc' : src === 'qq' ? '/api/qq' : '/api';
  const r = await api(prefix + '/qr/generate');
  // 引擎直接返回 png（dataUrl）和 key，无需前端再画二维码
  const png = (r && r.png) || '';
  const key = (r && (r.key || r.unikey || r.qrKey)) || '';
  if (!png) { body.innerHTML = '<div class="empty">' + esc((r && r.message) || '二维码生成失败，请稍后重试') + '</div>' + altLoginHtml(src); bindAltLogin(src); return; }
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
function altLoginHtml(src, noBrowser) {
  const isBili = src === 'bili';
  let h = '<div class="qr-alt"><div class="qr-alt-title">' +
    (noBrowser ? '或者直接粘贴 Cookie' : '扫码不便？试试下面的方式') + '</div>';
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
  body.insertAdjacentHTML('beforeend', altLoginHtml(src));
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
async function syncLogin() {
  // 并发查询三源登录态，避免"登录成功后重开还是二维码"的错觉
  const results = await Promise.all(LOGIN_SOURCES.map(s => api(s.statusApi).catch(() => null)));
  LOGIN_SOURCES.forEach((s, i) => {
    const r = results[i];
    loginStates[s.k] = !!(r && (r.logged === true || r.profile || r.name));
  });
  renderLoginStatus();
  const onCount = Object.values(loginStates).filter(Boolean).length;
  const firstOn = LOGIN_SOURCES.find(s => loginStates[s.k]);
  if (firstOn) {
    const r = results[LOGIN_SOURCES.indexOf(firstOn)];
    const p = (r && (r.profile || r.user)) || {};
    $('#profileName').textContent = p.nickname || p.name || (firstOn.name + '已登录');
    $('#profileTip').textContent = onCount > 1 ? ('已连接 ' + onCount + ' 个平台账号') : (firstOn.name + '账号已连接');
    $('#btnLogin').textContent = '已登录';
  } else {
    $('#profileName').textContent = '未登录';
    $('#profileTip').textContent = '登录可同步歌单';
    $('#btnLogin').textContent = '登录';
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

function renderPlaylistChips() {
  const el = $('#playlistChips');
  if (!el) return;
  const list = ensurePlaylists();
  if (!list.length) { el.innerHTML = ''; return; }
  el.innerHTML = list.map(p =>
    '<button class="pl-chip" data-pl="' + esc(p.id) + '"><svg class="ico" style="width:15px;height:15px"><use href="#i-list"/></svg>' +
    '<span>' + esc(p.name) + '</span><span class="cnt">' + ((p.songs || []).length) + '</span></button>').join('');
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
  $('#speedVal').textContent = v.toFixed(2).replace(/0$/, '') + 'x';
  $('#btnSpeed').classList.toggle('on', v !== 1);
  library.settings.speed = v;
  saveLibrary();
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
    $('#sleepVal').textContent = '本曲后';
    $('#btnSleep').classList.add('on');
    toast('播完这首后暂停');
    return;
  }
  sleepEndAt = Date.now() + v * 60000;
  $('#btnSleep').classList.add('on');
  sleepTick = setInterval(() => {
    const left = Math.max(0, sleepEndAt - Date.now());
    if (left <= 0) { stopSleep(); audio.pause(); setPlaying(false); toast('定时结束，已暂停播放'); return; }
    const m = Math.ceil(left / 60000);
    $('#sleepVal').textContent = m + '分';
  }, 1000);
  $('#sleepVal').textContent = v + '分';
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
  $('#qualityVal').textContent = qualityLabel(library.settings.quality);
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

async function openComments(song) {
  if (!song) { toast('先播放一首歌'); return; }
  const src = songSource(song);
  if (src === 'bili') { toast('B站歌曲暂不支持评论'); return; }
  cmSong = song; cmSrc = src; cmPage = 1; cmHasMore = false;
  $('#cmCount').textContent = '';
  $('#cmList').innerHTML = '<div class="loading-tip">正在加载评论…</div>';
  showPage('comments', true);
  await loadComments(false);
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
  toast('推荐音源：' + presets[idx].label);
  loadRec(true); // 立即按新音源刷新推荐
}
async function checkUpdate() {
  const v = $('#updateVal');
  if (v) { v.textContent = '检查中…'; }
  let r = null;
  try { r = await api('/api/update/check?repo=' + encodeURIComponent('huazhuangwuhui/orange-music')); } catch (e) { r = null; }
  if (r && r.ok && r.tag) {
    const local = (await api('/api/version').catch(() => null)) || {};
    const localTag = String(local.version || '').replace(/^v/i, '');
    const remoteTag = String(r.tag).replace(/^v/i, '');
    const hasNew = localTag && remoteTag && localTag !== remoteTag;
    if (v) v.textContent = hasNew ? ('有新版本 ' + r.tag) : '已是最新';
    toast(hasNew ? ('发现新版本 ' + r.tag) : '已是最新版本');
    // 有更新时把下载页地址挂到版本行，方便用户跳转
    if (hasNew && r.page) window.open && window.open(r.page, '_blank');
  } else {
    if (v) v.textContent = '检查失败';
    toast((r && r.message) || '检查更新失败，请稍后重试');
  }
}

/* ============ 页面导航 ============ */
function showPage(name, push) {
  $$('.page').forEach(p => p.classList.toggle('active', p.id === 'page-' + name));
  $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.page === name));
  if (push && backStack[backStack.length - 1] !== name) backStack.push(name);
  if (name === 'home' || name === 'search' || name === 'mine') backStack = [name];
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
  $('#mineRandom').onclick = randomPlay;
  $('#mineRefresh').onclick = () => { toast('已刷新推荐'); loadRec(true); showPage('home'); };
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
  $('#playerMore').onclick = () => {
    askPick({
      title: '更多',
      items: [
        { text: '播放队列', icon: 'list' },
        { text: '查看评论', icon: 'lyric' },
        { text: '重新匹配歌词', icon: 'lyric' },
        { text: '歌词偏移', icon: 'timer', sub: (lyricOffset() > 0 ? '+' : '') + lyricOffset().toFixed(1) + 's' },
        { text: '清除当前歌词', icon: 'trash-sm' }
      ]
    }).then(r => {
      if (!r) return;
      if (r.index === 0) openQueue();
      else if (r.index === 1) openComments(current);
      else if (r.index === 2) rematchLyric();
      else if (r.index === 3) adjustLyricOffset();
      else if (r.index === 4) clearLyrics();
    });
  };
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
  $('#btnLogin').onclick = openLogin;
  $('#loginClose').onclick = closeLogin;
  $('#loginMask').onclick = closeLogin;
  $$('#loginTabs button').forEach(b => b.onclick = () => {
    $$('#loginTabs button').forEach(x => x.classList.remove('active')); b.classList.add('active'); loadLogin(b.dataset.src);
  });
  // 偏好设置：换肤 / 推荐音源 / 检查更新
  $('#settingTheme').onclick = toggleTheme;
  $('#settingSource').onclick = showSourceSetting;
  $('#settingQuality').onclick = pickQuality;
  $('#settingUpdate').onclick = checkUpdate;
  // 歌单
  $('#btnNewPlaylist').onclick = createPlaylist;
  $('#playlistChips').onclick = e => {
    const b = e.target.closest('[data-pl]');
    if (b) openPlaylist(b.dataset.pl);
  };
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
  $('#btnSpeed').onclick = pickSpeed;
  $('#btnSleep').onclick = pickSleep;
  $('#btnAddPl').onclick = () => addSongToPlaylist(current);
  // 每日推荐
  $('#mineDaily').onclick = () => { openList('daily'); };
  // 弹窗遮罩
  $('#dlgMask').onclick = () => closeDlg(null);
  // 播放列表点击（事件委托到页面容器）
  $('#pages').addEventListener('click', e => {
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
  return [current, ...queue, ...recCache, ...rankCache, ...searchResults, ...library.favorites, ...library.history].find(s => s && s.id === id);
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
  bind();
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
  // 缓存推荐/榜单供点击播放用（推荐按用户设置的音源取）
  await loadRec(false);
  await loadRank('bili');
  syncLogin();
  api('/api/version').then(v => { if (v && v.version) $('#versionTip').textContent = '橙汁音乐 · 安卓版 ' + v.version; }).catch(() => {});
  $('#mineFavNum').textContent = library.favorites.length;
  $('#mineHistNum').textContent = library.history.length;
  // 若上次的歌还在，重建音源并续播到上次进度（P0 根治）
  if (current && store.get('wasPlaying', false)) {
    const saved = store.get('time', 0);
    const wasCurrent = current;
    playSong(current, queue, qIndex);
    // 等音源解析完成后跳到上次进度
    const wait = setInterval(() => {
      if (audio.readyState >= 1 && isFinite(audio.duration)) {
        if (saved > 0 && saved < audio.duration - 1) audio.currentTime = saved;
        clearInterval(wait);
      }
    }, 200);
    setTimeout(() => clearInterval(wait), 8000);
  }
  setTimeout(() => { $('#boot').classList.add('hide'); }, 200);
}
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
