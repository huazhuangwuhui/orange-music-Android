/* 音理 PC · 前端逻辑 */
'use strict';
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const audio = $('#audio');

/* ---------- 音源降级契约：封面/图片永不白屏 ----------
 * 第三方图床随时可能变更域名、防盗链或返回空 URL，接口层再稳也挡不住图片 404。
 * 统一占位图 + onerror 兜底，保证任何来源的封面加载失败时都退回音符占位，而不是空白塌陷。
 * 用全局事件捕获，一次覆盖所有 <img>（含未来动态渲染的），无需逐个改 onerror 属性。 */
const COVER_PH = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
  "<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'>" +
  "<rect width='240' height='240' fill='#241c17'/>" +
  "<circle cx='120' cy='120' r='46' fill='none' stroke='#7a6353' stroke-width='9'/>" +
  "<circle cx='120' cy='120' r='10' fill='#7a6353'/></svg>");
document.addEventListener('error', e => {
  const el = e.target;
  if (el && el.tagName === 'IMG' && el.src !== COVER_PH) {
    el.classList.add('img-fallback');
    el.src = COVER_PH;
    // 原代码里的内联 onerror（opacity=0 / display:none）在捕获之后才执行，
    // 会误把占位图也藏掉。用微任务在它们之后恢复可见性。
    queueMicrotask(() => {
      if (el.src === COVER_PH) {
        el.style.opacity = '1';
        el.style.visibility = 'visible';
        el.style.display = '';
      }
    });
  }
}, true);

/* ---------- 结构化异常上报 ----------
 * 全局 JS 错误 / Promise 拒绝统一上报到引擎落盘，便于回溯"没生效"问题。
 * 上报失败静默忽略，绝不影响主流程。限流：同类错误 5 秒内只报一次。 */
function reportError(source, message, detail) {
  try {
    fetch('/api/log', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'error', source, message: String(message || '').slice(0, 400), detail })
    }).catch(() => {});
  } catch (e) {}
}
const _errLast = {};
function reportErrorThrottled(source, message, detail) {
  const key = source + '|' + String(message).slice(0, 80);
  const now = Date.now();
  if (_errLast[key] && now - _errLast[key] < 5000) return;
  _errLast[key] = now;
  reportError(source, message, detail);
}
window.addEventListener('error', e => {
  // 图片加载错误已在上面的捕获 handler 处理，不重复上报
  if (e.target && e.target.tagName === 'IMG') return;
  reportErrorThrottled('js', e.message, (e.filename || '') + ':' + (e.lineno || '') + ':' + (e.colno || ''));
});
window.addEventListener('unhandledrejection', e => {
  const r = e.reason;
  reportErrorThrottled('promise', r && r.message || String(r), r && r.stack);
});

let library = {
  favorites: [], history: [], playlists: [],
  /* 播放行为统计：songId -> { plays, sec, dur, done, skips, last }
   * 为什么需要它：网易云/QQ 音乐的排序模型核心信号就是"完播/收藏/跳过"，
   * 只有听歌列表（history 是去重的最近 100 首）没法区分"听了 3 秒跳掉"和"完整听了五遍"。
   * 这是每日推荐算子的主要输入。 */
  behavior: {},
  /* 每日推荐缓存：{ date: 'YYYY-MM-DD', list: [...] }，同一天刷新不变 */
  dailyRec: null,
  settings: { theme: 'dark', quality: 80 }
};
let source = 'bili';
let presetSong = null;   // 启动时随机挑的待播歌曲：只展示，不播放
let presetPool = [];     // 待播候选池，用户点播放时顺着播
let queue = [], qIndex = -1, current = null, mode = 0, lyricLines = [], lyricActive = -1;
/* 「重新匹配歌词」已经试过的候选 id：点一次换一个，换完自动清空（见 rematchLyric） */
let lyricExclude = [];
/* 用户是否希望"有声音在放"。开 MV 时音频被暂停但意图未变，从 MV 返回时据此恢复播放；
 * 用户主动点暂停才置 false。必须声明在文件顶部：stopVideo 里会读它。 */
let wantPlay = false;
/* 标记「这次切歌来自 MV 页的上一首/下一首，需要跟着跳到新歌的 MV」。
 * 必须声明在 playSong 之前读取它，否则会 TDZ 报错。
 * 单独用变量而不是直接看 view==='mv'，是为了让歌单点歌不触发自动进 MV。 */
let mvFollow = false;
let viewStack = [], viewPos = 0, view = 'discover';
let searchKeyword = '', searchPage = 1;
let loginTimer = null, qrKey = '', toastTimer = null, saveTimer = null;
/* 歌单详情（二级页面）状态 */
let pdState = { kind: 'nc', id: '', name: '', cover: '', count: 0, creator: '', desc: '', play: null, list: [] };

/* ---------- 工具 ---------- */
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function ico(name, cls) { return '<svg class="ico' + (cls ? ' ' + cls : '') + '"><use href="#i-' + name + '"/></svg>'; }
function setIco(sel, name, cls) { const el = $(sel); if (el) el.innerHTML = ico(name, cls); }
function fmtNum(n) { n = Number(n) || 0; return n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(n); }
function pic(u) {
  const s = String(u || '');
  // 降级契约：没有封面 URL 时给占位图，避免 <img src=""> 空白塌陷
  if (!s) return COVER_PH;
  // QQ 的头像/封面是 http，走本地代理统一转成 https，避免混合内容被内核拦掉
  return /hdslb\.com|bilivideo\.com|music\.126\.net|gtimg\.cn|qqmusic\.qq\.com|qlogo\.cn|y\.qq\.com/i.test(s)
    ? '/img?url=' + encodeURIComponent(s) : s;
}
function secStr(s) { s = Math.max(0, Math.floor(Number(s) || 0)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}
async function api(path, opts) {
  try {
    const r = await fetch(path, opts);
    const j = await r.json();
    // 接口级失败（code 为负且非"预期内的空结果"）上报，便于定位音源/服务异常
    if (j && typeof j.code === 'number' && j.code < 0 && j.code !== -404) {
      reportErrorThrottled('api', path, 'code=' + j.code + ' ' + (j.message || ''));
    }
    return j;
  } catch (e) {
    reportErrorThrottled('network', path, e.message);
    return { code: -1, message: '网络异常：' + e.message };
  }
}
function saveLibrary() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fetch('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(library) }).catch(() => {}), 200);
}
function isLiked(id) { return library.favorites.some(s => s.id === id); }
function toggleLike(song) {
  if (!song) return;
  const i = library.favorites.findIndex(s => s.id === song.id);
  if (i >= 0) { library.favorites.splice(i, 1); toast('已取消收藏'); }
  else { library.favorites.unshift({ ...song }); toast('已加入我喜欢的'); }
  _knownCache = null;   // 收藏变了，已知库要重建，否则刚收藏的歌还会被推荐
  saveLibrary(); updateLikeUI(); renderCurrentViews();
}
/* ==================== 每日推荐 ====================
 * 设计依据（QQ 音乐算法备案 + Spotify Discover Weekly）：
 *
 * 1) 「必须过滤掉已经播放/收藏过的曲目」—— Spotify 的硬约束，也是用户最直接的诉求：
 *    推了一堆《七里香》《发如雪》这种听烂的老歌，等于没推荐。
 * 2) 「相似歌手召回」—— QQ 音乐备案里明确的一路召回：
 *    用用户歌单里的歌手，扩展到"相似歌手"，而不是原歌手本人的热门老歌。
 * 3) 「头部热门需要干预」—— QQ 音乐自己承认的问题，解法是「听感相似」优先于「热度」。
 * 4) 排序目标是「是否收藏/完播」，不是「是否热门」。
 *
 * 因此本实现的三路召回是：
 *   路 A 相似歌手：从偏好歌手扩展出"不是一个歌手但风格接近"的人（QQ 相似歌手召回）
 *   路 B 相似歌曲 i2i：拿收藏歌的名字去找"同类型但不同曲"（QQ 歌曲 i2i）
 *   路 C 热门兜底：排行榜热门，但必须过「已知库」过滤（Spotify 的新鲜度约束）
 * 三路召回结果统一过 knownSongs 硬过滤 → 排序（相似度+热度+探索）→ 多样性配额
 */

const REC_SIZE = 30;            // 每日 30 首（对齐 QQ 音乐「每日 30 首」）
const REC_ARTIST_CAP = 3;       // 同一歌手最多 3 首
const REC_RECENT_DAYS = 14;     // 14 天内播过的不再推（已知库已挡住所有听过的，这里只是加强）
const REC_HALF_LIFE_DAYS = 21;  // 画像时间衰减半衰期

/* ---------- 伪随机（当天结果稳定） ---------- */
function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/* ---------- 歌手名归一 ---------- */
function normArtist(name) {
  return String(name || '')
    .split(/\s*\/\s*|\s*&\s*|、|,|feat\.?|ft\.?/i)
    .map(x => x.trim())
    .filter(Boolean)[0] || '';
}
function songArtists(song) {
  return String(song && song.author || '')
    .split(/\s*\/\s*|\s*&\s*|、|,|feat\.?|ft\.?/i)
    .map(x => x.trim()).filter(Boolean);
}

/* ============ 已知库（Spotify 的新鲜度硬约束） ============
 * 收藏 + 播放历史 + 有行为记录的 + 自建歌单里的，全都算"已知"，一首都不推。
 * 归一：歌名去括号/标点/大小写，再和歌手拼 key，能挡掉 Live/重制/不同专辑的同一首。 */
let _knownCache = null;
function normTitle(title) {
  return String(title || '')
    .replace(/[（(【\[].*?[）)】\]]/g, '')
    .replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '')
    .toLowerCase();
}
function songKey(title, artist) {
  const a = String(artist || '').toLowerCase().replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
  return normTitle(title) + '|' + a;
}
function buildKnownSongs() {
  if (_knownCache) return _knownCache;
  const titleSet = new Set();   // 只按歌名（跨歌手也算见过）
  const keySet = new Set();     // 歌名+主歌手
  const artists = new Set();    // 听过的歌手（用于降权，不完全排除）
  const collect = song => {
    if (!song) return;
    const nt = normTitle(song.title);
    if (nt && nt.length > 1) titleSet.add(nt);
    const k = songKey(song.title, songArtists(song)[0] || '');
    if (k.length > 1) keySet.add(k);
    songArtists(song).forEach(a => { const na = normArtist(a); if (na) artists.add(na); });
  };
  (library.favorites || []).forEach(collect);
  (library.history || []).forEach(collect);
  Object.keys(library.behavior || {}).forEach(id => {
    const sg = (library.favorites || []).find(x => x.id === id)
      || (library.history || []).find(x => x.id === id);
    if (sg) collect(sg);
  });
  (library.playlists || []).forEach(pl => (pl.songs || []).forEach(collect));
  _knownCache = { titleSet, keySet, artists };
  return _knownCache;
}
function isKnown(song) {
  const { titleSet, keySet } = buildKnownSongs();
  const nt = normTitle(song && song.title);
  if (nt && nt.length > 1 && titleSet.has(nt)) return true;
  return keySet.has(songKey(song && song.title, songArtists(song)[0] || ''));
}

/* ============ 画像：歌手权重 ============ */
function buildProfile() {
  const now = Date.now();
  const halfLife = REC_HALF_LIFE_DAYS * 86400000;
  const artistScore = {};
  const add = (name, w) => {
    const k = normArtist(name);
    if (!k) return;
    artistScore[k] = (artistScore[k] || 0) + w;
  };
  const decay = ts => (ts ? Math.pow(0.5, Math.max(0, now - ts) / halfLife) : 0.55);

  // 收藏是最强信号
  (library.favorites || []).forEach(song => songArtists(song).forEach(a => add(a, 3.0)));

  // 行为：完播 +2 / 一般 +0.6 / 跳过 -0.8
  Object.keys(library.behavior || {}).forEach(id => {
    const b = library.behavior[id] || {};
    const song = (library.favorites || []).find(s => s.id === id)
      || (library.history || []).find(s => s.id === id);
    if (!song) return;
    const d = decay(b.last);
    const done = Number(b.done) || 0, plays = Number(b.plays) || 0, skips = Number(b.skips) || 0;
    const partial = Math.max(0, plays - done - skips);
    const w = (done * 2.0 + partial * 0.6 - skips * 0.8) * d;
    songArtists(song).forEach(a => add(a, w));
  });

  // 历史兜底
  (library.history || []).forEach((song, i) => {
    const pos = 1 - i / Math.max(20, (library.history || []).length);
    songArtists(song).forEach(a => add(a, 0.8 * pos));
  });

  // 自建歌单
  (library.playlists || []).forEach(pl => {
    const songs = pl.songs || [];
    const w = songs.length > 60 ? 0.25 : 0.45;
    songs.forEach(song => songArtists(song).forEach(a => add(a, w)));
  });

  Object.keys(artistScore).forEach(k => { if (artistScore[k] <= 0.2) delete artistScore[k]; });
  const sorted = Object.keys(artistScore).sort((a, b) => artistScore[b] - artistScore[a]);
  return { artistScore, topArtists: sorted.slice(0, 24) };
}

/* ============ 路 A：相似歌手召回（QQ 音乐「相似歌手」） ============
 * 关键点：只推"相似歌手本人的歌"，不推偏好歌手自己的（那些早听腻了）。
 * 相似歌手来源（本地可得，不依赖需要登录的 simi 接口）：
 *   ① 歌单/收藏里的合唱歌手（合作者往往风格接近）
 *   ② 偏好歌手搜索结果里"同曲不同人"的翻唱/合作者
 *   ③ 用歌手名 + 风格词搜索出来的其他歌手
 */
const STYLE_WORDS = ['经典 华语', '流行 金曲', '粤语 经典', '民谣', '摇滚', 'R&B 华语', '国风 歌曲'];

function buildCoArtists(profile, limit = 20) {
  const co = {};
  const bump = (name, w) => {
    const k = normArtist(name);
    if (!k || !k.length) return;
    // 偏好歌手本尊不做"相似歌手"（避免自己推自己）
    if (profile.artistScore[k] > 1.5) return;
    co[k] = (co[k] || 0) + w;
  };
  const tops = profile.topArtists.slice(0, 10);

  // ① 歌单 / 收藏里的合唱、同现歌手
  const groups = [];
  (library.playlists || []).forEach(pl => {
    const set = new Set();
    (pl.songs || []).forEach(song => songArtists(song).forEach(a => set.add(normArtist(a))));
    if (set.size >= 2) groups.push(set);
  });
  const favArts = new Set();
  (library.favorites || []).forEach(song => songArtists(song).forEach(a => favArts.add(normArtist(a))));
  if (favArts.size >= 2) groups.push(favArts);
  tops.forEach(t => {
    groups.forEach(g => { if (g.has(t)) g.forEach(b => { if (b !== t) bump(b, 1); }); });
  });

  // ② 合唱曲里的合作者：查历史/收藏里 author 含多个人的歌
  [...(library.favorites || []), ...(library.history || [])].forEach(song => {
    const arts = songArtists(song).map(normArtist).filter(Boolean);
    if (arts.length > 1) {
      arts.forEach(a => bump(a, 1.2));   // 合唱伙伴权重更高
    }
  });

  return Object.keys(co).sort((a, b) => co[b] - co[a]).slice(0, limit);
}

/* ============ 通用：按音源搜索 ============ */
async function searchBySource(src, keyword, page = 1) {
  const kw = encodeURIComponent(keyword);
  if (src === 'qq') {
    const r = await fetchSafe(() => api('/api/qq/search?keyword=' + kw + '&page=' + page));
    return (r && (r.list || r.songs)) || [];
  }
  if (src === 'bili') {
    const r = await fetchSafe(() => api('/api/search?keyword=' + kw + '&page=' + page));
    return (r && r.list) || [];
  }
  const r = await fetchSafe(() => api('/api/nc/search?keyword=' + kw + '&page=' + page));
  return (r && r.list) || [];
}

/* 按勾选音源取热门（路 C 兜底用） */
async function fetchHotBySources(srcs, limit) {
  const jobs = srcs.map(async src => {
    try {
      if (src === 'qq') {
        const r = await fetchSafe(() => api('/api/qq/toplist?id=26&n=' + limit));
        return (r && r.list) || [];
      }
      if (src === 'bili') {
        const r = await fetchSafe(() => api('/api/recommend'));
        return (r && (r.popular || r.list || r.rank)) || [];
      }
      const r = await fetchSafe(() => api('/api/nc/toplist?id=3778678'));
      return (r && (r.list || r.songs)) || [];
    } catch (e) { return []; }
  });
  const groups = await Promise.all(jobs);
  const out = []; const seen = new Set();
  const maxLen = Math.max(0, ...groups.map(g => g.length));
  for (let i = 0; i < maxLen && out.length < limit; i++) {
    for (const g of groups) {
      const x = g[i];
      if (!x || !x.id || seen.has(x.id)) continue;
      seen.add(x.id);
      out.push(x);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/* ============ 三路召回 ============ */
async function recallCandidates(profile, coArtists, seed) {
  const rnd = mulberry32(seed);
  const pickSome = (arr, n) => {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a.slice(0, n);
  };
  const srcs = radioSourceKeys();
  let rr = 0;
  const nextSrc = () => srcs[(rr++) % srcs.length];
  const jobs = [];

  /* 路 A：相似歌手 —— 只搜"相似歌手"，搜到后取其歌曲，
   * 并且过滤掉用户熟悉的歌手（避免又推本人） */
  const knownArts = buildKnownSongs().artists;
  pickSome(coArtists, 16).forEach(artist => {
    jobs.push((async () => {
      const list = await searchBySource(nextSrc(), artist, 1);
      return list.slice(0, 20).map(x => ({
        ...x,
        _reason: '风格接近 ' + artist,
        _src: 'similarArtist',
        _affinity: 1.0,
        _fromKnownArtist: knownArts.has(normArtist(artist))
      }));
    })());
  });

  /* 路 A2：偏好歌手 + 风格词 —— 搜"周杰伦 经典 华语"这类，
   * 拿到的是同风格的其他人/合唱，而不是他本人的热门老歌 */
  pickSome(profile.topArtists, 10).forEach(artist => {
    const style = STYLE_WORDS[Math.floor(rnd() * STYLE_WORDS.length)];
    jobs.push((async () => {
      const list = await searchBySource(nextSrc(), artist + ' ' + style, 1);
      return list.slice(0, 20).map(x => ({
        ...x,
        _reason: '和你常听的 ' + artist + ' 同类',
        _src: 'styleSearch',
        _affinity: 0.95
      }));
    })());
  });

  /* 路 B：相似歌曲 i2i —— 拿收藏歌名搜索，
   * 结果里把原曲本身过滤掉，留下"同类型不同曲" */
  const seeds = (library.favorites || []).slice(0, 6);
  pickSome(seeds, 6).forEach(song => {
    jobs.push((async () => {
      const kw = String(song.title || '').replace(/[（(【\[].*?[）)】\]]/g, '').trim();
      if (!kw || kw.length < 2) return [];
      const list = await searchBySource(nextSrc(), kw, 1);
      return list.slice(0, 16).map(x => ({
        ...x,
        _reason: '和《' + kw.slice(0, 12) + '》听感相近',
        _src: 'songI2I',
        _affinity: 1.1
      }));
    })());
  });

  const groups = await Promise.all(jobs.map(p => Promise.resolve(p).catch(() => [])));
  const all = [];
  groups.forEach(g => (g || []).forEach(x => all.push(x)));

  // 路 C：热门兜底（也进池子，靠排序和过滤决定去留）
  const hot = await fetchHotBySources(srcs, 300);
  hot.forEach(x => all.push({
    ...x, _reason: '近期热门', _src: 'hot', _affinity: 0.45
  }));

  return all;
}

/* ============ 排序 ============
 * score = 召回路径分 + 歌手亲和 + 热度 + 探索
 * 注意：这里不给"已知歌手"额外加分，反而轻微降权 ——
 * 因为用户已经听过这个人很多歌了，再推同一个人惊喜感为零。
 */
function hotScore(cand) {
  const p = Number(cand.play || cand.playCount || 0);
  if (!p) return 0;
  return Math.min(1, Math.log10(p + 1) / 7);    // 百万级播放≈0.86
}
function scoreCandidate(cand, profile, rnd) {
  const arts = songArtists(cand);
  const aff = arts.reduce((n, a) => n + (profile.artistScore[normArtist(a)] || 0), 0);
  const affN = Math.log1p(aff) / 4;             // 压到 ~0~1
  const pathW = Number(cand._affinity) || 0.5;
  const hot = hotScore(cand);
  const explore = rnd() * 0.8;

  // 已知歌手轻微降权：优先"你没怎么听过的人"
  const penalty = cand._fromKnownArtist ? -0.15 : 0;

  return pathW * 0.35 + affN * 0.30 + hot * 0.20 + explore * 0.15 + penalty;
}

/* 粗略判断内容类型，用于多样性配额（防止某一类内容占满推荐位）。
 * 重写算法时这个函数被误删过，导致 buildDailyRecommend 抛 contentKind is not defined，
 * 整个推荐流程走异常兜底 → 一直是旧缓存（用户看到满屏老歌的直接原因之一）。 */
const REC_KIND_CAP = 6;
function contentKind(song) {
  const t = String((song && song.title) || '') + ' ' + String((song && song.author) || '');
  if (/催眠|哄睡|白噪音|助眠|睡眠|入睡|sleep|摇篮|胎教|脑波/i.test(t)) return 'sleep';
  if (/儿歌|童谣|宝宝|儿童|动画|奥特曼|小猪佩奇/.test(t)) return 'kids';
  if (/伴奏|纯音乐|钢琴曲|BGM|Instrumental|inst\./i.test(t)) return 'inst';
  if (/DJ|Remix|摇摆|蹦迪|电音/i.test(t)) return 'dance';
  if (/Live|演唱会|现场/i.test(t)) return 'live';
  return 'song';
}

/* ============ 阶段 4：去重与多样性 ============ */
function insideRecent(song) {
  const cutoff = Date.now() - REC_RECENT_DAYS * 86400000;
  const b = (library.behavior || {})[song.id];
  if (b && b.last && b.last > cutoff) return true;                 // 最近听过
  // 没有埋点数据时退回"最近 30 条历史"
  return (library.history || []).slice(0, 30).some(h => h.id === song.id);
}
function clearFinalize(picked) {
  return picked.map(x => {
    const o = { ...x };
    delete o._affinity; delete o._sources; delete o._fromKnownArtist;
    return o;
  });
}

/* ============ 主入口 ============ */
let _recBuilding = null;
/* 「换一批」预生成用：已经推给过用户的歌曲 id，避免几批之间重复推同一首 */
let recSeenIds = new Set();
/* 今日推荐缓存版本：曲目映射/封面规则改了以后要让旧缓存作废，
   否则用户当天看到的还是旧数据（例如封面空着）。改规则就把这个数 +1。 */
const REC_CACHE_V = 2;

async function buildDailyRecommend(force = false, opts) {
  const keepCache = !!(opts && opts.keepCache);
  const today = todayStr();
  // 同一天已有缓存且不是强制重建 → 直接用
  if (!force && library.dailyRec && library.dailyRec.date === today
      && library.dailyRec.v === REC_CACHE_V
      && Array.isArray(library.dailyRec.list) && library.dailyRec.list.length) {
    return library.dailyRec;
  }
  if (_recBuilding) return _recBuilding;

  _recBuilding = (async () => {
    const seed = hashSeed(today + '|' + (force ? String(Date.now()) : 'daily'));
    const rnd = mulberry32(seed);

    const profile = buildProfile();
    const coArtists = buildCoArtists(profile);

    // 冷启动：没有任何收藏/历史 → 直接给热门，并提示去听几首
    const noData = !profile.topArtists.length;
    const srcs = radioSourceKeys();

    const raw = noData
      ? (await fetchHotBySources(srcs, 120)).map(x => ({
          ...x, _reason: '先听听大家都在听什么', _sources: ['冷启动'], _affinity: 0.5
        }))
      : await recallCandidates(profile, coArtists, seed);

    let pool = raw;

    // 去重（同一首歌只留一次，保留亲和度更高的那条理由）
    const byId = new Map();
    pool.forEach(x => {
      if (!x || !x.id) return;
      const prev = byId.get(x.id);
      if (!prev || (x._affinity || 0) > (prev._affinity || 0)) byId.set(x.id, x);
    });
    pool = Array.from(byId.values());

    /* ⚠️ 这里是整个推荐质量的关键：必须过滤掉「已知歌曲」。
     * 之前只用 insideRecent（30 天内播过的），结果收藏过的、早就听烂的老歌全都被推上来
     * —— 用户看到的《七里香》《蒲公英的约定》《发如雪》就是这么来的。
     * Spotify Discover Weekly 的硬约束原文：「过滤掉你已经播放或收藏过的曲目，
     * 目标是探索发现，而非重复」。这里照做：已知库 + 近期播放 双重过滤。 */
    const fresh = pool.filter(x => !isKnown(x) && !insideRecent(x) && !recSeenIds.has(x.id));

    // 打分排序
    const scored = fresh.map(x => ({ x, s: scoreCandidate(x, profile, rnd) })).sort((a, b) => b.s - a.s);

    /* 多样性：同歌手限流 + 内容类型分桶 + 总配额。
     * 为什么需要"类型分桶"：只限歌手不够。
     * 实测发现用户收藏里有大量「催眠曲/儿歌/白噪音」，搜索召回会把同一类内容成批带回来，
     * 结果 30 首里一半是哄睡神曲 —— 歌手各不相同，但内容高度同质。
     * 这里给每类内容设上限，保证口味分散。 */
    const artistCount = {};
    const kindCount = {};
    const picked = [];
    for (const item of scored) {
      if (picked.length >= REC_SIZE) break;
      // ⚠️ 限流必须看「全部参与歌手」，不能只看第一位。
      // 之前只看 author 第一位，导致"那英 / 周杰伦""蔡依林 / 周杰伦"这类合唱曲
      // 全都绕过限制，结果前 8 首全是周杰伦（用户会明显感觉偏科）。
      const keys = songArtists(item.x).map(normArtist).filter(Boolean);
      // 任何一位参与歌手到上限就跳过（合唱曲里的主角、客串一视同仁）。
      // 阈值放宽到 4：既拦住"整屏同一个人"，又不至于把合唱曲全毙掉导致凑不满 30 首。
      if (keys.some(k => (artistCount[k] || 0) >= REC_ARTIST_CAP)) continue;
      // 同类型限流
      const kind = contentKind(item.x);
      const kc = kindCount[kind] || 0;
      if (kind && kc >= REC_KIND_CAP) continue;
      keys.forEach(k => { artistCount[k] = (artistCount[k] || 0) + 1; });
      if (kind) kindCount[kind] = kc + 1;
      picked.push(item.x);
    }

    // 候选不够 30 首时，用热门里没排除过的补齐
    if (picked.length < REC_SIZE) {
      const have = new Set(picked.map(x => x.id));
      const perf = noData ? raw : await fetchHotBySources(srcs, 300);
      for (const x of perf) {
        if (picked.length >= REC_SIZE) break;
        // 补齐也不能破规矩：已知歌曲、近期听过的、前几批已经推过的照样排除
        if (!x || !x.id || have.has(x.id) || isKnown(x) || insideRecent(x) || recSeenIds.has(x.id)) continue;
        have.add(x.id);
        picked.push({ ...x, _reason: '近期热门', _sources: ['热门保底'], _affinity: 0.3 });
      }
    }

    const list = clearFinalize(picked);
    // 记进「已经推给过用户」的名单：预生成好几批时，批与批之间不能重复推同一首歌
    picked.forEach(x => { if (x && x.id) recSeenIds.add(x.id); });
    const rec = {
      date: today,
      v: REC_CACHE_V,
      list,
      cold: noData,
      artists: profile.topArtists.slice(0, 8),
      builtAt: Date.now()
    };
    /* 预生成的批次不写 dailyRec：那是「当前展示的这一批」的缓存，
     * 让预生成覆盖它会导致重启后又看到队列里的其它批。 */
    if (!keepCache) { library.dailyRec = rec; saveLibrary(); }
    return rec;
  })().finally(() => { _recBuilding = null; });

  return _recBuilding;
}

/* ============ 播放行为埋点 ============
 * 记录"听了多久 / 是否听完 / 是否跳过 / 听了几次"，用于每日推荐的画像与排序。
 * 只在真正开始播放后累计；切歌时把上一首的结算落盘。
 */
let _playTrack = null;   // { id, start, maxSec, dur }

function behaviorOf(id) {
  if (!library.behavior) library.behavior = {};
  let b = library.behavior[id];
  if (!b) {
    b = library.behavior[id] = { plays: 0, sec: 0, dur: 0, done: 0, skips: 0, last: 0 };
  }
  return b;
}

/* 开始播放一首歌：登记起点。真正的累加在 settles 里做。 */
function beginTrack(song) {
  if (!song || !song.id) return;
  _playTrack = { id: song.id, start: 0, maxSec: 0, dur: 0 };
}

/* 播放中定时累计"听了多长"（按真实播放进度推进，拖动进度条不算偷听） */
function tickTrack(t) {
  if (!_playTrack) return;
  const cur = Number(t) || 0;
  const d = Number(audio.duration) || 0;
  if (d > 0) _playTrack.dur = d;
  // 只累计正向小步进，避免 seek 造成一次性大跳
  const delta = cur - _playTrack.start;
  if (delta > 0 && delta < 5) _playTrack.maxSec += delta;
  _playTrack.start = cur;
}

/* 结算：把这一首的播放结果写进 behavior。
 * ratio = 实际听的比例。>=0.85 记完播；<0.25 记一次跳过（用户不要这首歌）。 */
function settleTrack(ended) {
  const t = _playTrack;
  if (!t) return;
  _playTrack = null;
  const b = behaviorOf(t.id);
  const dur = t.dur || 0;
  const heard = Math.max(0, t.maxSec);
  const ratio = dur > 0 ? Math.min(1, heard / dur) : 0;

  b.plays += 1;
  b.sec += heard;
  if (dur > 0) b.dur = dur;
  b.last = Date.now();
  if (ended || ratio >= 0.85) b.done += 1;
  else if (ratio > 0 && ratio < 0.25) b.skips += 1;

  saveLibrary();
}

function addHistory(song) {
  library.history = (library.history || []).filter(s => s && s.id !== song.id);
  library.history.unshift({ ...song });
  library.history = library.history.slice(0, 100);
  _knownCache = null;   // 播放记录变了，已知库要重建
  saveLibrary();
}
function updateLikeUI() {
  const btn = $('#btnLike');
  const liked = !!(current && isLiked(current.id));
  btn.classList.toggle('liked', liked);
  btn.innerHTML = ico('heart', liked ? 'fill' : '');
  btn.title = liked ? '取消收藏' : '收藏';
}

/* ---------- 视图切换 ---------- */
const views = ['discover', 'search', 'favorite', 'history', 'playlists', 'bili-fav', 'nc-fav', 'qq-fav', 'pl-detail', 'comments', 'mv', 'downloads', 'eq', 'settings'];
let viewBefore = '';   // 记录上一个视图，用来判断「离开 MV 页」要不要停视频
function go(v, push = true) {
  if (!views.includes(v)) return;
  if (push && v !== view) { viewStack = viewStack.slice(0, viewPos + 1); viewStack.push(v); viewPos = viewStack.length - 1; }
  // 离开 MV 页必须停视频（否则会一直后台播放、还占着带宽）
  // 离开 MV 页：默认不停视频，用户去翻评论/看歌单时 MV 应该继续放。
  // 只有三种情况要停：① 离开的原因是要播别的歌（由 playSong 处理）
  // ② 进入搜索以外的"换场景"操作时也不停 —— 真正的停止由用户点暂停或切歌触发。
  if (view === 'mv' && v !== 'mv' && typeof leaveMvStage === 'function') leaveMvStage();
  view = v;
  views.forEach(x => { const el = $('#view-' + x); if (el) el.style.display = x === v ? '' : 'none'; });
  $$('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  toggleLyric(false);              // 切视图时收起全屏歌词，避免浮层挡住内容看起来“点了没反应”
  $('#content').scrollTop = 0;
  if (v === 'favorite') renderSimple($('#favoriteList'), library.favorites, '还没有收藏的歌曲，点歌曲右侧 ♡ 即可收藏');
  if (v === 'history') renderSimple($('#historyList'), library.history, '还没有播放记录');
  if (v === 'playlists') { renderPlaylists(); }
  if (v === 'bili-fav') loadFolders();
  if (v === 'nc-fav') loadNcFolders();
  if (v === 'qq-fav') loadQqFolders();
  if (v === 'pl-detail') renderPdHead();
  if (v === 'comments') renderComments();
  if (v === 'downloads') renderDownloads();
  if (v === 'eq') renderEq();
  if (v === 'settings') syncSettings();
}
function back() { if (viewPos > 0) { viewPos--; go(viewStack[viewPos], false); } }
function forward() { if (viewPos < viewStack.length - 1) { viewPos++; go(viewStack[viewPos], false); } }

/* ---------- 列表渲染 ---------- */
function songRow(s, i, listName) {
  const playing = current && current.id === s.id;
  const liked = isLiked(s.id);
  // 来源小标签：让用户一眼看出这首歌来自哪个平台（B站源不标，避免满屏都是）
  const src = songSource(s);
  const alt = s._altBvid ? '<span class="src-tag alt" title="原平台放不了，已换到B站">换源</span>' : '';
  const tag = src !== 'bili' ? '<span class="src-tag">' + (src === 'netease' ? '网易云' : 'QQ') + '</span>' : '';
  return '<div class="song-row' + (playing ? ' playing' : '') + '" data-id="' + esc(s.id) + '" data-list="' + listName + '" data-i="' + i + '">' +
    '<div class="idx">' + (playing ? ico('music') : String(i + 1).padStart(2, '0')) + '</div>' +
    '<div class="thumb"><img src="' + esc(pic(s.pic)) + '" onerror="this.style.opacity=0"></div>' +
    '<div class="name"><span class="txt">' + esc(s.title) + '</span>' + tag + alt + '</div>' +
    '<div class="artist">' + esc(s.author) + '</div>' +
    '<div class="playnum">' + (s.play && s.play > 1000 ? fmtNum(s.play) + ' 次播放' : '') + '</div>' +
    '<div class="dur">' + esc(s.duration || '') + '</div>' +
    '<div class="row-like' + (liked ? ' liked' : '') + '" data-like="' + esc(s.id) + '">' + ico('heart', liked ? 'fill' : '') + '</div>' +
    '</div>';
}
function renderSimple(el, list, emptyText) {
  if (!el) return;
  if (!list || !list.length) { el.innerHTML = '<div class="empty">' + esc(emptyText) + '</div>'; return; }
  const key = el.id;
  el.innerHTML = '<div class="row-head"><span class="rh-idx">#</span>'
    + '<span class="rh-name">标题</span><span class="rh-artist">歌手</span>'
    + '<span class="rh-play"></span><span class="rh-dur">时长</span><span></span>'
    + '</div>' + list.map((s, i) => songRow(s, i, key)).join('');
}
function renderSongCards(el, list) {
  if (!el) return;
  if (!list || !list.length) { el.innerHTML = '<div class="empty">暂时没有内容，稍后重试</div>'; return; }
  el.innerHTML = list.slice(0, 12).map((s, i) =>
    '<div class="song-card" data-id="' + esc(s.id) + '" data-list="' + el.id + '" data-i="' + i + '">' +
    '<div class="song-cover"><img src="' + esc(pic(s.pic)) + '" onerror="this.style.opacity=0"><span class="rank-badge">' + (i + 1) + '</span><span class="play-overlay">▶</span></div>' +
    '<div class="t">' + esc(s.title) + '</div><div class="a">' + esc(s.author) + '</div></div>').join('');
}
function renderCurrentViews() {
  if (view === 'favorite') renderSimple($('#favoriteList'), library.favorites, '还没有收藏的歌曲');
  if (view === 'history') renderSimple($('#historyList'), library.history, '还没有播放记录');
  if (view === 'search') renderSimple($('#searchList'), window._searchResults || [], '没有找到相关歌曲');
  if (view === 'pl-detail') renderSimple($('#pdList'), pdState.list, '这个歌单还没有歌曲');
  // 歌词页的音源/专辑/时长也要跟着刷新，否则换源后仍显示原平台
  try { updatePlayerUI(); } catch (e) {}
  updateLikeUI();
}
function getList(name) {
  if (name === 'rankGrid') return window._rank || [];
  if (name === 'newList') return window._newlist || [];
  if (name === 'popularList') return window._popular || [];
  if (name === 'searchList') return window._searchResults || [];
  if (name === 'dailyRecList') return window._dailyRecList || [];   // 今日推荐列表
  if (name === 'favoriteList') return library.favorites;
  if (name === 'historyList') return library.history;
  if (name === 'pdList') return pdState.list || [];
  if (name && name.startsWith('pl-')) { const p = library.playlists.find(x => x.id === name.slice(3)); return p ? p.songs : []; }
  return queue;
}

/* ---------- 歌曲来源判定（唯一入口，别在别处另写一套） ---------- *
 * 每首歌都带「原始来源」，播放时**永远优先用原平台的源**：
 *   原平台能播 → 直接用，画质/歌词/音质都是原生的；
 *   原平台放不了（没版权/没会员/下架）→ 才用歌名去 B 站找替代（playViaBiliFallback）。
 * 判定优先级：originSource（导入时显式写的）> source > id 前缀 > 默认 bili。
 */
function songSource(song) {
  if (!song) return 'bili';
  const o = String(song.originSource || song.source || '').toLowerCase();
  if (o === 'netease' || o === 'nc') return 'netease';
  if (o === 'qq') return 'qq';
  if (o === 'bili' || o === 'bilibili') return 'bili';
  // 兜底看 id 前缀（老数据可能没有 source 字段）
  const id = String(song.id || '');
  if (id.startsWith('nc-')) return 'netease';
  if (id.startsWith('qq-')) return 'qq';
  return 'bili';
}
function sourceLabel(src) {
  return src === 'netease' ? '网易云音乐' : (src === 'qq' ? 'QQ 音乐' : '哔哩哔哩');
}

/* ---------- 换源：原平台放不了就去 B 站找 ---------- *
 * 私人使用场景：网易云/QQ 歌单里没版权、没会员的歌，用歌名去 B 站找同款播放。
 * 引擎侧用「书名号 + 歌名/歌手 + 时长」综合评分挑选（见 bili-core.js findByTitle），
 * 这里只负责：请求候选 → 逐个试能否拿到音源 → 成功就换过去。
 * 换源结果会记在 song 上（_altBvid），同一首重复播放就不用再搜一次。
 */
async function playViaBiliFallback(song) {
  if (!song || !song.id) return false;
  // 本来就是 B 站源的不用换（B 站自己放不出来说明视频本身有问题）
  if (songSource(song) === 'bili') return false;

  try {
    // 缓存：同一首换过源就直接复用，省一次搜索
    let candidates = [];
    if (song._altBvid && song._altCid) {
      candidates = [{ id: song._altBvid, bvid: song._altBvid, cid: song._altCid, title: song.title, author: song.author }];
    } else {
      const dur = Number(song.durationSec)
        || (song.durationMs ? Math.round(song.durationMs / 1000) : 0)
        || (song.duration ? parseDurToSec(song.duration) : 0);
      const r = await api('/api/fallback?title=' + encodeURIComponent(song.title || '')
        + '&artist=' + encodeURIComponent(song.author || '')
        + '&duration=' + (dur || 0)
        + '&want=3');
      candidates = (r && r.list) || [];
    }
    if (!candidates.length) return false;

    /* 并行预取所有候选的 cid 与音源地址（而不是一个一个串行等）。
     * 串行的话 3 个候选最坏要等 6 次往返，用户会明显感觉到"点了半天才出声"；
     * 并行之后总耗时 ≈ 最慢的那一个，起播快很多。 */
    const q = library.settings.quality || 80;
    const resolved = await Promise.all(candidates.map(async c => {
      try {
        let cid = c.cid || 0;
        if (!cid) {
          const info = await api('/api/video?bvid=' + encodeURIComponent(c.bvid || c.id));
          cid = info && info.cid;
        }
        if (!cid) return null;
        const pr = await api('/api/playurl?bvid=' + encodeURIComponent(c.bvid || c.id)
          + '&cid=' + cid + '&qn=' + (Number(q) || 80));
        if (!pr || pr.code !== 0 || !pr.src) return null;
        return { c, cid, pr };
      } catch (e) { return null; }
    }));

    // 按原候选评分顺序取第一个可用的（Promise.all 保持顺序，所以还是最优优先）
    const hit = resolved.find(x => x);
    if (!hit) return false;

    {
      const { c, cid, pr } = hit;
      // 命中：记账 + 播放
      song._altBvid = c.bvid || c.id;
      song._altCid = cid;
      song._altTitle = c.title;
      song._altScore = c._score;
      audio.src = pr.src;
      audio.currentTime = 0;
      $('#qualityTag').textContent = fmtQuality(pr.quality) + '·B站';
      wantPlay = true;
      audio.play().catch(() => toast('浏览器阻止了自动播放，请再点一次播放'));
      // 歌词改用这首 B 站视频的（原平台歌词可能对不上，B 站这边按标题重新匹配）
      loadLyrics(c.bvid || c.id, cid, c.title, c.author, false, (c.durationSec || 0) * 1000, false);
      renderCurrentViews();
      toast('已切换 B 站音源：' + String(c.title || '').slice(0, 24));
      return true;
    }
  } catch (e) { }
  return false;
}

/* "03:26" → 206 */
function parseDurToSec(s) {
  const m = String(s || '').match(/(\d+):(\d+)/);
  if (!m) return 0;
  return Number(m[1]) * 60 + Number(m[2]);
}

/* ---------- 播放器 ---------- */
async function playSong(song, list, index) {
  if (!song || !song.id) return;
  // 换歌 = 旧 MV 必须停（不管当前在哪个页面，MV 可能正在后台播）
  const vPrev = $('#mvVideo');
  if (vPrev && mvState && mvState.src && !vPrev.paused) { try { stopVideo(true); } catch (e) {} }
  // 用户是在 MV 页点「下一首/上一首」的：新歌若有 MV 就直接切到新歌的 MV，
  // 若没有 MV 就退回听歌页，绝不把上一首的 MV 画面留在那儿。
  // 只有「切歌按钮」才自动跟随 MV；从歌单点歌仍按老规矩停在听歌页。
  const fromMv = view === 'mv';
  const followMv = fromMv && mvFollow;   // mvFollow 由 next/prev 置位，见下方
  mvFollow = false;
  const hadMv = !!(mvState && mvState.available && mvState.src);
  if (hadMv) { try { stopVideo(true); } catch (e) {} }
  mvState = { song: null, source: '', id: '', available: false, src: '', qualities: [], activeKey: '', seekTo: 0, opening: false };
  mvReq++;                                          // 作废上一首还没回来的 MV 解析
  // 立刻离开 MV 页，避免新歌解析的那几百毫秒里还盯着旧 MV 画面
  // 注意：首页视图名是 'discover'，不是 'home'（写错会导致 go() 直接 return，页面卡在 MV）
  if (fromMv) go('discover', false);
  if (list && list.length) { queue = Array.prototype.slice.call(list); qIndex = index == null ? queue.findIndex(s => s.id === song.id) : index; }
  else if (qIndex < 0 || !queue[qIndex] || queue[qIndex].id !== song.id) { queue = [song]; qIndex = 0; }
  // 切歌前先把上一首的播放结果结算掉，否则"听到一半切掉"这条信号会丢
  settleTrack(false);
  current = song;
  updatePlayerUI();
  addHistory(song);
  beginTrack(song);
  // 应用这首歌的响度增益（没测过就先按 1 播，后台采样后自动修正）
  applyLoudGain(song);
  toast('正在解析音源：' + String(song.title || '').slice(0, 20));
  // 统一按「原始来源」判定：网易云的歌优先用网易云解析，QQ 的优先用 QQ，
  // 只有原平台解析失败才在下面走 B 站换源
  const src = songSource(song);
  const isNC = src === 'netease';
  const isQQ = src === 'qq';
  let res, cid = song.cid || 0;
  const q = library.settings.quality || 80;
  if (isQQ) {
    const mid = song.mid || String(song.id).replace(/^qq-/, '');
    res = await api('/api/qq/stream?id=' + encodeURIComponent(mid));
  } else if (isNC) {
    const level = ['exhigh', 'lossless', 'higher'].includes(q) ? q : 'exhigh';
    res = await api('/api/nc/stream?id=' + encodeURIComponent(song.id) + '&level=' + level);
  } else {
    const info = await api('/api/video?bvid=' + encodeURIComponent(song.id));
    cid = song.cid || (info && info.cid);
    if (!cid) {
      toast('无法获取视频信息：' + ((info && info.message) || '未知错误'));
      loadLyrics(song.id, 0, song.title, song.author, isNC, song.durationMs, isQQ);
      renderDrawer(); renderCurrentViews();
      return;
    }
    res = await api('/api/playurl?bvid=' + encodeURIComponent(song.id) + '&cid=' + cid + '&qn=' + (Number(q) || 80));
  }
  if (!res || res.code !== 0) {
    // ⭐ 音源放不出来（没版权/没会员/已下架）→ 自动去 B 站找同名歌曲替代
    toast((res && res.message) || '音源解析失败，正在从 B 站找替代源…');
    loadLyrics(song.id, cid, song.title, song.author, isNC, song.durationMs, isQQ);
    refreshCommentCount(song);
    probeMv(song);
    renderDrawer(); renderCurrentViews();
    const ok = await playViaBiliFallback(song);
    if (!ok) toast('B 站也没找到可用音源：' + String(song.title || '').slice(0, 20));
    return;
  }
  audio.src = res.src;
  audio.currentTime = 0;
  $('#qualityTag').textContent = fmtQuality(res.quality);
  wantPlay = true;
  audio.play().catch(() => toast('浏览器阻止了自动播放，请再点一次播放'));
  loadLyrics(song.id, cid, song.title, song.author, isNC, song.durationMs, isQQ);
  refreshCommentCount(song);
  const mvPromise = probeMv(song);
  renderDrawer(); renderCurrentViews();
  // MV 页切歌的收尾：等 MV 探测结果，有就跳新歌的 MV，没有就停在听歌页
  if (followMv) followMvAfterSwitch(song, mvPromise);
}

/* MV 页点「下一首/上一首」后，自动跟随新歌的 MV。
 * 与 playSong 分开放，是因为探测要联网，不能让切歌卡在等结果上。 */
async function followMvAfterSwitch(song, mvPromise) {
  let on = null;
  try { on = await mvPromise; } catch (e) { on = false; }
  // 探测期间用户又切歌了，就不接管（current 已经不是这首歌）
  if (current !== song) return;
  if (on) {
    // 有 MV：跳进新歌的 MV（openMv 内部会 go('mv')，重复调用也安全）
    if (view !== 'mv') openMv(song);
    return;
  }
  // 没 MV：确保停在听歌页，绝不把上一首的 MV 画面留在那儿
  if (view === 'mv') go('discover', false);
  returnToAudioIfNeeded();
  toast('这首歌没有 MV，已回到听歌页');
}
function updatePlayerUI() {
  const s = current;
  if (!s) { const b = $('#cmCount'); if (b) b.textContent = ''; }
  $('#pTitle').textContent = s ? s.title : '还没有播放的歌曲';
  $('#pArtist').textContent = s ? s.author : '从 B 站发现好音乐';
  $('#pCover').style.backgroundImage = s && s.pic ? 'url("' + pic(s.pic) + '")' : '';
  $('#lyricTitle').textContent = s ? s.title : '—';
  $('#lyricArtist').textContent = s ? s.author : '—';
  $('#lyricBg').style.backgroundImage = s && s.pic ? 'url("' + pic(s.pic) + '")' : '';
  $('#lyricCover').style.backgroundImage = s && s.pic ? 'url("' + pic(s.pic) + '")' : '';
  const lm = $('#lyricMeta');
  if (lm) {
    // 音源显示：优先标出「实际在播的来源」；换过源的额外注明原来属于哪个平台
    let srcName = '—';
    if (s) {
      const origin = songSource(s);
      if (s._altBvid) {
        srcName = sourceLabel(origin) + ' → 哔哩哔哩（换源）';
      } else {
        srcName = sourceLabel(origin);
      }
    }
    lm.innerHTML = s ? [
      ['音源', srcName],
      s.album ? ['专辑', s.album] : null,
      ['时长', s.duration || (s.durationSec ? secStr(s.durationSec) : '—')]
    ].filter(Boolean).map(x => '<span class="lm"><i>' + esc(x[0]) + '</i>' + esc(x[1]) + '</span>').join('') : '';
  }
  updateLikeUI();
}
/* ---------- 当前"活动媒体" ----------
 * 正常听歌时活动媒体是 <audio>；打开 MV 页后活动媒体换成 <video>。
 * 播放条（进度、时间、播放/暂停、上一首下一首）统一通过下面这几个函数取值，
 * 这样 MV 播放时底部进度条也会跟着动，而不是一直卡住不动。
 */
/* MV 是否"接管"播放条。
 * 两种情形都算接管：① 正在 MV 页；② 离开了 MV 页但视频还在放（比如去翻评论）。
 * 第二种必须也算，否则用户在评论页点底下的暂停键会去操作音频，MV 停不下来。 */
function mvActive() {
  if (!mvState || !mvState.available || !mvState.src) return false;
  if (view === 'mv') return true;
  const v = $('#mvVideo');
  return !!(v && !v.paused && !v.ended);
}
function activeMedia() { return mvActive() ? $('#mvVideo') : audio; }
function activePlaying() {
  const m = activeMedia();
  return !!(m && !m.paused && !m.ended);
}
function syncTransport() {
  const m = activeMedia();
  setIco('#btnPlay', activePlaying() ? 'pause' : 'play', 'fill');
  // 进度条与时间
  const d = (m && isFinite(m.duration) && m.duration > 0) ? m.duration : 0;
  $('#seek').value = d ? Math.round((m.currentTime || 0) / d * 1000) : 0;
  $('#curTime').textContent = secStr((m && m.currentTime) || 0);
  $('#durTime').textContent = secStr(d);
  // 播放条加个视觉标记，明确现在拖的是 MV 进度
  const bar = $('.player');
  if (bar) bar.classList.toggle('is-mv', mvActive());
}
/* MV 播放时点播放条：别去操作已暂停的 audio，要在「继续放 MV / 重新放音频」之间选 */
function togglePlay() {
  if (mvActive()) {
    const v = $('#mvVideo');
    if (v.paused) {
      // 音轨被音频接管过就先把音频停下，避免双声
      if (!audio.paused) audio.pause();
      wantPlay = true;
      v.play().catch(() => toast('点击画面开始播放'));
    } else {
      wantPlay = false;          // 用户主动暂停：之后从 MV 返回也不要自动放音频
      v.pause();
    }
    return;
  }
  // 有预选歌曲但还没播过 → 从它开始播（启动时的"待播"就是走这条路真正发声）
  if (!audio.src && presetSong) {
    const p = presetSong, pool = presetPool.slice(), i = Math.max(0, pool.findIndex(x => x.id === p.id));
    presetSong = null;
    playSong(p, pool.length ? pool : [p], i);
    return;
  }
  if (!audio.src) { if (queue.length) playSong(queue[qIndex >= 0 ? qIndex : 0], queue, qIndex >= 0 ? qIndex : 0); else toast('先在发现页或搜索页选一首歌'); return; }
  if (audio.paused) { wantPlay = true; audio.play().catch(() => {}); }
  else { wantPlay = false; audio.pause(); }
}
let radioBusy = false;
/* 「随便听听」的音源策略，可在设置里改：
 *   mix 三源混合 / bili 仅B站 / qq 仅QQ / nc 仅网易云
 * 混合模式下每次随机挑一个源，保证听感不会永远卡在同一个平台。 */
const RADIO_SOURCES = {
  bili: { name: 'B 站', url: () => '/api/radio', pick: r => (r && r.list) || [] },
  nc: { name: '网易云', url: () => '/api/nc/recommend', pick: r => (r && r.songs) || [] },
  qq: { name: 'QQ 音乐', url: () => '/api/qq/toplist?id=26&n=30', pick: r => (r && r.list) || [] },
};
/* 用户勾选的音源集合（多选）。兼容老数据：
 * 旧版 radioSource 是 'mix'/'bili'/'qq'/'nc' 单值字符串，这里统一转成数组。 */
function radioSourceKeys() {
  const raw = library.settings.radioSource;
  const all = ['qq', 'nc', 'bili'];
  if (Array.isArray(raw)) {
    const picked = raw.filter(k => RADIO_SOURCES[k]);
    return picked.length ? picked : all;   // 一个都没勾就当作全选，避免没歌可播
  }
  if (raw === 'mix' || raw == null) return all;
  return RADIO_SOURCES[raw] ? [raw] : all;
}
/* 本次实际用哪个源：从勾选的源里随机挑一个，多选时听感不会卡在同一个平台 */
function radioSourceList() {
  const keys = radioSourceKeys();
  return [keys[Math.floor(Math.random() * keys.length)]];
}
/* 取一批推荐歌曲。返回 { list, from }，list 为空表示这个源没取到。 */
async function fetchRadioBatch() {
  const keys = radioSourceList();
  for (const k of keys) {
    const def = RADIO_SOURCES[k];
    if (!def) continue;
    try {
      const r = await api(def.url());
      const list = (def.pick(r) || []).filter(s => s && s.id);
      if (list.length) return { list: list, from: def.name };
    } catch (e) { /* 换下一个源 */ }
  }
  return { list: [], from: '' };
}
/* 队列播完后自动续播：向「随便听听」要一批音乐追加到队列末尾，避免永远只播一首 */
async function extendQueueByRadio() {
  if (radioBusy) return false;
  radioBusy = true;
  try {
    const batch = await fetchRadioBatch();
    const list = batch.list;
    if (!list.length) return false;
    const have = new Set(queue.map(s => s && s.id));
    const add = list.filter(s => s && s.id && !have.has(s.id));
    if (!add.length) return false;
    const at = queue.length;
    queue = queue.concat(add);
    renderDrawer();
    toast('自动续播：从「随便听听」补了 ' + add.length + ' 首（' + batch.from + '）');
    playSong(queue[at], queue, at);
    return true;
  } catch (e) {
    return false;
  } finally {
    radioBusy = false;
  }
}
/* 队列是空的但有"启动预选"歌曲时，把预选池装进队列，
 * 这样点下一首/上一首才有歌可切（之前队列空 → next() 直接 return，按钮像坏了）。 */
function ensureQueueFromPreset() {
  if (queue.length) return true;
  if (!presetSong && !presetPool.length) return false;
  const pool = presetPool.length ? presetPool.slice() : [presetSong];
  const cur = presetSong || pool[0];
  let i = pool.findIndex(x => cur && x.id === cur.id);
  if (i < 0) i = 0;
  queue = pool;
  qIndex = i;
  if (!current) current = pool[i];
  presetSong = null;
  return true;
}

async function next(manual = true) {
  if (!queue.length) { if (!ensureQueueFromPreset()) return; }
  else if (!current && presetSong) ensureQueueFromPreset();
  // 正在看 MV 时切歌：必须把视频停掉，否则旧 MV 会一直在后台播。
  // 停在 MV 页的「跳到新歌的 MV」由 playSong 里的 followMvAfterSwitch 兜住。
  const wasMv = view === 'mv';
  mvFollow = false;
  stopVideo(true);
  // 单曲循环其实没换歌：留在 MV 页重头播同一首的 MV 更符合预期
  if (mode === 1 && !manual && !wasMv) { audio.currentTime = 0; audio.play().catch(() => {}); return; }
  if (mode === 1 && manual && wasMv) { replayMvHere(); return; }
  if (wasMv) mvFollow = true;              // 在 MV 页切歌：新歌有 MV 就跟过去
  let i = qIndex + 1;
  if (mode === 2) i = Math.floor(Math.random() * queue.length);
  if (i >= queue.length) {
    // 队列放完了：优先自动续播推荐，拿不到再退回列表循环
    if (await extendQueueByRadio()) return;
    i = 0;
  }
  // 上面这一等可能过去好几秒，用户早离开了 MV 页，那就别再把人拽回去
  if (mvFollow && view !== 'mv') mvFollow = false;
  playSong(queue[i], queue, i);
}

/* 单曲循环且在 MV 页点「下一首」：重新播当前这首的 MV，不换歌 */
function replayMvHere() {
  const s = current;
  if (!s || !s.id) return;
  const p = mvParams(s);
  if (!p) { go('discover', false); return; }
  try { audio.currentTime = 0; } catch (e) {}
  audio.pause();
  openMv(s);
}
function isNCsong(s) { return !!(s && (s.source === 'netease' || String(s.id).startsWith('nc-'))); }
function isQQSong(s) { return !!(s && (s.source === 'qq' || String(s.id).startsWith('qq-'))); }
/* 码率标签压缩成单行短标签：'176 kbps' → '176K'，避免播放条被撑成两行 */
function fmtQuality(q) {
  const t = String(q || '').trim();
  if (!t) return '标准';
  const m = t.match(/(\d+(?:\.\d+)?)\s*kbps/i);
  if (m) return Math.round(Number(m[1])) + 'K';
  return t.length > 5 ? t.slice(0, 5) : t;
}
/* 从搜索里点歌：插播到当前队列的“正在播放”之后，放完自动回到原歌单；
   若当前没有队列，就以它起一个队列，末尾由 extendQueueByRadio 自动续播推荐 */
function playInsert(song) {
  if (!song || !song.id) return;
  if (!queue.length || qIndex < 0) {
    queue = [song]; qIndex = 0;
    playSong(song, queue, 0);
    return;
  }
  if (queue[qIndex] && queue[qIndex].id === song.id) {
    audio.play().catch(() => { });
    return;
  }
  const at = qIndex + 1;
  // 已经插过就不重复插，直接跳过去
  const exist = queue.findIndex((s, i) => i > qIndex && s && s.id === song.id);
  if (exist >= 0) { playSong(queue[exist], queue, exist); return; }
  queue.splice(at, 0, song);
  playSong(song, queue, at);
  renderDrawer();
  toast('已插播：播完继续原歌单');
}
function prev() {
  if (!queue.length) ensureQueueFromPreset();
  if (!queue.length) return;
  const wasMv = view === 'mv';
  mvFollow = wasMv;                        // 在 MV 页切上一首：同样跟着跳
  stopVideo(true);
  let i = qIndex - 1; if (i < 0) i = queue.length - 1;
  playSong(queue[i], queue, i);
}
/* 播放模式：0 列表循环 / 1 单曲循环 / 2 随机播放。
 * 必须落盘到 library.settings.playMode —— 以前只存在 mode 这个内存变量里，
 * 重启后回到列表循环，用户每次都得重设一遍（用户反馈过这个问题）。 */
const MODE_NAMES = ['列表循环', '单曲循环', '随机播放'];
function applyMode(next, persist) {
  mode = ((Number(next) || 0) % 3 + 3) % 3;
  setIco('#btnMode', ['repeat', 'repeat1', 'shuffle'][mode]);
  const b = $('#btnMode');
  if (b) b.title = MODE_NAMES[mode];
  if (persist) { library.settings.playMode = mode; saveLibrary(); }
}
function cycleMode() {
  applyMode(mode + 1, true);
  toast('播放模式：' + MODE_NAMES[mode]);
}
audio.addEventListener('timeupdate', () => {
  // MV 播放中进度条归视频管，这里直接让位，避免两个时间源互相覆盖
  if (mvActive()) return;
  tickTrack(audio.currentTime);
  const d = audio.duration || 0;
  $('#seek').value = d ? Math.round(audio.currentTime / d * 1000) : 0;
  $('#curTime').textContent = secStr(audio.currentTime);
  $('#durTime').textContent = secStr(d);
  updateLyricHighlight();
  pushMediaState(false);   // SMTC 进度（内部限流 500ms）
});
/* mvState.opening：从点开 MV 到解析出地址这段"空窗期"。
 * 这期间 audio.pause() 会触发 pause 事件，若只看 mvActive() 会把图标错设成"播放"，
 * 所以要把它也算进"MV 占用中"。 */
function mvBusy() { return !!(mvState && mvState.opening); }
audio.addEventListener('play', () => {
  if (!mvActive() && !mvBusy()) setIco('#btnPlay', 'pause', 'fill');
  pushMediaState(true);
  // 开始播放后采样响度（延迟一点，等开头静音过去）
  if (current && library.settings.loudnessNormalize !== false) {
    setTimeout(() => { analyzeLoudness(current).catch(() => {}); }, 1200);
  }
});
audio.addEventListener('pause', () => { if (!mvActive() && !mvBusy()) setIco('#btnPlay', 'play', 'fill'); pushMediaState(true); });
audio.addEventListener('ended', () => { settleTrack(true); next(false); });
/* MV 的视频事件：进度同步到底部播放条，播完按音频同一套逻辑切下一首 */
(function bindMvVideo() {
  const v = $('#mvVideo');
  if (!v) return;
  v.addEventListener('timeupdate', () => { if (mvActive()) syncTransport(); });
  v.addEventListener('durationchange', () => { if (mvActive()) syncTransport(); });
  v.addEventListener('play', () => { if (mvActive()) syncTransport(); });
  v.addEventListener('pause', () => { if (mvActive()) syncTransport(); });
  v.addEventListener('ended', () => { if (mvActive()) next(false); });
  // 视频开始播放时兜底停掉音频，杜绝“MV 和歌曲同时出声”
  v.addEventListener('playing', () => { if (mvActive() && !audio.paused) audio.pause(); });
})();
audio.addEventListener('error', () => { if (audio.src) toast('音源播放失败，可能已过期或需要登录'); });

/* ---------- 逐字歌词 ---------- */
let lyricType = '';
let lyricReq = 0;

/* ---------- 桌面歌词 ----------
 * 悬浮窗由 WinUI 外壳（LyricWindow）负责显示，网页只做两件事：
 *   ① 设置页开关 → 通知外壳建/关窗口
 *   ② 歌词换行 → 把「当前句 + 下一句」推给外壳
 * 用 hasWebView() 判断在真应用里还是普通浏览器（浏览器里没有桌面歌词）。
 */
let desktopLyricOn = false;
let dlLastIdx = -1;          // 上次推送的行号
let dlLastProgress = -1;     // 上次推送的进度（用于过滤微小变化，避免每帧都发）

/* 桌面歌词的样式参数，存进 library.settings.desktopLyric，可在设置里调 */
const DL_COLOR_DEFAULT = { text: '#FFFFFF', lit: '#FFC13C' };
function dlStyle() {
  const d = library.settings.desktopLyric || {};
  // 颜色支持两种写法：#RRGGBB；老数据可能没有，给默认白字/橙高亮
  const text = /^#[0-9a-fA-F]{6}$/.test(d.textColor || '') ? d.textColor : DL_COLOR_DEFAULT.text;
  const lit = /^#[0-9a-fA-F]{6}$/.test(d.litColor || '') ? d.litColor : DL_COLOR_DEFAULT.lit;
  return {
    fontSize: Number(d.fontSize) || 30,
    opacity: d.opacity == null ? 1 : Number(d.opacity),
    twoLines: d.twoLines !== false,        // 默认双行
    locked: !!d.locked,
    textColor: text,
    litColor: lit,
    enabled: !!d.enabled,     // 桌面歌词开关状态，重启后据此恢复
  };
}
function hexToRgbInt(hex) {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(String(hex || ''));
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
function pushDlStyle() {
  const s = dlStyle();
  postToShell({
    type: 'lyricStyle', fontSize: s.fontSize, opacity: s.opacity,
    twoLines: s.twoLines, locked: s.locked,
    textColor: s.textColor, litColor: s.litColor,
  });
}

function hasWebView() {
  return !!(window.chrome && window.chrome.webview && window.chrome.webview.postMessage);
}
function postToShell(msg) {
  try { if (hasWebView()) window.chrome.webview.postMessage(msg); } catch (e) {}
}
function setDesktopLyric(on) {
  desktopLyricOn = !!on;
  // 记住开关状态：不写进设置的话，下次启动永远是关闭（用户明确反馈过这个问题）
  library.settings.desktopLyric = Object.assign(dlStyle(), { enabled: desktopLyricOn });
  saveLibrary();
  postToShell({ type: 'lyricToggle', on: desktopLyricOn });
  syncDlButton();            // 按钮状态统一走这里，右键关闭时也能同步
  dlLastIdx = -1;
  dlLastProgress = -1;
  if (desktopLyricOn) {
    setTimeout(pushDlStyle, 150);   // 窗口刚建好，稍等再推样式
    setTimeout(() => { pushDesktopLyric(true); startDlTicker(); }, 200);
  } else {
    stopDlTicker();
  }
  toast(desktopLyricOn ? '桌面歌词已开启，可拖动调整位置' : '桌面歌词已关闭');
}

/* 「词」按钮与设置页按钮的状态同步（开启=橙色高亮） */
function syncDlButton() {
  const barBtn = $('#btnDesktopLyric');
  if (barBtn) barBtn.classList.toggle('active', desktopLyricOn);
  const setBtn = $('#settingDesktopLyric');
  if (setBtn) setBtn.textContent = desktopLyricOn ? '关闭' : '开启';
}
/* 歌词窗口被外部关掉（右键退出/崩溃）时，把界面状态复位 */
function onDlClosed() {
  if (!desktopLyricOn) return;
  desktopLyricOn = false;
  library.settings.desktopLyric = Object.assign(dlStyle(), { enabled: false });
  saveLibrary();
  stopDlTicker();
  syncDlButton();
  toast('桌面歌词已关闭');
}
// 供外壳通过 ExecuteScriptAsync 调用（右键关掉歌词窗口时复位按钮）
window.__onDlClosed = onDlClosed;

// 页面隐藏 / 关闭时把当前这首结算掉，否则最后听的歌不会被记住
window.addEventListener('pagehide', () => { try { settleTrack(false); } catch (e) {} });

// 托盘菜单 → 打开偏好设置
window.__trayOpenSettings = function () {
  try { go('settings', false); } catch (e) {}
};

/* ---------- 系统媒体键（SMTC）：外壳 ↔ 网页 ----------
 * 外壳收到键盘媒体键/耳机线控后调用 window.__mediaKey(action)，转发到现有播放控制。 */
window.__mediaKey = function (action) {
  try {
    if (action === 'play' || action === 'pause') {
      // 明确指定播放/暂停，而不是 toggle：按系统播放键时要确保是播放态
      if (action === 'play' && audio.paused) togglePlay();
      else if (action === 'pause' && !audio.paused) togglePlay();
    } else if (action === 'next') next();
    else if (action === 'prev') prev();
  } catch (e) {}
};
/* 把当前播放状态/元数据推给外壳， brush 系统媒体中心。
 * 在 play/pause/timeupdate/切歌 等时机调用；限流到 500ms 一次避免刷屏。 */
let _smtcLast = 0;
function pushMediaState(force) {
  if (!hasWebView()) return;
  const now = Date.now();
  if (!force && now - _smtcLast < 500) return;
  _smtcLast = now;
  const s = current || {};
  postToShell({
    type: 'mediaState',
    playing: !(audio.paused) && !mvActive(),
    title: s.title || '',
    artist: s.author || '',
    cover: s.pic ? pic(s.pic) : '',
    position: isFinite(audio.currentTime) ? audio.currentTime : 0,
    duration: isFinite(audio.duration) ? audio.duration : 0
  });
}
/* 把当前歌词行 + 下一行 + 演唱进度推给悬浮窗。
 * force=true 时忽略缓存强制推。
 * 注意：换行时才推「文本」，但进度要按帧持续推（见 dlTick），否则 KTV 高亮不动。 */
function pushDesktopLyric(force) {
  if (!desktopLyricOn) return;
  // 没有歌词时不空着，给一句占位文案，免得歌词窗一片空白
  if (!lyricLines.length) {
    postToShell({ type: 'lyricLines', cur: '橙汁音乐 正在播放中', next: '', progress: 1 });
    return;
  }
  const t = audio.currentTime || 0;
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) { if (lyricLines[i].t <= t + 0.15) idx = i; else break; }
  if (idx < 0) idx = 0;
  const line = lyricLines[idx] || {};
  // 演唱进度：这句从 line.t 唱到 line.end
  const start = Number(line.t) || 0;
  const end = Number(line.end) || 0;
  let progress = 1;
  if (end > start) progress = Math.max(0, Math.min(1, (t - start) / (end - start)));
  else progress = 1;

  const cur = line.text || '';
  const nxt = (lyricLines[idx + 1] && lyricLines[idx + 1].text) || '';

  // 同一句里进度变化也要推（每帧），否则 KTV 效果整句不动
  const changed = force || idx !== dlLastIdx || Math.abs(progress - dlLastProgress) > 0.004;
  if (!changed) return;
  dlLastIdx = idx;
  dlLastProgress = progress;
  postToShell({ type: 'lyricLines', cur: cur, next: nxt, progress: progress });
}

/* 进度定时器：每 80ms 推一次，保证逐字高亮平滑跟唱 */
let dlTickTimer = null;
function startDlTicker() {
  stopDlTicker();
  dlTickTimer = setInterval(() => { try { pushDesktopLyric(false); } catch (e) {} }, 80);
}
function stopDlTicker() {
  if (dlTickTimer) { clearInterval(dlTickTimer); dlTickTimer = null; }
}
/* 音源降级契约：歌词多级兜底。
 * 原音源（QQ/网易云/B站）拿不到歌词时，统一用「歌名 + 歌手 + 时长」去网易云曲库匹配。
 * 时长是防止匹配到同名翻唱/串烧的最可靠依据，必须带上。 */
async function matchLyricFallback(title, author, durationMs) {
  if (!title) return null;
  const dur = Number(durationMs) || (isFinite(audio.duration) ? Math.round(audio.duration * 1000) : 0);
  try {
    return await api('/api/nc/lyric-match?title=' + encodeURIComponent(title)
      + '&author=' + encodeURIComponent(author || '') + '&duration=' + (dur || 0));
  } catch (e) { return null; }
}
async function loadLyrics(id, cid, title, author, isNCExplicit, durationMs, isQQExplicit) {
  const myReq = ++lyricReq;
  lyricLines = []; lyricActive = -1;
  lyricExclude = [];                // 换歌了，上一首试过的匹配名单要清掉
  dlLastIdx = -1;                   // 换歌了，桌面歌词的缓存行号要重置
  pushDesktopLyric(true);
  $('#lyricLines').scrollTop = 0;   // 换歌时别沿用上一首的滚动位置
  $('#lyricLines').innerHTML = '<div class="lyric-empty">正在读取歌词…</div>';
  const isQQ = isQQExplicit === true || String(id).startsWith('qq-');
  const isNC = isNCExplicit === true || String(id).startsWith('nc-');
  let r, via = '';
  if (isQQ) {
    r = await api('/api/qq/lyric?id=' + encodeURIComponent(String(id).replace(/^qq-/, '')));
    via = 'qq';
  } else if (isNC) {
    // 网易云接口要纯数字 id，传入的可能是 'nc-509781655' 形式，必须去掉前缀
    r = await api('/api/nc/lyric?id=' + encodeURIComponent(String(id).replace(/^nc-/, '')));
    via = 'netease';
  } else {
    /* B 站源不用视频 CC 字幕当歌词。
     * CC 字幕是视频内容本身（开箱、解说、剧情片段），跟这首歌没关系：
     * 实测播放「轨迹」时，字幕页面显示的是某段开锁视频的对白
     * （「兄弟们啊」「来开锁了」「你看我这款锁能不能开啊」），用户直接反馈了这个问题。
     * 所以 B 站源也统一走「歌名 + 歌手 + 时长」到正版曲库匹配，匹配不到就明说没歌词。 */
    r = null; via = '';
  }
  // 统一降级：任何音源歌词为空都走匹配兜底（原来的 B站专属逻辑扩展到 QQ/网易云）
  if (!((r && r.lines) || []).length && title) {
    $('#lyricLines').innerHTML = '<div class="lyric-empty">正在匹配歌词…</div>';
    const m = await matchLyricFallback(title, author, durationMs);
    if (myReq !== lyricReq) return;
    if (m && (m.lines || []).length) { r = m; via = 'match'; }
  }
  if (myReq !== lyricReq) return;
  applyLyricResult(r, via);
}

/* 把一份歌词结果渲染到歌词页。换歌走 loadLyrics，用户点「重新匹配」走 rematchLyric，
 * 两边共用这一段，避免两处各写一套 note 文案和渲染逻辑。 */
function applyLyricResult(r, via) {
  lyricLines = (r && r.lines) || [];
  lyricType = (r && r.type) || via;
  const srcName = (r && r.source) === 'qq' ? 'QQ音乐' : '网易云';
  const note = lyricType === 'yrc' || lyricType === 'ttml'
    ? '逐字歌词 · ' + lyricType.toUpperCase() + ' · 点击跳转'
    : (via === 'match' ? '歌词来自' + srcName + '匹配 · ' + ((r && r.matched) || '') + ' · 点击跳转'
    : (via === 'qq' ? 'QQ 音乐歌词 · 点击跳转' : (via === 'netease' ? '网易云歌词 · 点击跳转'
    : (via === 'cc' ? '视频字幕 · 点击跳转' : '没有匹配到歌词'))));
  $('#lyricNote').textContent = note;
  if (!lyricLines.length) {
    const why = (r && r.message) || '';
    $('#lyricLines').innerHTML = '<div class="lyric-empty">没有可用歌词<br>'
      + esc(why || '可以点右下角「重新匹配歌词」换一个候选') + '</div>';
    pushDesktopLyric(true);            // 没歌词也要让悬浮窗显示歌名，而不是上一首的残留
    return;
  }
  $('#lyricLines').innerHTML = lyricLines.map((l, i) => {
    const words = l.words && l.words.length
      ? l.words.map((w, wi) => '<span class="lyric-word" data-line="' + i + '" data-w="' + wi + '" data-t="' + (w.t || l.t) + '">' + esc(w.text) + '</span>').join('')
      : esc(l.text);
    const tag = l.words && l.words.length > 1 ? '<span class="lyric-tag">逐字</span>' : '';
    const trans = l.trans ? '<span class="lyric-trans">' + esc(l.trans) + '</span>' : '';
    return '<div class="lyric-line" data-i="' + i + '"><span class="lyric-text">' + words + '</span>' + tag + trans + '</div>';
  }).join('');
  lyricActive = -1;
  $('#lyricLines').scrollTop = 0;
  pushDesktopLyric(true);              // 歌词就绪，立刻把第一句推给桌面歌词
}

/* 歌词不对时的「重新匹配」：带着已试过的结果再去匹配一次，点一次换一个候选。
 * 试完了就把名单清空，下次从头再来。 */
async function rematchLyric() {
  const s = current;
  if (!s) { toast('还没有播放歌曲'); return; }
  const btn = $('#lyRematch');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '匹配中…'; }
  try {
    const dur = Number(s.durationMs) || (isFinite(audio.duration) ? Math.round(audio.duration * 1000) : 0);
    const r = await api('/api/nc/lyric-match?title=' + encodeURIComponent(s.title || '')
      + '&author=' + encodeURIComponent(s.author || '')
      + '&duration=' + (dur || 0)
      + '&exclude=' + encodeURIComponent(lyricExclude.join(',')));
    if (!r || !((r.lines) || []).length) {
      if (lyricExclude.length) {
        lyricExclude = [];                     // 换了一圈，下次从第一个重新开始
        toast((r && r.message) || '没有更多匹配结果，已重置');
      } else {
        toast((r && r.message) || '没有匹配到歌词');
      }
      return;
    }
    if (r.matchedId) lyricExclude.push(String(r.matchedId));
    lyTabsToLyric();                           // 有结果就切回歌词页，别停在「歌曲信息」
    applyLyricResult(r, 'match');
    toast('已换一个匹配结果：' + ((r.matched) || ''));
  } catch (e) {
    toast('重新匹配失败：' + (e.message || ''));
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || '重新匹配歌词'; }
  }
}
/* 歌词页有两个标签，重新匹配成功后要保证用户看得到结果 */
function lyTabsToLyric() {
  const tab = document.querySelector('.ly-tabs button[data-ly="lyric"]');
  if (tab && !tab.classList.contains('on')) tab.click();
}
function updateLyricHighlight() {
  if (!lyricLines.length) return;
  const t = audio.currentTime;
  let idx = -1;
  for (let i = 0; i < lyricLines.length; i++) { if (lyricLines[i].t <= t + 0.15) idx = i; else break; }
  if (idx < 0) return;
  const line = lyricLines[idx];
  // 逐字高亮
  // 注意：data-w 是「该行内部的词序号」，而页面上所有行的词都带这个类。
  // 之前用全局的 .lyric-word 去套当前行的 words[wi]，跨行索引错位，
  // 长句（如连续"哈"）就会缩成一团橙色方块。这里必须先按行号过滤。
  if (line.words && line.words.length > 1) {
    const words = line.words;
    $$('.lyric-word').forEach(w => {
      const inThisLine = Number(w.dataset.line) === idx;
      if (!inThisLine) {
        if (w.classList.contains('karaoke')) w.classList.remove('karaoke');
        return;
      }
      const wi = Number(w.dataset.w);
      const cur = words[wi];
      if (!cur) { w.classList.remove('karaoke'); return; }
      const wt = Number(cur.t) || 0;
      const nxt = words[wi + 1];
      const end = nxt ? Number(nxt.t) : (line.end || wt + 3);
      // 已唱过 = 比当前时间早；正在唱的那一个词也点亮，视觉上才不会断
      w.classList.toggle('karaoke', t >= wt);
    });
  }
  if (idx === lyricActive) return;
  lyricActive = idx;
  pushDesktopLyric(false);        // 换行了，同步给桌面歌词悬浮窗
  const nodes = $$('.lyric-line');
  nodes.forEach(n => n.classList.toggle('active', Number(n.dataset.i) === idx));
  if (nodes[idx]) {
    // 用 rect 差值定位：offsetTop 依赖 offsetParent，父级换了定位基准就会偏，
    // 表现就是「当前行卡在顶部、被工具行压住」。rect 只跟实际渲染位置有关，最稳。
    const box = $('#lyricLines');
    const el = nodes[idx];
    const br = box.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const delta = (er.top - br.top) - (box.clientHeight - er.height) / 2;
    box.scrollTop = Math.max(0, box.scrollTop + delta);
  }
}
function toggleLyric(show) {
  const el = $('#lyricPage');
  if (!el) return;
  const on = show == null ? !el.classList.contains('show') : show;
  el.classList.toggle('show', on);
}

/* 悄悄探一次「这首歌有没有 MV」，有就点亮播放条上的小橙点。
 * 不阻塞播放、失败就静默；按钮本身永远可点（点进去会显示具体原因）。 */
let mvProbeReq = 0;
async function probeMv(song) {
  const btn = $('#btnMv');
  if (!btn) return;
  const p = song && song.id ? mvParams(song) : null;
  // 探测期间先置灰，避免用户在「还不知道有没有」时点进去看一片空白
  btn.classList.remove('has-mv');
  btn.classList.add('mv-pending');
  btn.disabled = true;
  btn.title = '正在检查 MV…';
  if (!p) {
    btn.classList.remove('mv-pending');
    btn.classList.add('mv-none');
    btn.title = '这首歌没有 MV';
    return false;
  }
  const my = ++mvProbeReq;
  let r = null;
  try { r = await api('/api/mv?source=' + p.source + '&id=' + encodeURIComponent(p.id) + (p.cid ? '&cid=' + encodeURIComponent(p.cid) : '')); }
  catch (e) { r = null; }
  if (my !== mvProbeReq) return null;                   // 期间已经切歌，结论作废
  const on = !!(r && r.available);
  btn.classList.remove('mv-pending');
  // 没有 MV 就把按钮真正灰掉（disabled），点不动，也不用点进去看「暂无地址」
  btn.classList.toggle('has-mv', on);
  btn.classList.toggle('mv-none', !on);
  btn.disabled = !on;
  btn.title = on
    ? ('看 MV' + (r.title ? '：' + r.title : '') + ((r.qualities || []).length ? '（最高 ' + r.qualities[0].name + '）' : ''))
    : ('这首歌没有 MV' + (r && r.message ? '：' + r.message : ''));
  return on;
}

/* ---------- MV（二级页面）----------
 * 三个音源统一走 /api/mv：B 站直接播它的视频；QQ / 网易云播对应 MV。
 * 设计要点：
 *  ① 进页面就把音频暂停，避免 MV 和音频同时出声；
 *  ② 离开 MV 页"不停"视频：去翻评论、看歌单、搜索时 MV 继续播（用 leaveMvStage 只退全屏）；
 *     只有切歌、用户点暂停、或重新打开 MV 时才真正 stopVideo。
 *  ③ 拿不到 MV 时给出明确原因，并允许「看这首歌的视频」兜底（B 站源）。
 */
let mvReq = 0;
let mvState = { song: null, source: '', id: '', available: false, src: '', qualities: [], activeKey: '' };

function mvParams(s) {
  if (!s) return null;
  if (isQQSong(s)) return { source: 'qq', id: String(s.mid || s.id).replace(/^qq-/, '') };
  if (isNCsong(s)) return { source: 'nc', id: String(s.id).replace(/^nc-/, ''), mvid: s.mvid || s.mv || '' };
  return { source: 'bili', id: String(s.bvid || s.id).replace(/^bili-/, ''), cid: s.cid || '' };
}

function renderMvQualities() {
  const box = $('#mvQualities');
  const list = mvState.qualities || [];
  if (list.length < 2) { box.innerHTML = ''; return; }   // 只有一档就不占地方
  box.innerHTML = list.map(q =>
    '<button data-q="' + esc(q.key) + '" class="' + (q.key === mvState.activeKey ? 'on' : '') + '">' + esc(q.name) + '</button>'
  ).join('');
}

/* silent=true：只停视频、不恢复音频（切歌场景用，否则会短暂放出旧歌） */
function stopVideo(silent) {
  const v = $('#mvVideo');
  if (!v) return;
  // 记住视频播到哪了，回到听歌态时音频要接着这个时间放，保持音画进度一致
  const vTime = isFinite(v.currentTime) ? v.currentTime : 0;
  try { v.pause(); } catch (e) {}
  v.removeAttribute('src');
  try { v.load(); } catch (e) {}   // 清掉缓冲与连接
  if (mvState) {
    mvState.playing = false;
    // 保留播放进度：silent 模式不恢复音频，若不记下来，下次点 MV 就会从头播。
    // （以前这里无条件清 0，导致"暂停后关 MV 再点开就从第一秒开始"）
    mvState.seekTo = vTime > 0 ? vTime : 0;
  }
  if (silent) { syncTransport(); return; }
  // 视频停了就回到听歌态：把音频接着 MV 的进度放，播放条交还给 audio
  if (audio.src && audio.paused && wantPlay) {
    if (vTime > 0 && isFinite(audio.duration) && audio.duration > 0) {
      try { audio.currentTime = Math.min(vTime, audio.duration - 0.5); } catch (e) {}
    }
    audio.play().catch(() => {});
  }
  syncTransport();
}

/* 离开 MV 页但不停视频：用户去翻评论、看歌单时 MV 应该继续播。
 * 只做两件收尾：退出网页全屏（否则会盖住新页面）、记住 MV 仍在播。 */
function leaveMvStage() {
  const st = document.querySelector('.mv-stage');
  if (st && st.classList.contains('mv-fs')) {
    st.classList.remove('mv-fs');
    setIco('#mvFull', 'expand');
    $('#mvFull').title = '网页全屏';
  }
  if (mvState && mvState.src) mvState.playing = true;   // 标记：MV 还在后台播
}

/* MV 没拿到（无版权/解析失败）时，把音频原地接着放，不要让用户停在空白页还没声音 */
function returnToAudioIfNeeded() {
  if (audio.src && audio.paused && wantPlay) audio.play().catch(() => {});
  syncTransport();
}

/* 音频此刻是"用户在放"还是"被 MV 顶掉了"。
 * 用 wantPlay 记录用户意图：点暂停才置 false，自动切歌/打开 MV 不算暂停。 */

function openMv(song) {
  const s = song || current;
  if (!s || !s.id) { toast('先播放一首歌，再看它的 MV'); return; }
  const p = mvParams(s);
  if (!p) return;
  // 已经在看这首歌的 MV：只把页面切过去，窗口和进度全不动，绝不重放
  if (view === 'mv' && mvState && mvState.available && mvState.src && mvState.song && mvState.song.id === s.id) {
    return;
  }
  // 记住此刻的播放进度：MV 要接着这里往下放。
  // 关键：优先读「视频当前时间」（离开 MV 页去翻评论时 MV 还在放，此时音频是暂停的，
  //       只听 audio.currentTime 会拿到旧值或 0，导致重新点 MV 就从头播）。
  // 其次读音频进度，并留一点余量避免刚好落在结尾。
  const vNow = (function () {
    const v = $('#mvVideo');
    if (!v) return 0;
    // 只有当这个视频确实属于当前这首歌时才算数
    const sameSong = mvState && mvState.song && mvState.song.id === s.id;
    return sameSong && isFinite(v.currentTime) && v.currentTime > 0 ? v.currentTime : 0;
  })();
  const aNow = audio.src && isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime : 0;
  let seekTo = vNow > 0 ? vNow : aNow;
  // 若正好停在结尾附近，就退回到结尾前 1 秒，避免进去立刻结束、看起来像"重播"
  if (isFinite(audio.duration) && audio.duration > 0 && seekTo > audio.duration - 2) seekTo = Math.max(0, audio.duration - 2);
  mvState = {
    song: s, source: p.source, id: p.id, available: false, src: '', qualities: [],
    activeKey: '', seekTo, playing: false, opening: true
  };
  toggleLyric(false);
  // 音频让位（MV 自带声音，两个一起放很吵）。注意：这是"被顶掉"，不是用户暂停，
  // 所以 wantPlay 保持原状，从 MV 返回时还能接着放。
  try { if (!audio.paused) audio.pause(); } catch (e) {}
  go('mv');
  // 这里只清视频画面，不能走 stopVideo（它会把音频恢复播放）
  const v0 = $('#mvVideo');
  try { v0.pause(); } catch (e) {}
  v0.removeAttribute('src');
  try { v0.load(); } catch (e) {}
  v0.removeAttribute('poster');
  $('#mvLoading').style.display = 'flex';
  $('#mvLoadText').textContent = '正在获取 MV…';
  $('#mvEmpty').style.display = 'none';
  $('#mvFallback').style.display = 'none';
  $('#mvQualities').innerHTML = '';
  $('#mvTitle').textContent = s.title || 'MV';
  $('#mvSub').textContent = s.author || '';
  $('#mvKind').textContent = p.source === 'bili' ? '视频（B 站）' : (p.source === 'qq' ? 'MV（QQ 音乐）' : 'MV（网易云）');
  // 进 MV 页先把播放条同步到 MV 应该起播的位置，拿到真实时长后再接管
  $('#seek').value = 0; $('#curTime').textContent = secStr(seekTo); $('#durTime').textContent = '00:00';
  setIco('#btnPlay', 'pause', 'fill');
  loadMv('');
}

async function loadMv(qKey) {
  const p = mvState;
  if (!p || !p.id) return;
  const my = ++mvReq;
  const q = '/api/mv?source=' + p.source + '&id=' + encodeURIComponent(p.id)
    + (p.song && p.song.cid ? '&cid=' + encodeURIComponent(p.song.cid) : '')
    + (qKey ? '&q=' + encodeURIComponent(qKey) : '');
  let r = null;
  try { r = await api(q); } catch (e) { r = null; }
  if (my !== mvReq) return;                       // 期间已经切歌/切页面
  if (!r || r.code !== 0) {
    $('#mvLoading').style.display = 'none';
    $('#mvEmpty').style.display = 'flex';
    $('#mvEmptyText').textContent = (r && r.message) || 'MV 读取失败，稍后再试';
    p.opening = false; returnToAudioIfNeeded();
    return;
  }
  if (!r.available) {
    $('#mvLoading').style.display = 'none';
    $('#mvEmpty').style.display = 'flex';
    $('#mvEmptyText').textContent = r.message || '这首歌没有 MV';
    // B 站源本身就是视频，理论上总能播；兜底按钮只在「解析有问题」时给
    $('#mvFallback').style.display = (p.source === 'bili' && p.song && p.song.bvid) ? '' : 'none';
    p.opening = false; returnToAudioIfNeeded();
    return;
  }
  p.available = true;
  p.opening = false;
  p.qualities = r.qualities || [];
  p.activeKey = (p.qualities[0] || {}).key || '';
  // 切画质时：保持视频当前进度与播放状态；首次进入：接着音频听到的位置往下放
  const v = $('#mvVideo');
  const startAt = qKey ? (v.currentTime || 0) : (p.seekTo || 0);
  const wasPlaying = qKey ? !v.paused : true;
  if (r.cover) v.setAttribute('poster', pic(r.cover));
  $('#mvTitle').textContent = r.title || (p.song && p.song.title) || 'MV';
  $('#mvSub').textContent = [r.author || (p.song && p.song.author) || '', r.duration ? secStr(r.duration) : '']
    .filter(Boolean).join(' · ');
  p.src = r.url;
  v.src = r.url;
  renderMvQualities();
  $('#mvLoading').style.display = 'none';
  v.onloadedmetadata = () => {
    // 音画同步的关键：把视频定位到音频的当前时间。
    // B 站源 MV 与音频是同一个视频文件，时间轴完全一致，可以直接对齐；
    // QQ / 网易云的 MV 常带片头、与音频时长不同，按比例换算到 MV 的时间轴上。
    // ⚠️ 无论哪种情况都**绝不从头播**（用户明确要求：点 MV 永远接着当前位置）。
    if (startAt > 0 && isFinite(v.duration) && v.duration > 0) {
      const sameAxis = p.source === 'bili';
      const songDur = (p.song && p.song.durationSec) || 0;
      const near = songDur > 0 && Math.abs(v.duration - songDur) <= 5;
      let t;
      if (sameAxis) {
        t = startAt;                                   // 同一时间轴，直接用
      } else if (near) {
        t = startAt;                                   // 时长接近，也直接用
      } else if (songDur > 0) {
        // 时长差得多（MV 带片头/尾）：按播放比例映射，保证听感位置一致
        t = (startAt / songDur) * v.duration;
      } else {
        t = startAt;                                   // 没有歌曲时长信息，直接用
      }
      // 只夹到合法区间，绝不清零（除非本来就该在开头）
      t = Math.max(0, Math.min(t, v.duration - 1));
      try { v.currentTime = t; } catch (e) {}
    }
    syncTransport();          // 拿到真实时长后立刻让底部进度条显示 MV 的总时长
  };
  v.oncanplay = () => { $('#mvLoading').style.display = 'none'; syncTransport(); };
  v.onerror = () => {
    $('#mvLoading').style.display = 'none';
    $('#mvEmpty').style.display = 'flex';
    $('#mvEmptyText').textContent = '视频加载失败：地址可能已过期，返回重点一次 MV 按钮';
  };
  const play = () => v.play().catch(() => {
    // 自动播放被拦：显示一个可点的提示，不让用户以为卡住
    $('#mvLoading').style.display = 'flex';
    $('#mvLoadText').textContent = '点击画面开始播放';
  });
  if (wasPlaying) play();
}

/* ---------- 评论（二级页面）：B 站源看 B 站评论，网易云源看网易云评论 ---------- */
let cmState = { source: 'bili', rawId: '', title: '', sub: '', cover: '', list: [], page: 0, total: 0, more: false, loading: false };
let cmReq = 0;

/* 播放条评论图标的右上角数字（模仿 QQ 音乐）：按歌曲缓存，切歌时异步补一次 */
const cmCountCache = new Map();
function cmFmt(n) {
  n = Number(n) || 0;
  if (n >= 100000) return Math.round(n / 10000) + '万';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return String(n);
}
async function refreshCommentCount(song) {
  const badge = $('#cmCount');
  if (!badge) return;
  badge.textContent = '';
  badge.title = '';
  if (!song || !song.id) return;
  const hit = cmCountCache.get(song.id);
  if (hit) { badge.textContent = cmFmt(hit); badge.title = hit + ' 条评论'; return; }
  // 三个音源都走统一入口：QQ 之前在这里被硬编码 return 掉，所以永远没有角标
  const source = isQQSong(song) ? 'qq' : (isNCsong(song) ? 'nc' : 'bili');
  const raw = isQQSong(song) ? String(song.mid || song.id).replace(/^qq-/, '')
    : (isNCsong(song) ? String(song.id).replace(/^nc-/, '') : (song.bvid || song.id));
  const r = await api('/api/comments?source=' + source + '&id=' + encodeURIComponent(raw) + '&page=1');
  if (current && current.id !== song.id) return;      // 期间已经切歌，别把数字安到新歌上
  if (r && r.code === 0 && r.total != null && r.total > 0) {
    cmCountCache.set(song.id, r.total);
    badge.textContent = cmFmt(r.total);
    badge.title = r.total + ' 条评论';
  }
}

function openComments(song) {
  const s = song || current;
  if (!s || !s.id) { toast('先播放一首歌，再看它下面的评论'); return; }
  const nc = isNCsong(s);
  const qqm = isQQSong(s);
  cmState = {
    source: qqm ? 'qq' : (nc ? 'nc' : 'bili'),
    rawId: qqm ? String(s.mid || s.id).replace(/^qq-/, '')
      : (nc ? String(s.id).replace(/^nc-/, '') : (s.bvid || s.id)),
    title: s.title || '评论', sub: s.author || '', cover: s.pic || '',
    list: [], page: 0, total: 0, more: false, loading: false, cursor: ''
  };
  toggleLyric(false);
  go('comments');
  $('#cmList').innerHTML = '<div class="cm-loading">正在读取评论…</div>';
  $('#cmMoreWrap').style.display = 'none';
  renderComments();
  loadComments(1);
}

async function loadComments(page) {
  const st = cmState;
  if (st.loading) return;
  st.loading = true;
  const my = ++cmReq;
  const q = '/api/comments?source=' + st.source + '&id=' + encodeURIComponent(st.rawId) + '&page=' + page
    + (st.cursor && page > 1 ? '&cursor=' + encodeURIComponent(st.cursor) : '');
  const r = await api(q);
  if (my !== cmReq) return;
  st.loading = false;
  if (!r || r.code !== 0) {
    if (page === 1) $('#cmList').innerHTML = '<div class="empty">' + esc((r && r.message) || '评论读取失败') + '</div>';
    else toast((r && r.message) || '评论读取失败');
    return;
  }
  st.page = page;
  st.total = r.total || 0;
  st.more = !!r.more;
  st.cursor = r.cursor || '';
  st.list = page === 1 ? (r.list || []) : st.list.concat(r.list || []);
  renderComments();
}

function renderComments() {
  const st = cmState;
  $('#cmKind').textContent = st.source === 'nc' ? '网易云评论'
    : (st.source === 'qq' ? 'QQ 音乐评论' : 'B 站评论');
  $('#cmTitle').textContent = st.title || '评论';
  const cnt = st.total ? fmtNum(st.total) + ' 条评论' : (st.list.length ? '' : '还没有评论');
  $('#cmSub').textContent = [cnt, st.sub].filter(Boolean).join(' · ');
  $('#cmCover').style.backgroundImage = st.cover ? 'url("' + pic(st.cover) + '")' : '';
  const box = $('#cmList');
  if (!st.list.length) {
    $('#cmMoreWrap').style.display = 'none';
    if (!st.loading) box.innerHTML = '<div class="empty">这首歌还没有评论，去原平台抢个沙发</div>';
    return;
  }
  box.innerHTML = st.list.map(c => {
    const av = c.avatar
      ? '<img class="cm-av" src="' + esc(pic(c.avatar)) + '" onerror="this.style.visibility=hidden">'
      : '<div class="cm-av-txt">' + esc((c.user || '?').slice(0, 1)) + '</div>';
    const replies = (c.replies || []).length
      ? '<div class="cm-replies">' + c.replies.map(x =>
        '<div class="cm-reply"><b>' + esc(x.user) + '</b>' + esc(x.text) + '</div>').join('') + '</div>'
      : '';
    return '<div class="cm-item">' + av +
      '<div class="cm-body">' +
      '<div class="cm-top"><span class="cm-user">' + esc(c.user) + '</span>' +
      (c.hot ? '<span class="cm-hot">热门</span>' : '') +
      '<span class="cm-time">' + esc(c.time || '') + '</span></div>' +
      '<div class="cm-text">' + esc(c.text) + '</div>' + replies +
      '</div>' +
      '<div class="cm-like">' + ico('thumbup') + '<span>' + (c.like ? fmtNum(c.like) : '') + '</span></div>' +
      '</div>';
  }).join('');
  $('#cmMoreWrap').style.display = st.more ? '' : 'none';
}

/* ---------- 歌词页：歌词 / 歌曲信息 切换 ---------- */
let lyTab = 'lyric';
function switchLyTab(t) {
  lyTab = t;
  $$('.ly-tabs button').forEach(b => b.classList.toggle('on', b.dataset.ly === t));
  $('#lyricLines').style.display = t === 'lyric' ? '' : 'none';
  $('#lyricNote').style.display = t === 'lyric' ? '' : 'none';
  $('#lyInfo').style.display = t === 'info' ? '' : 'none';
  if (t === 'info') renderLyInfo();
}
function renderLyInfo() {
  const s = current, box = $('#lyInfo');
  if (!s) { box.innerHTML = '<div class="ly-row"><i>提示</i><span>还没有播放的歌曲</span></div>'; return; }
  const row = (k, v) => '<div class="ly-row"><i>' + esc(k) + '</i><span>' + esc(v || '—') + '</span></div>';
  box.innerHTML =
    row('歌曲', s.title) +
    row('歌手', s.author) +
    row('专辑', s.album || (isQQSong(s) ? '单曲' : (isNCsong(s) ? '单曲' : 'B 站视频'))) +
    row('音源', isQQSong(s) ? 'QQ 音乐' : (isNCsong(s) ? '网易云音乐' : '哔哩哔哩')) +
    row('时长', s.duration || '—') +
    row('热度', s.play ? fmtNum(s.play) + ' 次播放' : '—') +
    '<div class="ly-info-acts"><button class="btn" id="lyInfoComment">查看评论</button><button class="btn" id="lyInfoDl">下载这首</button></div>';
  $('#lyInfoComment').onclick = () => openComments(current);
  $('#lyInfoDl').onclick = startCurrentDownload;
}

/* ---------- 抽屉 / 歌单 ---------- */
function renderDrawer() {
  $('#drawerCount').textContent = queue.length + ' 首';
  $('#drawerList').innerHTML = queue.length ? queue.map((s, i) =>
    '<div class="drawer-row' + (i === qIndex ? ' active' : '') + '" data-i="' + i + '">' +
    '<img src="' + esc(pic(s.pic)) + '" onerror="this.style.opacity=0"><div class="dr-name">' + esc(s.title) + '</div>' +
    '<div class="dr-artist">' + esc(s.author) + '</div><span class="dr-del" data-del="' + i + '">×</span></div>').join('') : '<div class="empty">队列是空的</div>';
}
/* ---------- 我的歌单：管理 / 批量管理 / 右键删除 ---------- */
let plManage = false;
const plSel = new Set();
function plById(id) { return (library.playlists || []).find(p => p.id === id); }
function syncPlSelUI() {
  const total = (library.playlists || []).length;
  const c = $('#plSelCount'), all = $('#plSelAll');
  if (c) c.textContent = '已选 ' + plSel.size + ' 个';
  if (all) { all.checked = total > 0 && plSel.size === total; all.indeterminate = plSel.size > 0 && plSel.size < total; }
}
function setPlManage(on) {
  plManage = !!on;
  if (!plManage) plSel.clear();
  renderPlaylists();
}
function togglePlSel(id) {
  if (plSel.has(id)) plSel.delete(id); else plSel.add(id);
  renderPlaylists();
}
/* ---------- 从网易云 / QQ 音乐一键导入歌单 ---------- *
 * 数据都在自己的账号里，登录后就能读到。
 * 导入时保留歌曲原始来源（id 带 nc-/qq- 前缀），这样播放时如果原平台放不了，
 * playViaBiliFallback 会自动用歌名去 B 站找替代音源 —— 也就是"能听所有歌"的关键。
 */
let importSource = '';      // 'nc' | 'qq'
let importPicked = new Set();

async function openImport(src) {
  importSource = src;
  importPicked = new Set();
  const isNc = src === 'nc';
  $('#importTitle').textContent = isNc ? '选择要导入的网易云歌单' : '选择要导入的 QQ 音乐歌单';
  $('#importTip').textContent = isNc
    ? '导入后可批量勾选；放不了的歌会自动去 B 站找替代音源'
    : '导入后可批量勾选；放不了的歌会自动去 B 站找替代音源';
  $('#importList').innerHTML = '<div class="loading">正在读取歌单…</div>';
  const allBox = $('#importAll');
  if (allBox) { allBox.checked = false; allBox.indeterminate = false; allBox.disabled = true; }
  $('#importSel').textContent = '已选 0 个';
  $('#importModal').classList.add('show');

  try {
    const url = isNc ? '/api/nc/user-playlists' : '/api/qq/playlists';
    const r = await api(url);
    if (!r || r.code !== 0) {
      $('#importList').innerHTML = '<div class="import-empty">'
        + esc((r && r.message) || '读取失败')
        + '<br><br>请先到「偏好设置」里登录' + (isNc ? '网易云' : ' QQ 音乐') + '</div>';
      return;
    }
    const list = (r.list || []).filter(p => p && p.id);
    if (!list.length) {
      $('#importList').innerHTML = '<div class="import-empty">这个账号下还没有歌单</div>';
      return;
    }
    $('#importList').innerHTML = list.map(p =>
      '<div class="import-row" data-id="' + esc(String(p.id)) + '" data-name="' + esc(p.name || '')
      + '" data-cover="' + esc(p.cover || '') + '">'
      + '<img src="' + pic(p.cover) + '" alt="" onload="this.style.opacity=1" style="opacity:0">'
      + '<div class="im-info"><div class="im-name">' + esc(p.name || '未命名') + '</div>'
      + '<div class="im-count">' + (p.count || 0) + ' 首</div></div>'
      + '<div class="im-check"></div></div>'
    ).join('');

    $$('#importList .import-row').forEach(row => {
      row.onclick = () => {
        const id = row.dataset.id;
        if (importPicked.has(id)) { importPicked.delete(id); row.classList.remove('on'); }
        else { importPicked.add(id); row.classList.add('on'); }
        syncImportSel();
      };
    });
    syncImportSel();
  } catch (e) {
    $('#importList').innerHTML = '<div class="import-empty">读取失败：' + esc(e.message) + '</div>';
  }
}

/* 全选栏与「已选 N 个」同步。全选框状态随行勾选情况三态变化 */
function syncImportSel() {
  const rows = $$('#importList .import-row');
  const total = rows.length;
  const picked = importPicked.size;
  const all = $('#importAll');
  if (all) {
    all.checked = total > 0 && picked === total;
    all.indeterminate = picked > 0 && picked < total;   // 部分选中显示横杠
    all.disabled = total === 0;
  }
  const hint = $('#importAllHint');
  if (hint) hint.textContent = total ? ('共 ' + total + ' 个歌单') : '';
  $('#importSel').textContent = '已选 ' + picked + ' 个';
}

async function doImport() {
  if (!importPicked.size) { toast('先勾选要导入的歌单'); return; }
  const btn = $('#importDo');
  const ids = Array.from(importPicked);
  const isNc = importSource === 'nc';
  btn.disabled = true;
  btn.textContent = '导入中…';
  let okCount = 0, songCount = 0;
  try {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const row = $('#importList .import-row[data-id="' + id + '"]');
      const name = (row && row.dataset.name) || ('导入歌单 ' + (i + 1));
      btn.textContent = '导入 ' + (i + 1) + '/' + ids.length + '…';
      try {
        const url = isNc
          ? '/api/nc/playlist?id=' + encodeURIComponent(id)
          : '/api/qq/playlist?id=' + encodeURIComponent(id);
        const r = await api(url);
        const raw = ((r && r.list) || []).filter(s => s && s.id);
        if (!raw.length) continue;
        // 给每首歌显式打上「原始来源」，播放时永远优先用它解析。
        // 这样即使以后 source 字段丢了、或同名校验出错，也不会误用别的平台。
        const songs = raw.map(s => Object.assign({}, s, {
          originSource: isNc ? 'netease' : 'qq',
          originId: s.id,
          originTitle: s.title,
          originArtist: s.author
        }));
        library.playlists.unshift({
          id: 'pl-' + Date.now() + '-' + i,
          name: name,
          songs: songs,
          at: Date.now(),
          importedFrom: isNc ? 'netease' : 'qq',
          // 存歌单封面：网格里直接显示原图，比占位音符好看得多
          cover: (r && r.cover) || (row && row.dataset.cover) || '',
          creator: (r && r.creator) || '',
          desc: (r && r.description) || ''
        });
        okCount++;
        songCount += songs.length;
      } catch (e) { /* 跳过失败的单张 */ }
    }
    saveLibrary();
    renderPlaylists();
    $('#importModal').classList.remove('show');
    toast('已导入 ' + okCount + ' 个歌单，共 ' + songCount + ' 首'
      + (okCount ? '（放不了的会自动找 B 站源）' : ''));
  } finally {
    btn.disabled = false;
    btn.textContent = '导入选中';
  }
}

function renderPlaylists() {
  const grid = $('#playlistGrid');
  const wrap = $('#view-playlists');
  if (!grid) return;
  const list = library.playlists || [];
  Array.from(plSel).forEach(id => { if (!plById(id)) plSel.delete(id); });
  if (wrap) wrap.classList.toggle('pl-manage', plManage);
  const btn = $('#btnPlManage');
  if (btn) { btn.classList.toggle('on', plManage); btn.innerHTML = ico('sliders') + (plManage ? '完成' : '管理'); }
  const bulk = $('#plBulk');
  if (bulk) bulk.style.display = plManage ? 'flex' : 'none';
  syncPlSelUI();
  if (!list.length) { grid.innerHTML = '<div class="empty">还没有歌单，保存当前队列即可创建</div>'; return; }

  // 按来源分组收纳：我的歌单 / 网易云歌单 / QQ 音乐歌单，避免几百个歌单糊成一片
  const GROUPS = [
    { key: 'local', name: '我的歌单', icon: 'music' },
    { key: 'netease', name: '网易云歌单', icon: 'download' },
    { key: 'qq', name: 'QQ 音乐歌单', icon: 'download' }
  ];
  const buckets = { local: [], netease: [], qq: [] };
  for (const p of list) {
    const g = (p.importedFrom === 'netease' || p.importedFrom === 'qq') ? p.importedFrom : 'local';
    buckets[g].push(p);
  }

  // 折叠状态存在 settings 里，记住用户上次收起了哪组
  const collapsed = library.settings.plCollapsed || {};
  const html = GROUPS.map(g => {
    const items = buckets[g.key];
    if (!items.length) return '';
    const isCol = !!collapsed[g.key];
    const total = items.reduce((n, p) => n + (p.songs || []).length, 0);
    const head = '<div class="pl-group-head" data-grp="' + g.key + '">'
      + '<span class="pg-arrow' + (isCol ? ' col' : '') + '"></span>'
      + '<span class="pg-name">' + g.name + '</span>'
      + '<span class="pg-meta">' + items.length + ' 个歌单 · ' + total + ' 首</span>'
      + '</div>';
    if (isCol) return '<div class="pl-group">' + head + '</div>';
    const cards = items.map(p => plCard(p)).join('');
    return '<div class="pl-group">' + head + '<div class="pl-group-body">' + cards + '</div></div>';
  }).join('');

  grid.innerHTML = html;
  bindPlGroupToggles();
}

/* 单个歌单卡片：优先用歌单自己的封面；老数据没存封面就退回第一首歌的图；都没有则音符占位 */
function plCoverOf(p) {
  if (p.cover) return p.cover;
  const first = (p.songs || []).find(s => s && s.pic);
  return first ? first.pic : '';
}
function plCard(p) {
  const n = (p.songs || []).length;
  const raw = plCoverOf(p);
  const cover = raw ? pic(raw) : '';
  const badge = p.importedFrom === 'netease' ? '<span class="pl-src nc">网易云</span>'
    : (p.importedFrom === 'qq' ? '<span class="pl-src qq">QQ</span>' : '');
  return '<div class="pl-card' + (plSel.has(p.id) ? ' sel' : '') + '" data-id="' + esc(p.id) + '">'
    + '<div class="pl-check"></div>'
    + '<button class="pl-more" data-plmore="' + esc(p.id) + '" title="更多操作">' + ico('queue') + '</button>'
    + '<div class="pl-cover">'
    + (cover ? '<img src="' + esc(cover) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' : '')
    + '<div class="pl-cover-ph">' + ico('music') + '</div>'
    + badge
    + '<span class="pl-num">' + n + ' 首</span>'
    + '</div>'
    + '<div class="pl-name">' + esc(p.name) + '</div>'
    + '<div class="pl-count">' + (plManage ? '点击选择' : '点击播放') + '</div>'
    + '</div>';
}

/* 分组标题点击收起/展开 */
function bindPlGroupToggles() {
  $$('#playlistGrid .pl-group-head').forEach(h => {
    h.onclick = () => {
      const k = h.dataset.grp;
      library.settings.plCollapsed = library.settings.plCollapsed || {};
      library.settings.plCollapsed[k] = !library.settings.plCollapsed[k];
      saveLibrary();
      renderPlaylists();
    };
  });
}

/* 通用确认 / 输入弹窗（Promise 化，避免用系统 confirm 打断输入法） */
function askConfirm(opts) {
  return new Promise(resolve => {
    const mask = $('#confirmModal');
    $('#confirmTitle').textContent = opts.title || '确认操作';
    $('#confirmMsg').innerHTML = opts.html || '';
    const yes = $('#confirmYes');
    yes.textContent = opts.ok || '确定';
    yes.classList.toggle('danger', opts.danger !== false);
    mask.classList.add('show');
    const finish = v => {
      mask.classList.remove('show');
      yes.onclick = null; $('#confirmNo').onclick = null; mask.onclick = null;
      resolve(v);
    };
    yes.onclick = () => finish(true);
    $('#confirmNo').onclick = () => finish(false);
    mask.onclick = e => { if (e.target === mask) finish(false); };
  });
}
function askText(opts) {
  return new Promise(resolve => {
    const mask = $('#promptModal');
    const input = $('#promptInput');
    $('#promptTitle').textContent = opts.title || '输入名称';
    $('#promptYes').textContent = opts.ok || '保存';
    if (opts.placeholder) input.placeholder = opts.placeholder;
    input.value = opts.value || '';
    mask.classList.add('show');
    setTimeout(() => { try { input.focus(); input.select(); } catch (e) {} }, 30);
    const finish = v => {
      mask.classList.remove('show');
      $('#promptYes').onclick = null; $('#promptNo').onclick = null;
      input.onkeydown = null; mask.onclick = null;
      resolve(v);
    };
    const commit = () => {
      const v = String(input.value || '').trim();
      if (!v) { input.focus(); return; }
      finish(v);
    };
    $('#promptYes').onclick = commit;
    $('#promptNo').onclick = () => finish(null);
    input.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(null); }
    };
    mask.onclick = e => { if (e.target === mask) finish(null); };
  });
}

function ctxPlHtml(p) {
  return '<div class="ctx-head">' + esc(p.name) + '</div>' +
    '<div class="ctx-item" data-plctx="play"><span class="ci">▶</span>播放全部</div>' +
    '<div class="ctx-item" data-plctx="queue"><span class="ci">≡</span>加入播放队列</div>' +
    '<div class="ctx-sep"></div>' +
    '<div class="ctx-item" data-plctx="rename"><span class="ci">✎</span>重命名歌单</div>' +
    '<div class="ctx-item" data-plctx="del"><span class="ci">×</span>删除歌单</div>';
}
function openPlCtx(ev, id) {
  const p = plById(id);
  if (!p) return;
  const menu = $('#ctxMenu');
  plCtxId = id;
  menu.innerHTML = ctxPlHtml(p);
  menu.style.left = '-9999px'; menu.style.top = '-9999px';
  placeCtx(ev.clientX, ev.clientY);
}
let plCtxId = '';
async function plCtxAction(act) {
  const p = plById(plCtxId);
  closeCtx();
  if (!p) return;
  if (act === 'play') { if (!(p.songs || []).length) { toast('这个歌单还是空的'); return; } playSong(p.songs[0], p.songs, 0); return; }
  if (act === 'queue') {
    if (!(p.songs || []).length) { toast('这个歌单还是空的'); return; }
    const have = new Set(queue.map(s => s && s.id));
    const add = (p.songs || []).filter(s => !have.has(s.id)).map(s => Object.assign({}, s));
    if (!add.length) { toast('这些歌已经都在队列里了'); return; }
    if (!queue.length) { playSong(add[0], add, 0); return; }
    queue = queue.concat(add);
    renderDrawer(); toast('已加入 ' + add.length + ' 首到播放队列');
    return;
  }
  if (act === 'rename') {
    const name = await askText({ title: '重命名歌单', value: p.name, ok: '保存' });
    if (!name || name === p.name) return;
    p.name = name; saveLibrary(); renderPlaylists(); toast('已重命名为「' + name + '」');
    return;
  }
  if (act === 'del') { await deletePlaylists([p.id]); return; }
}
async function deletePlaylists(ids) {
  const list = ids.map(plById).filter(Boolean);
  if (!list.length) return;
  const ok = await askConfirm({
    title: '删除歌单',
    html: (list.length > 1 ? '确定删除选中的 <b>' + list.length + ' 个歌单</b>？' : '确定删除歌单 <b>' + esc(list[0].name) + '</b>？') +
      '<br>删除的是歌单本身，歌曲、我喜欢的、播放记录都不受影响。',
    ok: '删除'
  });
  if (!ok) return;
  const set = new Set(ids);
  library.playlists = (library.playlists || []).filter(p => !set.has(p.id));
  ids.forEach(i => plSel.delete(i));
  if (pdState && pdState.kind === 'local' && set.has(pdState.id)) { pdState = null; go('playlists'); }
  saveLibrary(); renderPlaylists(); toast('已删除 ' + list.length + ' 个歌单');
}
async function mergeSelectedPlaylists() {
  const ids = Array.from(plSel);
  if (ids.length < 2) { toast('至少选 2 个歌单才能合并'); return; }
  const name = await askText({ title: '合并为一个新歌单', value: '合并歌单 ' + (ids.length) + ' 个', ok: '合并' });
  if (!name) return;
  const seen = new Set(), songs = [];
  ids.map(plById).filter(Boolean).forEach(p => (p.songs || []).forEach(s => {
    if (s && s.id && !seen.has(s.id)) { seen.add(s.id); songs.push(Object.assign({}, s)); }
  }));
  library.playlists.unshift({ id: 'pl-' + Date.now(), name, songs, at: Date.now() });
  plSel.clear();
  saveLibrary(); renderPlaylists();
  toast('已合并为「' + name + '」，共 ' + songs.length + ' 首（原歌单保留）');
}

/* ---------- 下载管理 ---------- */
let dlTasks = [], dlTimer = null;
async function renderDownloads() {
  const r = await api('/api/dl/list');
  dlTasks = (r && r.list) || [];
  drawDownloads();
  if (!dlTimer) dlTimer = setInterval(async () => {
    if (view !== 'downloads') { clearInterval(dlTimer); dlTimer = null; return; }
    const rr = await api('/api/dl/list');
    dlTasks = (rr && rr.list) || []; drawDownloads();
  }, 1200);
}
function drawDownloads() {
  const el = $('#dlList');
  if (!dlTasks.length) { el.innerHTML = '<div class="empty">还没有下载任务<br>在播放条点 ⇩ 下载当前歌曲</div>'; return; }
  const label = { preparing: '准备中', downloading: '下载中', done: '已完成', error: '失败', cancelled: '已取消' };
  el.innerHTML = dlTasks.map(t => {
    const mb = t.total ? (t.bytes / 1048576).toFixed(1) + ' / ' + (t.total / 1048576).toFixed(1) + ' MB' : '';
    return '<div class="dl-row">' +
      '<img src="' + esc(pic(t.pic)) + '" onerror="this.style.opacity=0">' +
      '<div class="dl-info"><div class="dl-name">' + esc(t.title) + '</div><div class="dl-sub">' + esc(t.author || '') + ' · ' + (t.quality || t.source || '') + ' · ' + mb + (t.error ? ' · ' + esc(t.error) : '') + '</div></div>' +
      '<div class="dl-bar"><i style="width:' + (t.progress || 0) + '%"></i></div>' +
      '<div class="dl-status ' + t.status + '">' + (label[t.status] || t.status) + ' ' + (t.progress || 0) + '%</div>' +
      '<div class="dl-actions">' +
      (t.status === 'done' ? '<button class="btn tiny" data-dlplay="' + t.id + '">播放</button>' : '') +
      (t.status === 'downloading' ? '<button class="btn tiny" data-dlcancel="' + t.id + '">取消</button>' : '') +
      '<button class="btn tiny" data-dlremove="' + t.id + '">删除</button></div></div>';
  }).join('');
}
async function startCurrentDownload() {
  if (!current) { toast('先选一首歌再下载'); return; }
  const r = await api('/api/dl/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(current) });
  toast(r.code === 0 ? '已加入下载队列' : (r.message || '下载启动失败'));
  if (view === 'downloads') renderDownloads();
}

/* ---------- 音效均衡器 ---------- */
let audioCtx = null, eqNodes = [], eqEnabled = false;
const EQ_FREQ = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const EQ_PRESETS = {
  '原声': [0,0,0,0,0,0,0,0,0,0],
  '流行': [2,3,2,0,-1,1,2,3,2,1],
  '摇滚': [5,4,2,-1,-2,1,3,4,4,3],
  '古典': [3,2,1,1,-1,-1,1,2,3,2],
  '爵士': [2,1,1,2,1,-1,-1,1,2,3],
  '人声': [-2,-1,0,2,4,4,2,0,-1,-2],
  '低音增强': [7,6,4,2,0,0,0,0,0,0],
  '电子': [4,3,1,-1,2,1,-1,3,4,4]
};
/* ==================== 响度归一化 ====================
 * 三家的母带响度不同（B 站视频音轨常常偏小、网易云偏大），
 * 切歌时音量突变很难受。这里按歌曲测一次 RMS，算一个固定增益补回去。
 *
 * 目标：把每首歌拉向同一个目标响度（-18 dBFS 左右，接近流媒体通行的 ReplayGain 目标）。
 * 增益限制在 0.55~1.75 倍：太小会听不清，太大会削波失真。
 */
const LOUD_TARGET_RMS = 0.125;   // 目标 RMS（约 -18 dBFS）
const LOUD_MIN_GAIN = 0.55;
const LOUD_MAX_GAIN = 1.75;
const LOUD_SAMPLE_SEC = 6;       // 分析前 6 秒，够拿到主歌/副歌响度

let loudGainNode = null;
let loudAnalyser = null;         // 串在音频图里的增益节点
let _loudAnalyzing = false;

function loudGainOf(id) {
  const m = library.settings.loudness || {};
  const g = m[id];
  return typeof g === 'number' && g > 0 ? g : 1;
}
function setLoudGain(id, g) {
  if (!library.settings.loudness) library.settings.loudness = {};
  library.settings.loudness[id] = Math.max(LOUD_MIN_GAIN, Math.min(LOUD_MAX_GAIN, g));
  saveLibrary();
}
function applyLoudGain(song) {
  if (!loudGainNode || !song) return;
  const g = loudGainOf(song.id);
  try { loudGainNode.gain.value = g; } catch (e) {}
}

/* 分析当前这首歌的响度并写入增益。只用一次，结果持久化。
 * 用 OfflineAudioContext 思路太重，这里直接拿 MediaElementSource 的分支做实时采样：
 * 更简单的做法是——用 audio 元素自身的 WebAudio 图上挂 AnalyserNode 取样。 */
async function analyzeLoudness(song) {
  if (!song || !song.id) return;
  if (loudGainOf(song.id) !== 1) return;      // 已经测过
  if (_loudAnalyzing) return;
  if (!audioCtx) initAudioEq();               // 需要音频图才能取样
  if (!audioCtx || !loudAnalyser) return;

  _loudAnalyzing = true;
  try {
    const buf = new Uint8Array(loudAnalyser.fftSize);
    let sumSq = 0, n = 0;
    const t0 = Date.now();
    // 采样 6 秒内的时间窗，避开开头的静音/淡入
    while (Date.now() - t0 < LOUD_SAMPLE_SEC * 1000) {
      await new Promise(r => setTimeout(r, 200));
      if (audio.paused || !current || current.id !== song.id) break;
      loudAnalyser.getByteTimeDomainData(buf);
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;       // 归一化到 -1~1
        sumSq += v * v; n++;
      }
    }
    if (n < 1000) return;
    const rms = Math.sqrt(sumSq / n);
    if (rms < 0.005) return;                  // 几乎无声，别做归一化
    const gain = LOUD_TARGET_RMS / rms;
    setLoudGain(song.id, gain);
    applyLoudGain(song);
  } catch (e) {
    console.warn('响度分析失败', e);
  } finally {
    _loudAnalyzing = false;
  }
}

function initAudioEq() {
  if (audioCtx) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
    const src = audioCtx.createMediaElementSource(audio);
    let last = src;
    EQ_FREQ.forEach(f => {
      const fNode = audioCtx.createBiquadFilter();
      fNode.type = 'peaking'; fNode.frequency.value = f; fNode.Q.value = 1; fNode.gain.value = 0;
      last.connect(fNode); last = fNode; eqNodes.push(fNode);
    });

    // 响度归一化：EQ 之后再串一级增益，把不同音源的母带响度拉到同一水平
    loudGainNode = audioCtx.createGain();
    loudGainNode.gain.value = 1;
    last.connect(loudGainNode);
    last = loudGainNode;

    // 取样分析用（不接到 destination，纯粹旁路观察）
    loudAnalyser = audioCtx.createAnalyser();
    loudAnalyser.fftSize = 2048;
    last.connect(loudAnalyser);

    last.connect(audioCtx.destination);
  } catch (e) { console.warn('音频上下文初始化失败', e); }
}
function renderEq() {
  const bans = $('#eqBands');
  const gains = library.settings.eqGains || EQ_PRESETS['原声'];
  bans.innerHTML = EQ_FREQ.map((f, i) =>
    '<div class="eq-band"><label>' + (f >= 1000 ? (f / 1000) + 'k' : f) + 'Hz</label>' +
    '<input type="range" min="-12" max="12" step="1" value="' + (gains[i] || 0) + '" data-eq="' + i + '">' +
    '<span class="val">' + ((gains[i] || 0) > 0 ? '+' : '') + (gains[i] || 0) + 'dB</span></div>').join('');
  const presets = $('#eqPresets');
  presets.innerHTML = Object.keys(EQ_PRESETS).map(k =>
    '<button data-preset="' + k + '" class="' + (library.settings.eqPreset === k ? 'active' : '') + '">' + k + '</button>').join('');
  eqEnabled = !!library.settings.eqEnabled;
  $('#eqEnable').checked = eqEnabled;
  applyEq();
}
function applyEq() {
  const gains = library.settings.eqGains || EQ_PRESETS['原声'];
  if (audioCtx) {
    eqNodes.forEach((n, i) => { n.gain.value = eqEnabled ? (gains[i] || 0) : 0; });
    if (audioCtx.state === 'suspended' && eqEnabled) audioCtx.resume().catch(() => {});
  }
}

/* ---------- 三平台扫码登录 ---------- */
let loginPlatform = 'bili';
const LOGIN_APP = { bili: 'B站', netease: '网易云', qq: 'QQ 音乐' };
async function openLogin(platform) {
  loginPlatform = platform || source;
  const isNC = loginPlatform === 'netease';
  const isQQ = loginPlatform === 'qq';
  $('#loginTitle').textContent = '扫码登录' + (LOGIN_APP[loginPlatform] || 'B站');
  $('#loginModal').classList.add('show');
  // 先拉一次真实登录态：已登录就不再给二维码，避免“明明登录了还在扫码”的困惑
  await syncLoginUI();
  const cur = isNC ? (ncLogged ? ncProfile : null) : (isQQ ? (qqLogged ? qqProfile : null) : biliProfile);
  if (cur && cur.name) {
    clearInterval(loginTimer); loginTimer = null;
    $('#qrBox').innerHTML = '<div class="qr-loading">当前账号已登录<br><b>' + esc(cur.name) + '</b></div>';
    $('#qrStatus').textContent = '如需切换账号，请先在设置里退出登录';
    if ($('#qrAlt')) $('#qrAlt').style.display = 'none';
    return;
  }
  await refreshQR();
}
async function refreshQR() {
  clearInterval(loginTimer); loginTimer = null;
  altBusy = false;
  const isNC = loginPlatform === 'netease';
  const isQQ = loginPlatform === 'qq';
  const alt = $('#qrAlt');
  if (alt) alt.style.display = (isNC || isQQ) ? 'block' : 'none';
  if ($('#altTip')) {
    $('#altTip').textContent = isQQ
      ? '扫码走的是 QQ 网页登录，若提示换成音乐凭证失败，可直接粘贴浏览器里的 QQ 音乐 Cookie'
      : '扫码由本机浏览器内核完成（带真实指纹），凭证只存本机；若仍提示 8821 再用浏览器登录';
  }
  if ($('#btnBrowserLogin')) $('#btnBrowserLogin').style.display = isQQ ? 'none' : '';
  if ($('#pasteCookie')) {
    $('#pasteCookie').placeholder = isQQ
      ? '浏览器打开 y.qq.com 并登录 → F12 → Network → 点任一请求 → 复制整段 Cookie（必须含 qm_keyst= 或 qqmusic_key=）'
      : '在浏览器登录 music.163.com → 按 F12 → Network → 点任一请求 → 复制 Request Headers 里整段 Cookie（必须含 MUSIC_U=）';
  }
  if ($('#pasteBox')) $('#pasteBox').style.display = 'none';
  $('#qrBox').innerHTML = '<div class="qr-loading">正在获取二维码…</div>';
  $('#qrStatus').textContent = isQQ ? '用手机 QQ 扫码，扫完在手机上点「确认登录」' : '请使用对应 App 扫描二维码';
  const base = isNC ? '/api/nc' : (isQQ ? '/api/qq' : '/api');
  const r = await api(base + '/qr/generate');
  if (!r.png) { $('#qrStatus').textContent = r.message || '二维码获取失败，请检查网络'; return; }
  qrKey = r.key;
  $('#qrBox').innerHTML = '<img src="' + r.png + '" alt="登录二维码">';
  loginTimer = setInterval(async () => {
    if (altBusy) return;
    const p = await api(base + '/qr/poll?key=' + encodeURIComponent(qrKey));
    if (altBusy) return;
    $('#qrStatus').textContent = p.message || '';
    if (p.status === 'ok') {
      clearInterval(loginTimer); loginTimer = null;
      if (isNC) { await afterNcLogin(p.profile && p.profile.name); return; }
      await syncLoginUI();
      toast('登录成功：' + ((p.profile && p.profile.name) || '用户'));
      setTimeout(() => $('#loginModal').classList.remove('show'), 900);
      if (isQQ && view === 'qq-fav') loadQqFolders();
    } else if (p.status === 'expired') {
      clearInterval(loginTimer); loginTimer = null;
      $('#qrStatus').textContent = '二维码已过期，点击刷新';
    } else if (p.status === 'risk') {
      // 8821：扫码被账号级风控拦截，继续轮询没有意义，直接引导到浏览器登录
      clearInterval(loginTimer); loginTimer = null;
      $('#qrStatus').textContent = '网易云风控拦截了扫码登录（8821），请改用下方「浏览器登录」';
      if (alt) alt.style.display = 'block';
    } else if (p.status === 'error') {
      // 扫码已确认但换凭证失败：停下轮询，直接把「粘贴 Cookie」摊开给用户，别让他卡在二维码上
      clearInterval(loginTimer); loginTimer = null;
      if (alt) alt.style.display = 'block';
      if ($('#pasteBox')) $('#pasteBox').style.display = 'block';
    }
  }, 1400);
}
/* 网易云登录兜底：真实浏览器登录 / 粘贴 Cookie */
let altBusy = false;

/* QQ 音乐兜底：直接粘贴浏览器 Cookie（扫码被风控或换凭证失败时用） */
async function qqPasteCookie() {
  const raw = ($('#pasteCookie').value || '').trim();
  if (!raw) { $('#qrStatus').textContent = '请先粘贴 Cookie'; return; }
  altBusy = true;
  clearInterval(loginTimer); loginTimer = null;
  $('#qrStatus').textContent = '正在校验 Cookie…';
  let r = null;
  try { r = await api('/api/qq/import-cookie?cookie=' + encodeURIComponent(raw)); } catch (e) { r = null; }
  altBusy = false;
  if (r && r.ok) {
    await syncLoginUI();
    toast('登录成功：' + ((r.profile && r.profile.name) || 'QQ 音乐用户'));
    $('#qrStatus').textContent = '登录成功，可读 ' + (r.playlists || 0) + ' 个歌单';
    setTimeout(() => $('#loginModal').classList.remove('show'), 700);
    if (view === 'qq-fav') loadQqFolders();
    return;
  }
  $('#qrStatus').textContent = (r && r.message) || 'Cookie 无效';
}
// 登录成功后的统一收尾：刷账号信息 → 提示 → 关弹窗 → 刷新页面数据
async function afterNcLogin(name) {
  altBusy = false;
  try { await syncLoginUI(); } catch (e) {}
  try { toast('登录成功：' + (name || '网易云用户')); } catch (e) {}
  $('#qrStatus').textContent = '登录成功';
  try { if (view === 'nc-fav') await loadNcFolders(); } catch (e) {}
  try { if (view === 'discover') await loadDiscover(); } catch (e) {}
  setTimeout(() => $('#loginModal').classList.remove('show'), 700);
}
async function neteaseBrowserLogin() {
  altBusy = true;
  clearInterval(loginTimer); loginTimer = null;
  $('#qrStatus').textContent = '已打开登录窗口，请在其中完成登录（登录成功后窗口会自动关闭）…';
  let r = null;
  try { r = await api('/api/nc/browser-login'); } catch (e) { r = { ok: false, message: '请求失败：' + e.message }; }
  if (r && (r.ok || r.logged)) { await afterNcLogin(r.profile && r.profile.name); return; }
  altBusy = false;
  $('#qrStatus').textContent = (r && r.message) || '未获取到登录凭证';
  // 即使返回失败，也核对一次真实状态（可能凭证已落地但响应丢了）
  try {
    const s = await api('/api/nc/status');
    if (s && s.logged) await afterNcLogin(s.profile && s.profile.name);
  } catch (e) {}
}
async function neteasePasteCookie() {
  const raw = ($('#pasteCookie').value || '').trim();
  if (!raw) { $('#qrStatus').textContent = '请先粘贴 Cookie'; return; }
  altBusy = true;
  clearInterval(loginTimer); loginTimer = null;
  $('#qrStatus').textContent = '正在校验 Cookie…';
  let r = null;
  try { r = await api('/api/nc/import-cookie?cookie=' + encodeURIComponent(raw)); } catch (e) { r = null; }
  if (r && r.ok) { await afterNcLogin(r.profile && r.profile.name); return; }
  altBusy = false;
  $('#qrStatus').textContent = (r && r.message) || 'Cookie 无效';
}
function closeLogin() {
  $('#loginModal').classList.remove('show');
  clearInterval(loginTimer); loginTimer = null;
  altBusy = false;
  // 关掉弹窗后立刻回读登录态，避免“已经登录但界面还显示未登录”
  syncLoginUI().then(() => {
    if (view === 'nc-fav' && ncLogged) loadNcFolders().catch(() => {});
    if (view === 'bili-fav' && biliProfile) loadFolders().catch(() => {});
    renderCurrentViews();
  }).catch(() => {});
}
let ncLogged = false, ncProfile = null, biliProfile = null;
let qqLogged = false, qqProfile = null;
async function syncLoginUI() {
  const [b, n, q] = await Promise.all([api('/api/status'), api('/api/nc/status'), api('/api/qq/status')]);
  biliProfile = b && b.profile; ncLogged = !!(n && n.logged); ncProfile = n && n.profile;
  qqLogged = !!(q && q.logged); qqProfile = q && q.profile;
  const active = source === 'netease' ? ncProfile : (source === 'qq' ? qqProfile : biliProfile);
  $('#loginText').textContent = active && active.name ? String(active.name).slice(0, 10) : '登录';
  $('#settingLogin').textContent = biliProfile ? ('已登录：' + biliProfile.name + (biliProfile.vip ? '（大会员）' : '')) : '未登录，登录后可使用更高音质';
  $('#settingLoginBtn').textContent = biliProfile ? '退出登录' : '扫码登录';
  $('#ncSettingLogin').textContent = ncLogged ? ('已登录：' + (ncProfile && ncProfile.name) + (ncProfile && ncProfile.vip ? '（会员）' : '')) : '未登录，登录后可读歌单与无损音质';
  $('#ncSettingLoginBtn').textContent = ncLogged ? '退出登录' : '扫码登录';
  const qqSet = $('#qqSettingLogin');
  if (qqSet) qqSet.textContent = qqLogged ? ('已登录：' + ((qqProfile && qqProfile.name) || 'QQ 音乐')) : '未登录 · 登录后可读取你的 QQ 音乐歌单并播放';
  const qqBtn = $('#qqSettingLoginBtn');
  if (qqBtn) qqBtn.textContent = qqLogged ? '退出登录' : '扫码登录';
}

/* ---------- QQ 音乐歌单 ---------- */
async function loadQqFolders() {
  const grid = $('#qqFolderGrid');
  if (!grid) return;
  grid.innerHTML = '<div class="loading">正在读取 QQ 音乐歌单…</div>';
  const r = await api('/api/qq/playlists');
  if (r.code !== 0) {
    grid.innerHTML = '<div class="empty">' + esc(r.message || '请先扫码登录 QQ 音乐') +
      '<br><button class="btn" id="qqFavLogin">扫码登录 QQ 音乐</button></div>';
    const b = $('#qqFavLogin');
    if (b) b.onclick = () => openLogin('qq');
    $('#qqFavSub').textContent = '登录后读取你账号下的歌单';
    return;
  }
  window._qqFolders = r.list || [];
  const favN = window._qqFolders.filter(x => x.kind === 'fav').length;
  const ownN = window._qqFolders.length - favN;
  /* 「收藏 0 个」要把话说全：用户会以为程序漏了他的收藏，
   * 实际多是这个 QQ 号在网页端确实没有收藏的歌单（账号里只有自建清单一类）。
   * 所以这里把两个来源的数字都报出来，让用户能自己判断是"真没有"还是"读失败"。 */
  $('#qqFavSub').textContent = r.list.length
    ? ('共 ' + r.list.length + ' 个歌单（自建 ' + ownN + ' / 收藏 ' + favN + '）'
      + ' · 点开查看全部歌曲（会员/付费曲目可能无法播放）')
    : '账号下没有歌单';
  if (!r.list.length) { grid.innerHTML = '<div class="empty">这个 QQ 账号下还没有歌单</div>'; return; }
  const order = { default: 0, own: 1, fav: 2 };
  const sorted = window._qqFolders.slice().sort((a, b) =>
    (order[a.kind] == null ? 1 : order[a.kind]) - (order[b.kind] == null ? 1 : order[b.kind]));
  // 没有封面的歌单（收藏的歌单常见）：用内联 SVG 占位，避免 img 高度塌陷把文字顶上去
  const PH = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
    "<svg xmlns='http://www.w3.org/2000/svg' width='240' height='240'>" +
    "<rect width='240' height='240' fill='#241c17'/>" +
    "<circle cx='120' cy='120' r='46' fill='none' stroke='#5b4a3f' stroke-width='9'/>" +
    "<circle cx='120' cy='120' r='10' fill='#5b4a3f'/></svg>");
  const card = f =>
    '<div class="folder-card" data-qqid="' + esc(f.id) + '">' +
    '<img src="' + (f.cover ? esc(pic(f.cover)) : PH) + '" onerror="this.src=\'' + PH + '\'">' +
    '<div class="fc-body"><b>' + esc(f.name) + '</b><div class="sub">' + (f.count || 0) + ' 首' +
    (f.creator ? ' · ' + esc(f.creator) : '') + '</div></div></div>';
  const ownList = sorted.filter(f => f.kind !== 'fav');
  const favList = sorted.filter(f => f.kind === 'fav');
  let html = '';
  if (ownList.length) html += '<div class="folder-group">我创建的歌单</div>' + ownList.map(card).join('');
  if (favList.length) html += '<div class="folder-group">我收藏的歌单</div>' + favList.map(card).join('');
  grid.innerHTML = html;
}
async function openQqPlaylist(id, fallback) {
  const f = (window._qqFolders || []).find(x => String(x.id) === String(id)) || fallback || { id, name: 'QQ 音乐歌单', cover: '', count: 0 };
  pdState = { kind: 'qq', id: String(id), name: f.name, cover: f.cover, count: f.count || 0, creator: 'QQ 音乐', desc: '', play: null, list: [] };
  go('pl-detail');
  renderPdHead();
  $('#pdList').innerHTML = '<div class="loading">正在加载歌曲…</div>';
  const r = await api('/api/qq/playlist?id=' + encodeURIComponent(id));
  if (pdState.id !== String(id)) return;
  pdState.list = r.list || [];
  if (r.name) pdState.name = r.name;
  if (!pdState.cover && r.cover) pdState.cover = r.cover;
  if (r.desc) pdState.desc = r.desc;
  if (r.total) pdState.count = r.total;
  renderPdHead();
  renderSimple($('#pdList'), pdState.list, r.message || '这个歌单还没有歌曲');
}

async function loadNcFolders() {
  const grid = $('#ncFolderGrid');
  const r = await api('/api/nc/user-playlists');
  if (r.code !== 0) { grid.innerHTML = '<div class="empty">' + esc(r.message || '请先登录网易云') + '</div>'; return; }
  window._ncFolders = r.list || [];
  $('#ncFavSub').textContent = r.list.length ? '点开歌单查看详情与全部歌曲' : '账号下没有歌单';
  grid.innerHTML = r.list.map(f =>
    '<div class="folder-card" data-ncid="' + esc(f.id) + '"><img src="' + esc(pic(f.cover)) + '" onerror="this.style.opacity=0"><div class="fc-body"><b>' + esc(f.name) + '</b><div class="sub">' + f.count + ' 首</div></div></div>').join('');
}
async function loadFolders() {
  const grid = $('#folderGrid');
  const r = await api('/api/fav/folders');
  if (r.code !== 0) { grid.innerHTML = '<div class="empty">' + esc(r.message || '请先扫码登录 B 站') + '</div>'; return; }
  window._biliFolders = r.list || [];
  $('#favSub').textContent = r.list.length ? '点开收藏夹查看详情与全部视频' : '账号下没有自建收藏夹';
  grid.innerHTML = r.list.map(f =>
    '<div class="folder-card" data-id="' + esc(f.id) + '"><img src="' + esc(pic(f.cover)) + '" onerror="this.style.opacity=0"><div class="fc-body"><b>' + esc(f.name) + '</b><div class="sub">' + f.count + ' 个视频</div></div></div>').join('');
}

/* ---------- 歌单详情（二级页面） ---------- */
const PD_KIND = { nc: '网易云歌单', bili: 'B 站收藏夹', local: '本机歌单', artist: '歌手' };
function renderPdHead() {
  const s = pdState;
  const img = $('#pdCover');
  if (s.cover) { img.style.opacity = '1'; img.src = pic(s.cover); } else { img.removeAttribute('src'); img.style.opacity = '0'; }
  $('#pdKind').textContent = PD_KIND[s.kind] || '歌单';
  $('#pdName').textContent = s.name || '未命名歌单';
  const bits = [];
  // 显示实际已加载的歌曲数；还没加载完时才退回歌单标称总数，
  // 避免出现"标称 90 首、实际只显示 20 首"这种对不上的情况（用户反馈过）。
  const loaded = (s.list && s.list.length) || 0;
  const n = loaded || s.count || 0;
  bits.push(n + ' 首');
  if (loaded && s.count && loaded < s.count) bits.push('（歌单标称 ' + s.count + ' 首）');
  if (s.creator) bits.push(s.creator);
  if (s.play != null && s.play > 0) bits.push(fmtNum(s.play) + ' 次播放');
  $('#pdSub').textContent = bits.join(' · ');
  const d = String(s.desc || '').replace(/\s*\n+\s*/g, ' ').trim();
  const desc = $('#pdDesc');
  desc.textContent = d.length > 140 ? d.slice(0, 140) + '…' : d;
  desc.style.display = d ? '' : 'none';
  $('#pdPlayAll').disabled = !(s.list && s.list.length);
  $('#pdShuffle').disabled = !(s.list && s.list.length);
}
async function openNcPlaylist(id, fallback) {
  const f = (window._ncFolders || []).find(x => String(x.id) === String(id)) || fallback || { id, name: '歌单', cover: '', count: 0 };
  pdState = { kind: 'nc', id: String(id), name: f.name, cover: f.cover, count: f.count || 0, creator: '', desc: '', play: null, list: [] };
  go('pl-detail');
  renderPdHead();
  $('#pdList').innerHTML = '<div class="loading">正在加载歌曲…</div>';
  const r = await api('/api/nc/playlist?id=' + encodeURIComponent(id));
  if (pdState.id !== String(id)) return;   // 期间已切到别的歌单
  pdState.list = r.list || [];
  if (r.name) pdState.name = r.name;
  if (!pdState.cover && r.cover) pdState.cover = r.cover;
  if (r.creator) pdState.creator = r.creator;
  if (r.description) pdState.desc = r.description;
  if (r.playCount) pdState.play = r.playCount;
  if (r.trackCount) pdState.count = r.trackCount;
  renderPdHead();
  renderSimple($('#pdList'), pdState.list, r.message || '这个歌单还没有歌曲');
}
async function openBiliFav(id, fallback) {
  const f = (window._biliFolders || []).find(x => String(x.id) === String(id)) || fallback || { id, name: '收藏夹', cover: '', count: 0 };
  pdState = { kind: 'bili', id: String(id), name: f.name, cover: f.cover, count: f.count || 0, creator: 'B 站收藏夹', desc: '', play: null, list: [] };
  go('pl-detail');
  renderPdHead();
  $('#pdList').innerHTML = '<div class="loading">正在加载歌曲…</div>';
  const r = await api('/api/fav/songs?media_id=' + encodeURIComponent(id));
  if (pdState.id !== String(id)) return;
  pdState.list = r.list || [];
  if (r.title && !f.name) pdState.name = r.title;
  renderPdHead();
  renderSimple($('#pdList'), pdState.list, r.message || '收藏夹为空');
}
function openLocalPlaylist(p) {
  if (!p) return;
  const songs = (p.songs || []).slice();
  pdState = {
    kind: 'local', id: p.id, name: p.name,
    cover: (songs[0] && songs[0].pic) || '', count: songs.length,
    creator: '本机歌单', desc: '', play: null, list: songs
  };
  go('pl-detail');
  renderPdHead();
  renderSimple($('#pdList'), pdState.list, '这个歌单还没有歌曲');
}
/* ---------- 版本显示与更新检查（GitHub Releases）---------- */
let _appVersion = '';
// 默认更新源：打包时写死，用户可在设置页覆盖为自己的仓库
const DEFAULT_UPDATE_REPO = 'huazhuangwuhui/orange-music';
function verCompare(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 4; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y ? 1 : -1; }
  return 0;
}
let _updatePollTimer = null;
let _newTag = '';          // 检查到的新版本号
let _autoInstallPending = false;
let _updateFlowActive = false;   // 只有用户点了「更新」才为 true
function currentRepo() { return (library.settings.updateRepo || DEFAULT_UPDATE_REPO || '').trim(); }
function currentRepoValid() { return /^[\w.-]+\/[\w.-]+$/.test(currentRepo()); }
function setVersionLine(text) { const vi = $('#versionInfo'); if (vi) vi.textContent = text; }
function baseVersionLine() { return '当前版本 ' + (_appVersion || '未知'); }

/* 界面状态机：
 *   idle        → 只显示「检查更新」
 *   has-update  → 显示「更新」（点了才开始下载并自动安装）
 *   downloading → 「更新」置为"更新中…"且禁用
 *   error       → 「更新」变成"重试"
 */
function setUpdatingUI(stage) {
  const chk = $('#checkUpdateBtn'), now = $('#updateNowBtn');
  if (!chk || !now) return;
  if (stage === 'idle') {
    chk.style.display = ''; chk.disabled = false;
    now.style.display = 'none'; now.disabled = false;
    _newTag = '';
  } else if (stage === 'has-update') {
    chk.style.display = ''; chk.disabled = false;
    now.style.display = ''; now.disabled = false; now.textContent = '更新';
  } else if (stage === 'downloading') {
    chk.disabled = true;
    now.style.display = ''; now.disabled = true; now.textContent = '更新中…';
  } else if (stage === 'error') {
    chk.disabled = false;
    now.style.display = ''; now.disabled = false; now.textContent = '重试';
  }
}
function renderUpdateState(s) {
  const prog = $('#updateProgress');
  if (!s || s.status === 'idle') { if (prog) prog.style.display = 'none'; return; }
  if (prog) {
    prog.style.display = '';
    if (s.status === 'downloading') {
      const mb = s.total ? (s.received / 1048576).toFixed(1) + ' / ' + (s.total / 1048576).toFixed(1) + ' MB' : '';
      prog.textContent = (s.message || '下载中') + ' ' + (s.progress || 0) + '%' + (mb ? ' · ' + mb : '');
    } else if (s.status === 'ready') {
      // 只有"用户主动点了更新"这一轮才自动安装；
      // 启动时读到的历史 ready 状态一律不触发，否则每次开应用都会弹出安装窗口
      if (_updateFlowActive) {
        prog.textContent = '下载完成，2 秒后自动安装并重启…';
        if (!_autoInstallPending) { _autoInstallPending = true; setTimeout(autoInstall, 2000); }
      } else {
        prog.style.display = 'none';
      }
    } else if (s.status === 'error') {
      prog.textContent = '下载失败：' + (s.message || '未知错误');
      setUpdatingUI('error');
      _autoInstallPending = false;
    }
  }
}
async function pollUpdateProgress() {
  const r = await api('/api/update/progress');
  if (!r || !r.state) return;
  const s = r.state;
  // 守卫：状态残留（上次下载被中断）+ 已经是最新版本 = 不要再显示下载进度
  if (s.status === 'downloading' && !_newTag) {
    const vi = $('#versionInfo');
    const settled = vi && /已是最新版本/.test(vi.textContent || '');
    if (settled) {
      if (_updatePollTimer) { clearTimeout(_updatePollTimer); _updatePollTimer = null; }
      const prog = $('#updateProgress');
      if (prog) { prog.style.display = 'none'; prog.textContent = ''; }
      return;
    }
  }
  renderUpdateState(s);
  if (s.status === 'downloading') {
    if (_updatePollTimer) clearTimeout(_updatePollTimer);
    _updatePollTimer = setTimeout(pollUpdateProgress, 600);
  } else if (_updatePollTimer) { clearTimeout(_updatePollTimer); _updatePollTimer = null; }
}
/* 自动安装：把路径交给宿主打开（会弹 Windows UAC 确认，无法跳过），随后退出自身让安装包接管 */
async function autoInstall() {
  const r = await api('/api/update/install');
  const prog = $('#updateProgress');
  if (!r || !r.ok) {
    if (prog) prog.textContent = '安装失败：' + ((r && r.message) || '找不到已下载的安装包');
    _autoInstallPending = false; setUpdatingUI('error');
    return;
  }
  if (prog) prog.textContent = '正在安装，请在 Windows 弹窗中点击「是」…';
  // 安装包已交给系统，清掉下载状态：否则重启后又会读到 ready 并再弹一次安装窗口
  try { await api('/api/update/reset'); } catch (e) {}
  _updateFlowActive = false;
  if (window.chrome && window.chrome.webview) window.chrome.webview.postMessage({ type: 'openLocal', path: r.file });
  else window.open('file:///' + r.file.replace(/\\/g, '/'));
  // 安装包弹出后本进程继续跑会锁文件，延迟关闭自己
  setTimeout(() => {
    if (window.chrome && window.chrome.webview) window.chrome.webview.postMessage({ type: 'quitApp' });
  }, 1200);
}
async function doUpdate() {
  const repo = currentRepo();
  if (!currentRepoValid()) return;
  _updateFlowActive = true;          // 标记"这是用户主动更新"，允许下载完成后续自动安装
  setUpdatingUI('downloading');
  _autoInstallPending = false;
  const prog = $('#updateProgress');
  if (prog) { prog.style.display = ''; prog.textContent = '准备下载…'; }
  await api('/api/update/download?repo=' + encodeURIComponent(repo));
  pollUpdateProgress();
}
async function initUpdateUI() {
  const btn = $('#checkUpdateBtn');
  if (btn) btn.onclick = checkForUpdate;
  const now = $('#updateNowBtn');
  if (now) now.onclick = doUpdate;
  setUpdatingUI('idle');
  try {
    const v = await api('/api/version');
    _appVersion = v.version || '';
    setVersionLine(baseVersionLine());
    const sv = $('#sideVersion');
    if (sv) sv.textContent = 'v' + (_appVersion || '未知');
  } catch (e) {}
  // 上次下载已就绪（用户可能中途关掉了客户端）→ 直接续上自动安装
  pollUpdateProgress();
  // 启动静默检查：发现新版就把按钮换成「更新」，不自动下载；
  // 已是最新就明确写出「已是最新版本」，避免挂着一个残留的下载进度让人误解
  if (currentRepoValid()) {
    api('/api/update/check?repo=' + encodeURIComponent(currentRepo())).then(r => {
      if (r && r.ok && r.tag && verCompare(r.tag, _appVersion) > 0) {
        _newTag = String(r.tag).replace(/^v/i, '');
        setVersionLine(baseVersionLine() + ' · 发现新版本 ' + _newTag);
        setUpdatingUI('has-update');
      } else if (r && r.ok) {
        setVersionLine(baseVersionLine() + ' · 已是最新版本');
        const prog = $('#updateProgress');
        if (prog) { prog.style.display = 'none'; prog.textContent = ''; }
        if (_updatePollTimer) { clearTimeout(_updatePollTimer); _updatePollTimer = null; }
      }
    }).catch(() => {});
  }
}
async function checkForUpdate() {
  if (!currentRepoValid()) return;
  const chk = $('#checkUpdateBtn');
  if (chk) { chk.disabled = true; chk.textContent = '检查中…'; }
  setVersionLine(baseVersionLine() + ' · 正在检查更新…');
  const r = await api('/api/update/check?repo=' + encodeURIComponent(currentRepo()));
  if (chk) { chk.disabled = false; chk.textContent = '检查更新'; }
  if (!r || !r.ok) {
    setVersionLine(baseVersionLine() + ' · 检查失败：' + ((r && r.message) || '网络异常'));
    setUpdatingUI('idle');
    return;
  }
  if (verCompare(r.tag, _appVersion) > 0) {
    _newTag = String(r.tag).replace(/^v/i, '');
    setVersionLine(baseVersionLine() + ' · 发现新版本 ' + _newTag);
    setUpdatingUI('has-update');
  } else {
    setVersionLine(baseVersionLine() + ' · 已是最新版本');
    setUpdatingUI('idle');
  }
}

function syncSettings() {
  $('#settingQuality').value = String(library.settings.quality || 80);
  const picked = radioSourceKeys();
  $$('#radioSourceGroup input[type=checkbox]').forEach(cb => { cb.checked = picked.indexOf(cb.value) >= 0; });
  const dl = $('#settingDesktopLyric');
  if (dl) dl.textContent = desktopLyricOn ? '关闭' : '开启';
  // 桌面歌词的样式控件
  const s = dlStyle();
  const fs = $('#dlFontSize'), op = $('#dlOpacity'), ln = $('#dlLines'), lk = $('#dlLock');
  if (fs) { fs.value = String(s.fontSize); const v = $('#dlFontSizeVal'); if (v) v.textContent = String(s.fontSize); }
  if (op) { op.value = String(Math.round(s.opacity * 100)); const v = $('#dlOpacityVal'); if (v) v.textContent = op.value + '%'; }
  const tcEl = $('#dlTextColor'), tcV = $('#dlTextColorVal');
  if (tcEl) { tcEl.value = s.textColor; if (tcV) tcV.textContent = s.textColor.toUpperCase(); }
  const lcEl = $('#dlLitColor'), lcV = $('#dlLitColorVal');
  if (lcEl) { lcEl.value = s.litColor; if (lcV) lcV.textContent = s.litColor.toUpperCase(); }
  if (ln) ln.value = s.twoLines ? '2' : '1';
  if (lk) lk.checked = s.locked;
  syncLoginUI();
}
function applyTheme() {
  const th = library.settings.theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = th;
  setIco('#btnTheme', th === 'light' ? 'sun' : 'moon');
  $('#btnTheme').title = th === 'light' ? '切换到深色' : '切换到浅色';
  /* 通知 WinUI 外壳：窗口底色与系统按钮跟着皮肤走 */
  try {
    if (window.chrome && window.chrome.webview && window.chrome.webview.postMessage) {
      window.chrome.webview.postMessage({ type: 'theme', theme: th });
    }
  } catch (e) {}
}

/* ---------- 数据加载（双音源） ---------- */
/* 发现页分区：每个音源用自己真正有内容的分区，而不是硬凑成同一套三栏 */
const DISC_HEAD = {
  // 聚合模式：QQ 为主，网易云/B站补充
  mix: { titles: ['QQ 音乐排行榜', '最新音乐', '热门推荐'], note: '来自网易云与 B站，按可用性自动挑选', more: false },
  bili: { titles: ['音乐排行榜', '最新音乐', '热门音乐'], note: '已过滤直播/解说等非音乐内容', more: true },
  netease: { titles: ['网易云热歌', '网易云新歌榜', '网易云飙升榜'], note: '', more: false },
  qq: { titles: ['QQ 音乐热歌榜', 'QQ 音乐新歌榜', 'QQ 音乐飙升榜'], note: '', more: false }
};
function applyDiscHead(src) {
  const cfg = DISC_HEAD[src] || DISC_HEAD.bili;
  // ⚠️ 这里原本是 heads.forEach((h, i) => ...) 按下标改名，
  // 新增「今日推荐」后下标整体错位，会把今日推荐的标题覆盖成"QQ 音乐排行榜"，
  // 而且 textContent= 会连 <span id="dailyRecDate"> 一起清掉（日期变成 undefined 的原因）。
  // 现在只处理「属于榜单/最新/热门」的那几栏，靠 .dr-actions 把自己排除掉。
  const heads = $$('#view-discover .section-head').filter(h => !h.querySelector('.dr-actions'));
  heads.forEach((h, i) => {
    const t = h.querySelector('h2');
    if (t && cfg.titles[i]) t.textContent = cfg.titles[i];
  });
  const note = heads[2] && heads[2].querySelector('.sub');
  if (note) note.style.display = cfg.note ? '' : 'none';
  const rm = $('#rankMore');
  if (rm) rm.style.display = cfg.more ? '' : 'none';
}
/* ══════════════════════════════════════════════════════════
 * 发现音乐（三源聚合）
 *
 * 设计取舍：
 *   · 以 QQ 音乐为主 —— 排行榜、最新音乐都用 QQ 的数据，占主要版面；
 *   · 网易云 / B站 为辅 —— 各出一个"推荐区块"，补足曲库差异；
 *   · 自动剔除：某个源没登录 / 接口异常，就不渲染它的区块，不留空壳。
 *     判定：QQ 与网易云的热榜其实不需要登录，但未登录时曲目会大量"无版权"，
 *     所以这里按"能取到数据才展示"来剔除，比硬看登录态更准。
 *   · 原来的单源模式仍然保留：侧栏切到某个源时，就只看那个源（老用户习惯不变）。
 * ══════════════════════════════════════════════════════════ */

/* 聚合模式：'mix' 三源聚合（默认）；'bili'/'netease'/'qq' 单源 */
function discoverMode() {
  return library.settings.discoverMode || 'mix';
}

/* 并发拉一个源的数据，失败/空就返回 null（用来剔除该源区块） */
async function fetchSafe(fn) {
  try { const r = await fn(); return r || null; } catch (e) { return null; }
}

/* ============ 每日推荐：渲染与交互 ============ */
let _dailyRecList = [];   // 当前渲染在页面上的推荐列表（供点击播放取列表）

/* 每日推荐：渲染成 QQ 音乐那种横向卡片。
 * 结构：第 1 张是「今日 30 首」大卡（左文右图 + 播放键），
 *       后面跟若干单曲卡（方形封面 + 歌名 + 歌手 + 推荐理由）。
 * 完整 30 首列表放在「查看全部」里，默认折叠 —— 首屏只给卡片，不铺一屏歌单。 */
const DR_CARD_COUNT = 8;    // 首屏显示几张单曲卡（含第 1 张大卡共 9 个位）

function drCover(song) {
  return song && song.pic ? esc(pic(song.pic)) : '';
}

function renderDailyRec(rec, loadingText) {
  const cards = $('#dailyRecCards');
  const box = $('#dailyRecList');
  if (!cards) return;

  const dateEl = $('#dailyRecDate');
  if (dateEl) {
    const d = new Date();
    dateEl.textContent = (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
  }

  if (loadingText) {
    cards.innerHTML = '<div class="dr-card dr-card-main dr-skeleton">'
      + '<div class="dr-card-maintext"><div class="dr-card-big">今日推荐</div>'
      + '<div class="dr-card-desc">' + esc(loadingText) + '</div></div>'
      + '<div class="dr-card-cover"></div></div>';
    if (box) box.innerHTML = '<div class="loading">' + esc(loadingText) + '</div>';
    return;
  }

  const list = (rec && rec.list) || [];
  _dailyRecList = list;
  window._dailyRecList = list;

  const hint = $('#dailyRecHint');
  if (hint) {
    if (rec && rec.cold) hint.textContent = '多听几首会越来越准';
    else {
      const arts = (rec && rec.artists) || [];
      hint.textContent = arts.length ? '口味：' + arts.slice(0, 3).join(' / ') : '';
    }
  }

  if (!list.length) {
    cards.innerHTML = '<div class="dr-empty">暂时生成不出推荐，先去听几首歌吧</div>';
    if (box) box.innerHTML = '<div class="empty">暂时生成不出推荐</div>';
    if (window.__drNavSync) window.__drNavSync();
    return;
  }

  const first = list[0];
  const rest = list.slice(1, DR_CARD_COUNT);

  // 大卡：左文字（标题/说明/播放键）+ 右封面，整卡可点播放全部
  // 封面缺失时整卡不加右侧封面区：否则右半边会留一块空底色，看着像图裂了
  const mainCover = first ? drCover(first) : '';
  let html = '<div class="dr-card dr-card-main' + (mainCover ? '' : ' no-cover') + '" data-drplay="all" title="播放今日推荐">'
    + '<div class="dr-card-maintext">'
    + '<div class="dr-card-big">今日推荐</div>'
    + '<div class="dr-card-desc">' + list.length + ' 首 · ' + esc((rec && rec.artists || []).slice(0, 2).join('、') || '按你的口味') + '</div>'
    + '<button class="dr-playbtn" tabindex="-1"><span>▶</span></button>'
    + '</div>'
    + (mainCover ? '<div class="dr-card-cover" style="background-image:url(\'' + mainCover + '\')"></div>' : '')
    + '</div>';

  // 单曲小卡
  html += rest.map((s2, i) => {
    const idx = i + 1;
    // 没有封面就放音符占位，避免留一个空白方块
    const coverAttr = s2.pic ? ' style="background-image:url(\'' + drCover(s2) + '\')"' : '';
    return '<div class="dr-card dr-card-song" data-drsong="' + idx + '" title="' + esc(s2.title || '') + '">'
      + '<div class="dr-card-cover' + (s2.pic ? '' : ' dr-cover-ph') + '"' + coverAttr + '>'
      + (s2.pic ? '' : '<svg class="ico"><use href="#i-music"/></svg>')
      + '<span class="dr-card-play">▶</span></div>'
      + '<div class="dr-card-name">' + esc(s2.title || '') + '</div>'
      + '<div class="dr-card-artist">' + esc(s2.author || '') + '</div>'
      + '<div class="dr-card-reason">' + esc(s2._reason || '') + '</div>'
      + '</div>';
  }).join('');

  cards.innerHTML = html;
  if (window.__drNavSync) window.__drNavSync();   // 卡片数变了，重算翻页按钮的可用状态

  // 完整列表（折叠区内）
  if (box) {
    box.innerHTML = list.map((s2, i) => {
      const row = songRow(s2, i, 'dailyRecList');
      const reason = s2._reason || '';
      if (!reason) return row;
      /* 推荐理由不能作为网格的第 8 个子元素追加在行尾：.song-row 是 7 列网格，
       * 第 8 个元素会被挤到隐式第二行（只占第 1 列 42px 宽），每行凭空高出 35px，
       * 表现就是「行距太大」。改为塞进歌名格子做第二行，行高与普通列表一致。 */
      const a = row.indexOf('<div class="name">');
      const b = row.indexOf('</div><div class="artist">');
      if (a < 0 || b < a) return row;
      const inner = row.slice(a + '<div class="name">'.length, b);
      return row.slice(0, a)
        + '<div class="name two-line"><span class="nm-l1">' + inner + '</span>'
        + '<span class="name-reason">' + esc(reason) + '</span></div>'
        + row.slice(b + '</div>'.length);
    }).join('');
  }

  // 点击：大卡=播放全部；小卡=从这首开始播
  $$('#dailyRecCards [data-drplay]').forEach(el => {
    el.onclick = () => {
      if (!list.length) return;
      playSong(list[0], list, 0);
      toast('播放今日推荐 ' + list.length + ' 首');
    };
  });
  $$('#dailyRecCards [data-drsong]').forEach(el => {
    el.onclick = () => {
      const i = Number(el.dataset.drsong);
      const song = list[i];
      if (!song) return;
      playSong(song, list, i);
    };
  });
}

async function loadDailyRec(force) {
  const box = $('#dailyRecList');
  if (!box) return;
  const cached = library.dailyRec;
  const isToday = cached && cached.date === todayStr()
    && cached.v === REC_CACHE_V && (cached.list || []).length;

  if (isToday && !force) {
    renderDailyRec(cached);
    (cached.list || []).forEach(x => { if (x && x.id) recSeenIds.add(x.id); });
    prefetchRecBatches();          // 首屏渲染完就在后台先备好下一批
    return;
  }
  renderDailyRec(null, '正在按你的口味生成今日推荐…');
  try {
    const rec = await buildDailyRecommend(!!force);
    renderDailyRec(rec);
    prefetchRecBatches();          // 同上：先把下一批备好，换的时候就不用等
  } catch (e) {
    box.innerHTML = '<div class="empty">推荐生成失败：' + esc(e.message || '未知错误') + '</div>';
  }
}

/* ==================== 「换一批」预生成 ====================
 * 用户反馈：点「换一批」要现算，得干等几秒才出新歌。
 * 做法：渲染完当批之后，在后台排队把后面几批先算好（recBatches）。
 * 点换一批时直接从队列里取，取完再补一个，正常使用永远是秒切。
 * 预生成的批次用 recSeenIds 去重，保证批与批之间不重复推歌。 */
const REC_PREFETCH = 2;      // 常备几批
let recBatches = [];
let recPrefetching = false;

function prefetchRecBatches() {
  if (recPrefetching) return;
  recPrefetching = true;
  (async () => {
    try {
      while (recBatches.length < REC_PREFETCH) {
        const rec = await buildDailyRecommend(true, { keepCache: true });
        if (!rec || !(rec.list || []).length) break;
        recBatches.push(rec);
      }
    } catch (e) {
      /* 预生成失败无所谓，用户点「换一批」时会走同步生成 */
    } finally {
      recPrefetching = false;
    }
  })();
}

/* 取下一批：队列里有就秒切；没有就现算（并把它从队列里摘掉，避免重复出现） */
async function nextRecBatch() {
  if (recBatches.length) {
    const rec = recBatches.shift();
    prefetchRecBatches();          // 立刻补一个，保持常备
    return rec;
  }
  const rec = await buildDailyRecommend(true);
  recBatches = recBatches.filter(r => r !== rec);
  return rec;
}

async function loadDiscoverMix() {
  const rank = $('#rankGrid'), nw = $('#newList'), pop = $('#popularList');
  if (!rank || !nw || !pop) return;

  /* 先把三个区块的标题改成聚合语义。
   * ⚠️ 不能再用 heads[0/1/2] 按下标取：发现页最上面新增了「今日推荐」，
   * 下标整体后移了一位，按下标会把排行/最新/热门的标题写错到别的区块上。
   * 改成按区块特征查找，后续再加区块也不会错位。 */
  const heads = $$('#view-discover .section-head');
  const headOf = id => {
    const el = document.getElementById(id);
    if (!el) return null;
    const box = el.closest('.view');
    let n = el.parentElement;
    while (n && n !== box) {
      if (n.classList && n.classList.contains('section-head')) return n;
      n = n.parentElement;
    }
    return null;
  };
  const hRank = headOf('rankGrid'), hNew = headOf('newList'), hPop = headOf('popularList');
  if (hRank) hRank.querySelector('h2').textContent = 'QQ 音乐排行榜';
  if (hNew) hNew.querySelector('h2').textContent = '最新音乐';
  if (hPop) hPop.querySelector('h2').textContent = '热门推荐';
  const note = hPop && hPop.querySelector('.sub');
  if (note) { note.style.display = ''; note.textContent = '来自网易云与 B站，按可用性自动挑选'; }

  rank.innerHTML = '<div class="loading">正在读取 QQ 音乐榜单…</div>';
  nw.innerHTML = '<div class="loading">加载中…</div>';
  pop.innerHTML = '<div class="loading">加载中…</div>';

  /* ── 主区块：QQ 排行榜 + QQ 最新 ── */
  const [qqHot, qqNew] = await Promise.all([
    fetchSafe(() => api('/api/qq/toplist?id=26')),
    fetchSafe(() => api('/api/qq/toplist?id=27'))
  ]);
  const qqHotList = (qqHot && qqHot.list) || [];
  const qqNewList = (qqNew && qqNew.list) || [];

  if (qqHotList.length) {
    window._rank = qqHotList;
    renderSongCards(rank, qqHotList);
  } else {
    // QQ 榜单拿不到 → 退回网易云热歌，保证首屏不空
    const nc = await fetchSafe(() => api('/api/nc/recommend'));
    const ncList = (nc && nc.songs) || [];
    if (ncList.length) {
      if (heads[0]) heads[0].querySelector('h2').textContent = '网易云热歌榜';
      window._rank = ncList;
      renderSongCards(rank, ncList);
    } else {
      rank.innerHTML = '<div class="empty">排行榜暂时读取失败，稍后重试</div>';
      window._rank = [];
    }
  }

  if (qqNewList.length) {
    window._newlist = qqNewList;
    renderSimple(nw, qqNewList.slice(0, 20), '暂无新歌');
  } else {
    const bili = await fetchSafe(() => api('/api/recommend'));
    const bl = (bili && bili.newlist) || [];
    window._newlist = bl;
    renderSimple(nw, bl.slice(0, 20), (qqNew && qqNew.message) || '暂无新歌');
  }

  /* ── 辅助区块：网易云热歌 + B站热门 交替混排 ── */
  const [ncUp, biliRec] = await Promise.all([
    fetchSafe(() => api('/api/nc/playlist?id=19723756')),
    fetchSafe(() => api('/api/recommend'))
  ]);
  const ncUpList = (ncUp && ncUp.list) || [];
  const biliPop = (biliRec && biliRec.popular) || [];

  // 交替混排：网易云 2 首 → B站 1 首，让两个源都露脸又不至于杂乱
  const mixed = [];
  let i = 0, j = 0;
  while (i < ncUpList.length || j < biliPop.length) {
    for (let k = 0; k < 2 && i < ncUpList.length; k++) mixed.push(ncUpList[i++]);
    if (j < biliPop.length) mixed.push(biliPop[j++]);
  }
  window._popular = mixed;
  renderSimple(pop, mixed.slice(0, 20), '暂无热门推荐');
}

async function loadDiscover() {
  const src = source;
  // 今日推荐先起（它内部是异步的，不阻塞下面的榜单/最新/热门加载）
  loadDailyRec(false).catch(() => {});
  // 默认为聚合模式；侧栏手动切了音源就按单源展示（老习惯保留）
  if (discoverMode() === 'mix') { applyDiscHead('mix'); return loadDiscoverMix(); }
  applyDiscHead(src);
  const rank = $('#rankGrid'), nw = $('#newList'), pop = $('#popularList');
  if (src === 'qq') {
    rank.innerHTML = '<div class="loading">正在读取 QQ 音乐榜单…</div>';
    nw.innerHTML = '<div class="loading">加载中…</div>';
    pop.innerHTML = '<div class="loading">加载中…</div>';
    const [hot, nwR, upR] = await Promise.all([
      api('/api/qq/toplist?id=26'), api('/api/qq/toplist?id=27'), api('/api/qq/toplist?id=62')
    ]);
    if (source !== 'qq') return;
    window._rank = (hot && hot.list) || [];
    window._newlist = (nwR && nwR.list) || [];
    window._popular = (upR && upR.list) || [];
    if (!window._rank.length) rank.innerHTML = '<div class="empty">' + esc((hot && hot.message) || '榜单读取失败') + '</div>';
    else renderSongCards(rank, window._rank);
    renderSimple(nw, window._newlist.slice(0, 20), (nwR && nwR.message) || '暂无新歌');
    renderSimple(pop, window._popular.slice(0, 20), (upR && upR.message) || '暂无飙升歌曲');
    return;
  }
  if (src === 'netease') {
    rank.innerHTML = '<div class="loading">正在读取网易云榜单…</div>';
    nw.innerHTML = '<div class="loading">加载中…</div>';
    pop.innerHTML = '<div class="loading">加载中…</div>';
    // 网易云有榜单：新歌榜 3779629 / 飙升榜 19723756 / 热歌榜 3778678，都不需要登录
    const [hot, nwR, upR] = await Promise.all([
      api('/api/nc/recommend'), api('/api/nc/playlist?id=3779629'), api('/api/nc/playlist?id=19723756')
    ]);
    if (source !== 'netease') return;
    window._rank = (hot && hot.songs) || [];
    window._newlist = (nwR && nwR.list) || [];
    window._popular = (upR && upR.list) || [];
    if (!window._rank.length) rank.innerHTML = '<div class="empty">' + esc((hot && hot.message) || '热歌读取失败') + '</div>';
    else renderSongCards(rank, window._rank);
    renderSimple(nw, window._newlist.slice(0, 20), (nwR && nwR.message) || '暂无新歌');
    renderSimple(pop, window._popular.slice(0, 20), (upR && upR.message) || '暂无飙升歌曲');
    return;
  }
  rank.innerHTML = '<div class="loading">正在加载排行榜…</div>';
  nw.innerHTML = '<div class="loading">加载中…</div>';
  pop.innerHTML = '<div class="loading">加载中…</div>';
  const r = await api('/api/recommend');
  if (source !== 'bili') return;
  window._rank = r.rank || []; window._newlist = r.newlist || []; window._popular = r.popular || [];
  renderSongCards(rank, window._rank);
  renderSimple(nw, window._newlist, '暂无最新音乐');
  renderSimple(pop, window._popular, '暂无热门推荐');
}
/* 搜索结果类型：'song' 歌曲 / 'playlist' 歌单。
 * 歌单搜索只有网易云有公开接口（QQ 的公开搜索接口只返回歌曲，B站根本没有歌单），
 * 所以在 QQ/B站 音源下切到歌单会给出明确提示，而不是静默失败。 */
let searchType = 'song';
let searchPlResults = [];
/* 歌单双源累积状态：QQ / 网易云 各自一列，翻页往对应列追加 */
let plMix = { qq: [], nc: [], more: { qq: true, nc: true } };
/* 歌手双源累积状态：结构与歌单一致（B站没有歌手概念，只查 QQ / 网易云） */
let arMix = { qq: [], nc: [], more: { qq: true, nc: true }, err: { qq: '', nc: '' } };
let searchArResults = [];
/* 无限滚动状态：滑到底自动加载下一页，结果累加而不是替换 */
let srchMore = false;      // 还有没有更多
let srchBusy = false;      // 正在加载，防重复触发
let srchTotal = 0;         // 服务端给出的总数（QQ/网易云有）

/* 搜索是否走聚合：默认开启，设置里可关闭 */
function searchAggregate() {
  const v = library.settings.searchAggregate;
  return v === undefined ? true : !!v;
}

/* 三源聚合搜索：三列并排，支持"往下拉加载更多"（每列各自追加）。
 * 累积结构：mixState.cols 里按源保存已加载的条目，翻页时往对应列追加，
 * 这样滚动加载不会把已经看到的结果冲掉。 */
let mixState = { qq: [], nc: [], bili: [], more: { qq: true, nc: true, bili: true } };

function renderMixColumns() {
  const listEl = $('#searchList');
  const defs = [
    { key: 'qq', name: 'QQ 音乐' },
    { key: 'nc', name: '网易云' },
    { key: 'bili', name: 'B站' }
  ].filter(d => mixState[d.key].length);

  if (!defs.length) return false;

  const merged = [];
  const cols = defs.map(d => {
    const arr = mixState[d.key];
    const start = merged.length;
    arr.forEach(x => merged.push(x));
    const rows = merged.slice(start).map((x, i) => songRow(x, start + i, 'searchList')).join('');
    return '<div class="sr-col">'
      + '<div class="sr-col-head"><span class="sr-col-name">' + d.name + '</span>'
      + '<span class="sr-col-n">' + arr.length + ' 首</span></div>'
      + '<div class="sr-col-body" data-col="' + d.key + '">' + rows + '</div>'
      + '</div>';
  });

  window._searchResults = merged;
  const wrap = listEl.querySelector('.sr-grid');
  const scrollTops = {};
  listEl.querySelectorAll('.sr-col-body').forEach(b => { scrollTops[b.dataset.col] = b.scrollTop; });

  listEl.innerHTML = '<div class="sr-grid sr-grid-' + defs.length + '">' + cols.join('') + '</div>';

  // 重绘后恢复各列滚动位置，并绑列内触底加载
  listEl.querySelectorAll('.sr-col-body').forEach(b => {
    const key = b.dataset.col;
    if (scrollTops[key]) b.scrollTop = scrollTops[key];
    b.addEventListener('scroll', () => {
      if (b.scrollTop + b.clientHeight < b.scrollHeight - 80) return;
      tryLoadMoreSearch();
    }, { passive: true });
  });
  return true;
}

async function doSearchMix(kw, isFirst, page) {
  const listEl = $('#searchList');
  const plGrid = $('#searchPlGrid');
  if (plGrid) plGrid.style.display = 'none';
  if (listEl) listEl.style.display = '';
  const pg = page || 1;

  if (isFirst || pg <= 1) {
    window._searchResults = [];
    srchMore = false; srchBusy = false; srchTotal = 0;
    mixState = { qq: [], nc: [], bili: [], more: { qq: true, nc: true, bili: true } };
    $('#searchSub').textContent = '正在同时搜索 QQ音乐 / 网易云 / B站…';
    listEl.innerHTML = '<div class="loading">三源并行搜索中…</div>';
  } else {
    updateLoadMore('#searchMore', (window._searchResults || []).length, '条');
  }

  const [qq, nc, bili] = await Promise.all([
    mixState.more.qq ? fetchSafe(() => api('/api/qq/search?keyword=' + kw + '&page=' + pg)) : null,
    mixState.more.nc ? fetchSafe(() => api('/api/nc/search?keyword=' + kw + '&page=' + pg)) : null,
    mixState.more.bili ? fetchSafe(() => api('/api/search?keyword=' + kw + '&page=' + pg)) : null
  ]);

  const got = {
    qq: (qq && (qq.list || qq.songs)) || [],
    nc: (nc && nc.list) || [],
    bili: (bili && bili.list) || []
  };
  // 每个源本页没返回数据 → 该源不再有更多
  ['qq', 'nc', 'bili'].forEach(k => {
    if (got[k].length) mixState[k] = mixState[k].concat(got[k]);
    else mixState.more[k] = false;
  });
  srchMore = mixState.more.qq || mixState.more.nc || mixState.more.bili;

  if (!renderMixColumns()) {
    if (window._searchResults && window._searchResults.length) {
      // 翻页没拿到新数据，保持已有内容
      setLoadMore('#searchMore', 'none');
      return;
    }
    listEl.innerHTML = '<div class="empty">三个音源都没有找到「' + esc(searchKeyword) + '」<br>换个关键词试试</div>';
    $('#searchSub').textContent = '未找到相关结果';
    setLoadMore('#searchMore', 'none');
    return;
  }

  const total = (window._searchResults || []).length;
  $('#searchSub').textContent = '共 ' + total + ' 首 · QQ ' + mixState.qq.length
    + ' / 网易云 ' + mixState.nc.length + ' / B站 ' + mixState.bili.length + '（下滑加载更多）';
  updateLoadMore('#searchMore', total, '条');
}

async function doSearch(page = 1) {
  searchPage = page;
  if (!searchKeyword) return;
  lastSearchedKw = searchKeyword;
  const isFirst = page <= 1;
  if (isFirst) {
    srchMore = false; srchBusy = false; srchTotal = 0;
    window._searchResults = [];
    searchPlResults = [];
  }
  $('#searchTitle').textContent = '搜索「' + searchKeyword + '」';
  const kw = encodeURIComponent(searchKeyword);

  /* 三种结果类型共用这一块区域：进门前先把非当前类型的容器全收起来，
   * 否则「歌单 → 歌手」切换时会残留上一类的空网格撑出高度。 */
  ['#searchPlGrid', '#searchArGrid'].forEach(s => { const el = $(s); if (el) el.style.display = 'none'; });
  ['#searchPlMore', '#searchArMore'].forEach(s => setLoadMore(s, 'none'));

  /* ---------- 歌曲：三源聚合（不再需要手动换源） ---------- */
  if (searchType === 'song' && searchAggregate()) {
    return doSearchMix(kw, isFirst, page);
  }

  /* ---------- 歌单搜索（QQ + 网易云 双源聚合） ----------
   * B站没有歌单接口，所以这里固定只查这两家，不再依赖「当前音源」。
   * 不再出现"请先切到网易云"这类提示——聚合之后切源已经没有必要了。 */
  if (searchType === 'playlist') {
    $('#searchList').style.display = 'none';
    $('#searchMore').style.display = 'none';
    $('#searchPlGrid').style.display = 'grid';
    $('#searchPager').style.display = 'none';

    if (isFirst) $('#searchSub').textContent = '正在同时搜索 QQ音乐 / 网易云 歌单…';

    if (isFirst) plMix = { qq: [], nc: [], more: { qq: true, nc: true } };

    const [qqR, ncR] = await Promise.all([
      plMix.more.qq ? fetchSafe(() => api('/api/qq/search-playlist?keyword=' + kw + '&page=' + page)) : null,
      plMix.more.nc ? fetchSafe(() => api('/api/nc/search-playlist?keyword=' + kw + '&page=' + page)) : null
    ]);

    const qqList = (qqR && qqR.list) || [];
    const ncList = (ncR && ncR.list) || [];
    if (qqList.length) plMix.qq = plMix.qq.concat(qqList); else plMix.more.qq = false;
    if (ncList.length) plMix.nc = plMix.nc.concat(ncList); else plMix.more.nc = false;
    srchMore = plMix.more.qq || plMix.more.nc;

    // 打平成单数组，供索引绑定与打开逻辑复用
    searchPlResults = plMix.qq.concat(plMix.nc);

    if (!searchPlResults.length) {
      const msg = (qqR && qqR.code !== 0 && qqR.message) || (ncR && ncR.code !== 0 && ncR.message) || '';
      $('#searchPlGrid').innerHTML = '';
      $('#searchSub').textContent = msg || '没有找到相关歌单';
    } else {
      $('#searchSub').textContent = '共 ' + searchPlResults.length + ' 个歌单 · QQ '
        + plMix.qq.length + ' / 网易云 ' + plMix.nc.length + '（下滑加载更多）';
    }
    renderSearchPlaylists();
    updateLoadMore('#searchPlMore', searchPlResults.length, '个歌单');
    return;
  }

  /* ---------- 歌手搜索（QQ + 网易云 双源聚合） ----------
   * 与歌单同一套形态：两源各一列、卡片网格、触底加载。
   * B 站没有"歌手"这个维度，所以不参与（歌单同理）。 */
  if (searchType === 'artist') {
    $('#searchList').style.display = 'none';
    $('#searchMore').style.display = 'none';
    $('#searchArGrid').style.display = 'grid';
    $('#searchPager').style.display = 'none';

    if (isFirst) {
      $('#searchSub').textContent = '正在同时搜索 QQ音乐 / 网易云 歌手…';
      arMix = { qq: [], nc: [], more: { qq: true, nc: true }, err: { qq: '', nc: '' } };
    }

    const [qqR, ncR] = await Promise.all([
      arMix.more.qq ? fetchSafe(() => api('/api/qq/search-artist?keyword=' + kw + '&page=' + page)) : null,
      arMix.more.nc ? fetchSafe(() => api('/api/nc/search-artist?keyword=' + kw + '&page=' + page)) : null
    ]);

    const qqList = (qqR && qqR.list) || [];
    const ncList = (ncR && ncR.list) || [];
    if (qqList.length) arMix.qq = arMix.qq.concat(qqList); else arMix.more.qq = false;
    if (ncList.length) arMix.nc = arMix.nc.concat(ncList); else arMix.more.nc = false;

    // 记下失败原因：QQ 未登录/被限流时要在副标题里说清楚，而不是让用户以为"没这个人"
    if (!qqList.length && qqR && qqR.code !== 0) arMix.err.qq = qqR.message || 'QQ 音乐歌手搜索失败';
    else if (!qqR) arMix.err.qq = 'QQ 音乐歌手搜索请求失败';
    if (!ncList.length && ncR && ncR.code !== 0) arMix.err.nc = ncR.message || '网易云歌手搜索失败';

    srchMore = arMix.more.qq || arMix.more.nc;
    searchArResults = arMix.qq.concat(arMix.nc);

    if (!searchArResults.length) {
      const msg = arMix.err.qq || arMix.err.nc || '';
      $('#searchArGrid').innerHTML = '<div class="empty">没有找到相关歌手'
        + (msg ? '<br><span class="sub">' + esc(msg) + '</span>' : '') + '</div>';
      $('#searchSub').textContent = msg || '没有找到相关歌手';
    } else {
      let sub = '共 ' + searchArResults.length + ' 位歌手 · QQ ' + arMix.qq.length + ' / 网易云 ' + arMix.nc.length + '（下滑加载更多）';
      if (arMix.err.qq) sub += ' · QQ 音乐：' + arMix.err.qq;
      $('#searchSub').textContent = sub;
    }
    renderSearchArtists();
    updateLoadMore('#searchArMore', searchArResults.length, '位歌手');
    return;
  }

  /* ---------- 歌曲搜索 ---------- */
  $('#searchList').style.display = '';
  $('#searchPlGrid').style.display = 'none';
  setLoadMore('#searchPlMore', 'none');
  if (isFirst) $('#searchSub').textContent = '正在搜索' + (SRC_NAME[source] || 'B站') + '音源…';
  let r;
  if (source === 'netease') r = await api('/api/nc/search?keyword=' + kw + '&page=' + page);
  else if (source === 'qq') r = await api('/api/qq/search?keyword=' + kw + '&page=' + page);
  else r = await api('/api/search?keyword=' + kw + '&page=' + page);
  const add = (r && r.list) || [];
  window._searchResults = isFirst ? add : (window._searchResults || []).concat(add);
  if (r && r.count) srchTotal = r.count;
  if (r && r.total && !srchTotal) srchTotal = r.total;
  srchMore = r && r.code === 0 && add.length > 0 && (r.hasMore !== false);
  $('#searchSub').textContent = (r && r.code === 0)
    ? ('找到 ' + window._searchResults.length + ' 条结果' + (srchTotal ? '（共 ' + srchTotal + ' 条）' : ' · 第 ' + page + ' 页'))
    : (r.message || '搜索失败');
  renderSimple($('#searchList'), window._searchResults, r.message || '没有找到相关歌曲');
  $('#searchPager').style.display = 'none';    // 改为无限滚动，隐藏旧分页按钮
  updateLoadMore('#searchMore', window._searchResults.length, '条');
  renderCurrentViews();
}

/* ---------- 无限滚动加载提示 ---------- */
function setLoadMore(sel, display) {
  const el = $(sel);
  if (el) el.style.display = display;
}
function updateLoadMore(sel, cur, unit) {
  const el = $(sel);
  if (!el) return;
  if (srchBusy) {
    el.className = 'load-more';
    el.innerHTML = '<span class="sp"></span>正在加载更多…';
    el.style.display = 'flex';
    return;
  }
  if (srchMore) {
    el.className = 'load-more';
    el.innerHTML = '已加载 ' + cur + ' ' + unit + '，继续下滑加载更多';
    el.style.display = 'flex';
  } else if (cur > 0) {
    el.className = 'load-more done';
    el.innerHTML = '已全部加载（' + cur + ' ' + unit + (srchTotal ? '，共 ' + srchTotal + ' ' + unit : '') + '）';
    el.style.display = 'flex';
  } else {
    el.style.display = 'none';
  }
}
/* 滑到底：距底部 320px 内自动取下一页 */
async function tryLoadMoreSearch() {
  if (srchBusy || !srchMore || view !== 'search' || !searchKeyword) return;
  srchBusy = true;
  const isPl = searchType === 'playlist';
  const isAr = searchType === 'artist';
  const sel = isPl ? '#searchPlMore' : (isAr ? '#searchArMore' : '#searchMore');
  const cur = isPl ? searchPlResults.length : (isAr ? searchArResults.length : (window._searchResults || []).length);
  const unit = isPl ? '个歌单' : (isAr ? '位歌手' : '条');
  updateLoadMore(sel, cur, unit);
  try {
    await doSearch(searchPage + 1);
  } catch (e) {
    srchMore = false;
  } finally {
    srchBusy = false;
    const cur2 = isPl ? searchPlResults.length : (isAr ? searchArResults.length : (window._searchResults || []).length);
    updateLoadMore(sel, cur2, unit);
  }
}
(function bindSearchScroll() {
  const box = $('.content');
  if (!box) return;
  let t = null;
  box.addEventListener('scroll', () => {
    if (view !== 'search') return;
    if (box.scrollTop + box.clientHeight < box.scrollHeight - 320) return;
    clearTimeout(t);
    t = setTimeout(tryLoadMoreSearch, 120);
  }, { passive: true });
})();

/* 渲染歌单搜索结果：QQ 与网易云 各一列并排（B站没有歌单接口）。
 * 索引统一打到 searchPlResults（= qq.concat(nc)）上，点击/收藏逻辑保持原样。 */
function renderSearchPlaylists() {
  const grid = $('#searchPlGrid');
  if (!grid) return;
  if (!searchPlResults.length) {
    grid.innerHTML = '<div class="empty">没有找到相关歌单</div>';
    return;
  }

  const cardHtml = (p, idx) => {
    const from = p.source === 'qq' ? 'qq' : 'netease';
    const pid = String(p.plId || p.rawId || p.id || '');
    const saved = (library.playlists || []).some(x => String(x.srcPlId) === pid && x.importedFrom === from);
    return '<div class="pl-card" data-spl="' + idx + '">'
      + '<div class="pl-cover">'
      + (p.cover ? '<img src="' + esc(pic(p.cover)) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' : '')
      + '<div class="pl-cover-ph">' + ico('music') + '</div>'
      + '<span class="pl-src ' + from + '">' + (from === 'qq' ? 'QQ' : '网易云') + '</span>'
      + '<span class="pl-num">' + (p.count || 0) + ' 首</span>'
      + '<button class="pl-fav' + (saved ? ' on' : '') + '" data-plfav="' + idx + '" title="' + (saved ? '已收藏' : '收藏到我的歌单') + '">'
      + ico('heart', saved ? 'fill' : '') + '</button>'
      + '</div>'
      + '<div class="pl-name">' + esc(p.name) + '</div>'
      + '<div class="pl-count">' + esc(p.creator || '') + (p.playCount ? ' · ' + fmtNum(p.playCount) + ' 播放' : '') + '</div>'
      + '</div>';
  };

  const cols = [];
  let idx = 0;
  if (plMix.qq.length) {
    const startI = idx;
    const cards = plMix.qq.map(p => cardHtml(p, idx++)).join('');
    cols.push({ key: 'qq', name: 'QQ 音乐', n: plMix.qq.length, html: cards, startI });
  }
  if (plMix.nc.length) {
    const startI = idx;
    const cards = plMix.nc.map(p => cardHtml(p, idx++)).join('');
    cols.push({ key: 'nc', name: '网易云', n: plMix.nc.length, html: cards, startI });
  }

  // 单源时占满整行；双源时并排两列
  const cls = cols.length === 1 ? 'sr-grid-1' : 'sr-grid-2';
  const scrollTops = {};
  grid.querySelectorAll('.sr-col-body').forEach(b => { scrollTops[b.dataset.col] = b.scrollTop; });

  grid.className = 'sr-grid ' + cls;
  grid.innerHTML = cols.map(c =>
    '<div class="sr-col">'
    + '<div class="sr-col-head"><span class="sr-col-name">' + c.name + '</span>'
    + '<span class="sr-col-n">' + c.n + ' 个</span></div>'
    + '<div class="sr-col-body pl-col-body" data-col="' + c.key + '">' + c.html + '</div>'
    + '</div>'
  ).join('');

  grid.querySelectorAll('.sr-col-body').forEach(b => {
    const key = b.dataset.col;
    if (scrollTops[key]) b.scrollTop = scrollTops[key];
    b.addEventListener('scroll', () => {
      if (b.scrollTop + b.clientHeight < b.scrollHeight - 80) return;
      tryLoadMoreSearch();
    }, { passive: true });
  });

  // 点卡片：打开歌单详情
  $$('#searchPlGrid .pl-card').forEach(card => {
    card.onclick = async e => {
      if (e.target.closest('[data-plfav]')) return;
      const p = searchPlResults[Number(card.dataset.spl)];
      if (!p) return;
      if (p.source === 'qq') openQqPlaylist(p.plId, p);
      else openNcPlaylist(p.rawId, p);
    };
  });
  // 收藏
  $$('#searchPlGrid [data-plfav]').forEach(b => {
    b.onclick = e => {
      e.stopPropagation();
      const p = searchPlResults[Number(b.dataset.plfav)];
      if (p) toggleSaveSearchPlaylist(p);
    };
  });
}

/* ============ 歌手搜索结果（与歌单同形态：两源分列 + 卡片网格） ============ */
function renderSearchArtists() {
  const grid = $('#searchArGrid');
  if (!grid) return;
  if (!searchArResults.length) {
    grid.innerHTML = '<div class="empty">没有找到相关歌手</div>';
    return;
  }

  const cardHtml = (a, idx) => {
    const alias = a.alias || '';
    const bits = [];
    if (a.songCount) bits.push(a.songCount + ' 首');
    if (a.albumCount) bits.push(a.albumCount + ' 张专辑');
    const sub = alias || bits.join(' · ');
    /* 不叠来源角标：列头已经写了「QQ 音乐 / 网易云」，圆形头像上压角标反而糊住脸。
     * 歌曲数/专辑数放到名字下面一行。 */
    return '<div class="pl-card ar-card" data-sar="' + idx + '" title="查看 ' + esc(a.name) + ' 的热门歌曲">'
      + '<div class="pl-cover">'
      + (a.cover ? '<img src="' + esc(pic(a.cover)) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' : '')
      + '<div class="pl-cover-ph">' + ico('user') + '</div>'
      + '</div>'
      + '<div class="pl-name">' + esc(a.name) + '</div>'
      + '<div class="pl-count">' + esc(sub) + '</div>'
      + '</div>';
  };

  const cols = [];
  let idx = 0;
  if (arMix.qq.length) {
    const cards = arMix.qq.map(a => cardHtml(a, idx++)).join('');
    cols.push({ key: 'qq', name: 'QQ 音乐', n: arMix.qq.length, html: cards });
  }
  if (arMix.nc.length) {
    const cards = arMix.nc.map(a => cardHtml(a, idx++)).join('');
    cols.push({ key: 'nc', name: '网易云', n: arMix.nc.length, html: cards });
  }

  grid.className = 'sr-grid ' + (cols.length === 1 ? 'sr-grid-1' : 'sr-grid-2');
  grid.innerHTML = cols.map(c =>
    '<div class="sr-col">'
    + '<div class="sr-col-head"><span class="sr-col-name">' + c.name + '</span>'
    + '<span class="sr-col-n">' + c.n + ' 位</span></div>'
    + '<div class="sr-col-body pl-col-body" data-col="' + c.key + '">' + c.html + '</div>'
    + '</div>'
  ).join('');

  // 列内触底加载（与歌单一致）
  grid.querySelectorAll('.sr-col-body').forEach(b => {
    b.addEventListener('scroll', () => {
      if (b.scrollTop + b.clientHeight < b.scrollHeight - 80) return;
      tryLoadMoreSearch();
    }, { passive: true });
  });

  $$('#searchArGrid .ar-card').forEach(card => {
    card.onclick = () => {
      const a = searchArResults[Number(card.dataset.sar)];
      if (a) openArtist(a.source === 'qq' ? 'qq' : 'nc', a.id, a);
    };
  });
}

/* 歌手页：复用歌单详情那套页面（封面 + 标题 + 歌曲列表 + 播放全部）。
 * 只把 kind 换掉，让标题栏显示「歌手」。 */
async function openArtist(src, id, fallback) {
  const f = fallback || {};
  const srcName = src === 'qq' ? 'QQ 音乐' : '网易云';
  pdState = {
    kind: 'artist', id: String(id), name: f.name || '歌手', cover: f.cover || '',
    count: f.songCount || 0, creator: srcName, desc: '', play: null, list: []
  };
  go('pl-detail');
  renderPdHead();
  $('#pdList').innerHTML = '<div class="loading">正在加载歌手的热门歌曲…</div>';

  const url = (src === 'qq' ? '/api/qq/artist-songs?id=' : '/api/nc/artist-songs?id=') + encodeURIComponent(id);
  const r = await api(url).catch(e => ({ code: -1, message: '加载失败：' + (e.message || ''), list: [] }));
  if (String(pdState.id) !== String(id)) return;   // 期间已切到别的页面
  pdState.list = r.list || [];
  if (r.name) pdState.name = r.name;
  if (r.cover && !pdState.cover) pdState.cover = r.cover;
  if (r.desc) pdState.desc = r.desc;
  if (pdState.list.length) pdState.count = pdState.list.length;
  renderPdHead();
  renderSimple($('#pdList'), pdState.list, r.message || '这个歌手暂时没有可播放的歌曲');
}

/* 收藏 / 取消收藏搜索出来的歌单（按来源归到「网易云歌单」或「QQ 音乐歌单」分类） */
async function toggleSaveSearchPlaylist(p) {
  const from = p.source === 'qq' ? 'qq' : 'netease';
  const pid = String(p.plId || p.rawId || p.id || '');
  const idx = (library.playlists || []).findIndex(x => String(x.srcPlId) === pid && x.importedFrom === from);
  if (idx >= 0) {
    const name = library.playlists[idx].name;
    library.playlists.splice(idx, 1);
    saveLibrary(); renderPlaylists(); renderSearchPlaylists();
    toast('已取消收藏「' + name + '」');
    return;
  }
  // 收藏 = 拉取完整曲目存到本地，之后能直接播（放不了的自动换 B 站源）
  toast('正在收藏「' + String(p.name || '').slice(0, 12) + '」…');
  try {
    const ep = from === 'qq'
      ? '/api/qq/playlist?id=' + encodeURIComponent(pid)
      : '/api/nc/playlist?id=' + encodeURIComponent(pid);
    const r = await api(ep);
    const raw = ((r && r.list) || []).filter(s => s && s.id);
    if (!raw.length) { toast('这个歌单没有可读的歌曲'); return; }
    const songs = raw.map(s => Object.assign({}, s, {
      originSource: from, originId: s.id, originTitle: s.title, originArtist: s.author
    }));
    library.playlists.unshift({
      id: 'pl-' + Date.now(),
      name: p.name,
      songs: songs,
      at: Date.now(),
      importedFrom: from,
      srcPlId: pid,
      cover: p.cover || '',
      creator: p.creator || '',
      desc: p.desc || ''
    });
    saveLibrary(); renderPlaylists(); renderSearchPlaylists();
    toast('已收藏「' + p.name.slice(0, 14) + '」，共 ' + songs.length + ' 首');
  } catch (e) {
    toast('收藏失败：' + e.message);
  }
}
const SRC_NAME = { bili: 'B站', netease: '网易云', qq: 'QQ音乐' };
function switchSource(v) {
  if (source === v) return;
  source = v;
  $$('#sourceSeg button').forEach(b => b.classList.toggle('active', b.dataset.v === v));
  syncLoginUI();
  loadDiscover();
  if (view === 'search' && searchKeyword) doSearch(1);
  toast('已切换到' + (SRC_NAME[v] || v) + '音源');
}

/* ---------- 搜索联想 + 搜索历史 ---------- */
let sgTimer = null, sgSeq = 0, sgIndex = -1, sgKw = '', sgHover = false;
let sgLiveTimer = null;        // 边打字边刷新搜索结果的防抖计时器
let lastSearchedKw = '';       // 上一次真正执行过搜索的关键词（空则表示还没搜过）
const sgSongs = new Map();

function searchHistory() { return Array.isArray(library.searchHistory) ? library.searchHistory : []; }
function addSearchHistory(kw) {
  kw = String(kw || '').trim();
  if (!kw) return;
  const list = searchHistory().filter(x => String(x).toLowerCase() !== kw.toLowerCase());
  list.unshift(kw);
  library.searchHistory = list.slice(0, 15);
  saveLibrary();
}
function markKw(text, kw) {
  const t = String(text == null ? '' : text), k = String(kw || '');
  if (!k) return esc(t);
  const i = t.toLowerCase().indexOf(k.toLowerCase());
  if (i < 0) return esc(t);
  return esc(t.slice(0, i)) + '<em>' + esc(t.slice(i, i + k.length)) + '</em>' + esc(t.slice(i + k.length));
}
/* 本地命中：我喜欢的 / 最近播放 / 我的歌单 */
function localMatches(kw) {
  const q = String(kw || '').toLowerCase();
  const out = [], seen = new Set();
  const push = (s, tag, weight) => {
    if (!s || !s.title) return;
    if (!(String(s.title).toLowerCase().includes(q) || String(s.author || '').toLowerCase().includes(q))) return;
    if (seen.has(s.id)) return;
    seen.add(s.id); out.push({ song: s, tag, weight });
  };
  (library.favorites || []).forEach((s, i) => push(s, '我喜欢', 200 - i));
  (library.history || []).forEach((s, i) => push(s, '最近播放', 100 - i));
  (library.playlists || []).forEach(p => (p.songs || []).forEach((s, i) => push(s, p.name, 40 - i)));
  out.sort((a, b) => b.weight - a.weight);
  return out.slice(0, 4);
}
function closeSuggest() { const p = $('#suggestPanel'); if (p) p.classList.remove('show'); sgIndex = -1; }
function renderSuggest(kw, local, online, loading) {
  sgSongs.clear();
  let h = '';
  if (local && local.length) {
    h += '<div class="sg-head"><span>我的音乐</span></div>';
    h += local.map(m => {
      sgSongs.set(m.song.id, m.song);
      return '<div class="sg-item" data-sgsong="' + esc(m.song.id) + '">' +
        '<span class="sg-ico">♪</span>' +
        '<div class="sg-main"><div class="sg-t">' + markKw(m.song.title, kw) +
        ' <span style="color:var(--sub);font-size:12px">- ' + esc(m.song.author || '') + '</span></div></div>' +
        '<span class="sg-tag">' + esc(m.tag) + '</span><span class="sg-play">▶</span></div>';
    }).join('');
  }
  h += '<div class="sg-head"><span>在线音乐</span><span class="sg-tag gray">' + (SRC_NAME[source] || 'B站') + '</span></div>';
  if (loading) {
    h += '<div class="sg-empty">正在联想…</div>';
  } else if (online && online.length) {
    h += online.map(s => {
      sgSongs.set(s.id, s);
      return '<div class="sg-item" data-sgsong="' + esc(s.id) + '">' +
        '<span class="sg-ico"><img src="' + esc(pic(s.pic)) + '" onerror="this.style.opacity=0"></span>' +
        '<div class="sg-main"><div class="sg-t">' + markKw(s.title, kw) + '</div>' +
        '<div class="sg-sub">' + esc(s.author || '') + (s.duration ? ' · ' + esc(s.duration) : '') + '</div></div>' +
        '<span class="sg-play">▶</span></div>';
    }).join('');
  } else {
    h += '<div class="sg-empty">没有匹配到单曲，按回车查看全部结果</div>';
  }
  h += '<div class="sg-foot"><div class="sg-item" data-sgsearch="' + esc(kw) + '">' +
    '<span class="sg-ico">⌕</span><div class="sg-main"><div class="sg-t">搜索「' + esc(kw) + '」</div></div></div></div>';
  return h;
}
async function openSuggest() {
  const panel = $('#suggestPanel');
  if (!panel) return;
  const kw = ($('#searchInput').value || '').trim();
  sgKw = kw;
  sgIndex = -1;
  if (!kw) {
    const h = searchHistory();
    panel.innerHTML = '<div class="sg-head"><span>搜索历史</span>' + (h.length ? '<button class="sg-clear" data-sgclear="1">清空</button>' : '') + '</div>' +
      (h.length
        ? h.map(k => '<div class="sg-item" data-sghist="' + esc(k) + '"><span class="sg-ico">◷</span>' +
          '<div class="sg-main"><div class="sg-t">' + esc(k) + '</div></div></div>').join('')
        : '<div class="sg-empty">还没有搜索记录<br>输入歌名或歌手试试</div>');
    panel.classList.add('show');
    return;
  }
  const local = localMatches(kw);
  const seq = ++sgSeq;
  panel.innerHTML = renderSuggest(kw, local, null, true);
  panel.classList.add('show');
  // 联想必须跟着音源走：之前 QQ 源也去问 B 站的 /api/suggest，
  // 弹出的是 B 站歌曲，点进去播放的是 bvid，和 QQ 搜索结果对不上。
  const sgUrl = source === 'netease' ? '/api/nc/suggest'
    : (source === 'qq' ? '/api/qq/search' : '/api/suggest');
  const r = await api(sgUrl + '?keyword=' + encodeURIComponent(kw));
  if (seq !== sgSeq) return;
  panel.innerHTML = renderSuggest(kw, local, ((r && r.list) || []).slice(0, 6), false);
  sgIndex = -1;
}
/* 搜索优先：把全屏歌词、MV、评论、歌单详情这些「盖在内容区上的层」全部收起，
 * 只留搜索界面。注意歌词页是 position:fixed + z-index:30 的浮层，
 * 光切 view 是没用的 —— 浮层还在上面盖着，用户会觉得“搜索毫无反应”。 */
function leaveForSearch() {
  toggleLyric(false);
  // 搜索也**不停 MV**：MV 继续在后台放，用户搜完回来还是同一条。
  // 只退出网页全屏，否则全屏画布会盖住搜索界面。
  if (view === 'mv' && typeof leaveMvStage === 'function') leaveMvStage();
  if (view !== 'search') {
    // 直接跳转，不把中间页压进前进/后退栈：搜索是“新起点”，返回应回到原页面
    go('search', false);
    if (viewStack[viewPos] !== 'search') { viewStack = viewStack.slice(0, viewPos + 1); viewStack.push('search'); viewPos = viewStack.length - 1; }
  }
}
function runSearch(kw, closePanel = true) {
  kw = String(kw || '').trim();
  if (!kw) return;
  $('#searchInput').value = kw;
  searchKeyword = kw;
  addSearchHistory(kw);
  if (closePanel) { closeSuggest(); $('#searchInput').blur(); }
  leaveForSearch();
  doSearch(1);
}

/* ---------- 右键菜单 ---------- */
let ctxTarget = null;
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('已复制'); }
  catch (e) {
    const ta = document.createElement('textarea');
    ta.value = t; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('已复制'); } catch (e2) { toast('复制失败'); }
    ta.remove();
  }
}
function songLink(s) {
  const id = String(s.id || '');
  if (id.startsWith('nc-')) return 'https://music.163.com/#/song?id=' + id.slice(3);
  if (id.startsWith('qq-')) return 'https://y.qq.com/n/ryqq/songDetail/' + (s.mid || id.slice(3));
  return 'https://www.bilibili.com/video/' + (s.bvid || id);
}
function ctxMainHtml(s) {
  const liked = isLiked(s.id);
  return '<div class="ctx-item" data-ctx="play"><span class="ci">▶</span>播放</div>' +
    '<div class="ctx-item" data-ctx="next"><span class="ci">⏭</span>下一首播放</div>' +
    '<div class="ctx-sep"></div>' +
    '<div class="ctx-item" data-ctx="like"><span class="ci">' + (liked ? '♥' : '♡') + '</span>' + (liked ? '取消收藏' : '收藏到我喜欢的') + '</div>' +
    '<div class="ctx-item" data-ctx="addpl"><span class="ci">▤</span>添加到歌单<span class="ck">›</span></div>' +
    '<div class="ctx-item" data-ctx="download"><span class="ci">⇩</span>下载这首</div>' +
    '<div class="ctx-sep"></div>' +
    '<div class="ctx-item" data-ctx="copy"><span class="ci">⧉</span>复制歌名</div>' +
    '<div class="ctx-item" data-ctx="copyurl"><span class="ci">⚯</span>复制链接</div>' +
    (ctxTarget && ctxTarget.listName === 'queue' ? '<div class="ctx-sep"></div><div class="ctx-item" data-ctx="qdel"><span class="ci">×</span>从播放队列移除</div>' : '') +
    (ctxTarget && String(ctxTarget.listName || '').startsWith('pl-') ? '<div class="ctx-sep"></div><div class="ctx-item" data-ctx="pldel"><span class="ci">×</span>从该歌单移除</div>' : '');
}
function ctxPlaylistHtml() {
  const list = library.playlists || [];
  const head = '<div class="ctx-head">添加到歌单</div>';
  const back = '<div class="ctx-sep"></div><div class="ctx-item" data-ctx="back"><span class="ci">‹</span>返回</div>';
  if (!list.length) {
    return head + '<div class="ctx-empty">还没有歌单</div>' +
      '<div class="ctx-item" data-ctxnew="1"><span class="ci">＋</span>新建歌单并加入</div>' + back;
  }
  return head +
    list.map(p => '<div class="ctx-item" data-ctxpl="' + esc(p.id) + '"><span class="ci">♫</span>' + esc(p.name) +
      '<span class="ck">' + p.songs.length + ' 首</span></div>').join('') +
    '<div class="ctx-item" data-ctxnew="1"><span class="ci">＋</span>新建歌单并加入</div>' + back;
}
function placeCtx(x, y) {
  const menu = $('#ctxMenu');
  menu.classList.add('show');
  const r = menu.getBoundingClientRect();
  const left = Math.max(8, Math.min(x, window.innerWidth - r.width - 10));
  const top = Math.max(8, Math.min(y, window.innerHeight - r.height - 10));
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
}
function openCtx(ev, song, list, index, listName) {
  if (!song) return;
  ctxTarget = { song, list: list || [song], index: index || 0, listName: listName || '' };
  const menu = $('#ctxMenu');
  menu.innerHTML = ctxMainHtml(song);
  menu.style.left = '-9999px'; menu.style.top = '-9999px';
  placeCtx(ev.clientX, ev.clientY);
}
function closeCtx() { const m = $('#ctxMenu'); if (m) m.classList.remove('show'); ctxTarget = null; }
async function ctxAction(act) {
  const ctx = ctxTarget;
  if (!ctx) return;
  const s = ctx.song;
  if (act === 'play') { playSong(s, ctx.list, ctx.index); closeCtx(); return; }
  if (act === 'next') {
    if (!queue.length) { queue = [s]; qIndex = 0; renderDrawer(); toast('已放入播放队列'); }
    else {
      const at = Math.max(0, qIndex) + 1;
      queue.splice(at, 0, Object.assign({}, s));
      renderDrawer(); toast('已设为下一首播放');
    }
    closeCtx(); return;
  }
  if (act === 'like') { toggleLike(s); closeCtx(); return; }
  if (act === 'addpl') { $('#ctxMenu').innerHTML = ctxPlaylistHtml(); placeCtx(parseInt($('#ctxMenu').style.left) || 200, parseInt($('#ctxMenu').style.top) || 200); return; }
  if (act === 'back') { $('#ctxMenu').innerHTML = ctxMainHtml(s); return; }
  if (act === 'download') {
    const r = await api('/api/dl/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) });
    toast(r && r.code === 0 ? '已加入下载队列：' + s.title.slice(0, 14) : ((r && r.message) || '下载失败'));
    closeCtx(); return;
  }
  if (act === 'copy') { copyText(s.title); closeCtx(); return; }
  if (act === 'copyurl') { copyText(songLink(s)); closeCtx(); return; }
  if (act === 'qdel') {
    const i = queue.findIndex(x => x.id === s.id);
    if (i >= 0) {
      queue.splice(i, 1);
      if (i < qIndex) qIndex--;
      if (qIndex >= queue.length) qIndex = queue.length - 1;
      renderDrawer(); toast('已从队列移除');
    }
    closeCtx(); return;
  }
  if (act === 'pldel') {
    const p = library.playlists.find(x => x.id === ctx.listName);
    if (p) {
      p.songs = p.songs.filter(x => x.id !== s.id);
      saveLibrary(); renderPlaylists(); renderCurrentViews(); toast('已从歌单移除');
    }
    closeCtx(); return;
  }
  closeCtx();
}
function ctxAddToPlaylist(plId) {
  const ctx = ctxTarget;
  const p = library.playlists.find(x => x.id === plId);
  if (!p || !ctx) { closeCtx(); return; }
  if (p.songs.some(x => x.id === ctx.song.id)) { toast('这首已经在歌单里了'); closeCtx(); return; }
  p.songs.push(Object.assign({}, ctx.song));
  saveLibrary(); renderPlaylists(); toast('已加入歌单「' + p.name + '」');
  closeCtx();
}
function ctxNewPlaylist() {
  const ctx = ctxTarget;
  if (!ctx) { closeCtx(); return; }
  const name = '我的歌单 ' + ((library.playlists || []).length + 1);
  const p = { id: 'pl-' + Date.now(), name, songs: [Object.assign({}, ctx.song)], at: Date.now() };
  library.playlists = library.playlists || [];
  library.playlists.unshift(p);
  saveLibrary(); renderPlaylists();
  toast('已新建歌单「' + name + '」并加入 1 首');
  closeCtx();
}

/* ---------- 事件绑定 ---------- */
// 临时诊断：把真实点击的来龙去脉记到应用日志里（problem：无法从外部判断用户点了什么）
function _dlg(msg) {
  try {
    fetch('/api/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ level: 'error', source: 'cleartest', message: msg })
    });
  } catch (e) {}
}

let _clearGuard = 0;
// 供 HTML 内联 onmousedown 调用（最后一道兜底，哪怕事件绑定全丢也能清空）
window.__clearSearch = function () { _dlg('inline 触发'); try { clearSearchBox(); } catch (e) { _dlg('inline 异常 ' + e.message); } };
function clearSearchBox() {
  _dlg('进入 clearSearchBox, 清前 value=' + JSON.stringify(($('#searchInput') || {}).value));
  // mousedown 和 click 都会走到这里，用短时间去重避免逻辑跑两遍
  const now = Date.now();
  if (now - _clearGuard < 300) return;
  _clearGuard = now;
    $('#searchInput').value = '';
    searchKeyword = ''; lastSearchedKw = ''; searchPage = 1;
    clearTimeout(sgLiveTimer);
    // 清空要连带复位聚合状态，否则下次搜索会带着旧的列数据
    mixState = { qq: [], nc: [], bili: [], more: { qq: true, nc: true, bili: true } };
    plMix = { qq: [], nc: [], more: { qq: true, nc: true } };
    window._searchResults = []; searchPlResults = [];
    srchMore = false; srchBusy = false; srchTotal = 0;
    const list = $('#searchList');
    if (list) { list.innerHTML = ''; list.style.display = ''; }
    const plGrid = $('#searchPlGrid');
    if (plGrid) { plGrid.innerHTML = ''; plGrid.style.display = 'none'; }
    closeSuggest();
    // 回到发现页：只把搜索结果清空而仍停在空白搜索页，看起来就像"点了没反应"
    if (view === 'search') go('discover', false);
    $('#searchInput').focus();
    _dlg('清空完成, 清后 value=' + JSON.stringify(($('#searchInput') || {}).value));
}


function bind() {
  $$('.nav-item').forEach(b => b.onclick = () => go(b.dataset.view));
  $('#btnBack').onclick = back; $('#btnForward').onclick = forward;
  $('#pdBack').onclick = back;
  $('#pdPlayAll').onclick = () => { const l = pdState.list; if (l.length) playSong(l[0], l, 0); else toast('这个歌单还没有歌曲'); };
  $('#pdShuffle').onclick = () => {
    const l = pdState.list;
    if (!l.length) { toast('这个歌单还没有歌曲'); return; }
    const i = Math.floor(Math.random() * l.length);
    playSong(l[i], l, i); toast('随机播放：' + l[i].title);
  };
  $('#btnTheme').onclick = () => { library.settings.theme = library.settings.theme === 'dark' ? 'light' : 'dark'; applyTheme(); saveLibrary(); };
  $('#settingTheme').onclick = $('#btnTheme').onclick;

  // 输入即联想（不再自动搜索，回车或点条目才搜索，与 QQ 音乐一致）
  $('#searchInput').addEventListener('input', e => {
    searchKeyword = e.target.value.trim();
    // 打字阶段**不跳转页面**：只弹联想。真正切到搜索页由回车（runSearch）触发，
    // 这样在歌词页/MV 页边看边打字时不会突然被弹走，体验更稳。
    clearTimeout(sgTimer);
    sgTimer = setTimeout(openSuggest, 200);
    // 已经在搜索页、且之前搜过：边打字边刷新结果（防抖 450ms）
    clearTimeout(sgLiveTimer);
    if (view === 'search' && lastSearchedKw && searchKeyword) {
      sgLiveTimer = setTimeout(() => { if (searchKeyword) runSearch(searchKeyword, false); }, 450);
    }
  });
  $('#searchInput').addEventListener('focus', () => {
    // 聚焦只负责把搜索框自己的联想弹出来，不切页面（切页面交给回车）
    if (!$('#searchInput').value.trim()) { clearTimeout(sgTimer); openSuggest(); }
    else if (!$('#suggestPanel').classList.contains('show')) openSuggest();
  });
  $('#searchInput').addEventListener('blur', () => { setTimeout(() => { if (!sgHover) closeSuggest(); }, 140); });
  // 输入法组字状态：组字过程中绝不能拦截按键，否则中文拼音上不了屏
  let imeOn = false;
  $('#searchInput').addEventListener('compositionstart', () => { imeOn = true; });
  $('#searchInput').addEventListener('compositionend', () => { imeOn = false; });
  $('#searchInput').addEventListener('keydown', e => {
    if (e.isComposing || imeOn || e.keyCode === 229) return;   // 交给输入法处理
    const items = $$('#suggestPanel .sg-item');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!items.length) return;
      e.preventDefault();
      sgIndex = e.key === 'ArrowDown'
        ? Math.min(items.length - 1, sgIndex + 1)
        : Math.max(0, sgIndex - 1);
      items.forEach((n, i) => n.classList.toggle('sg-active', i === sgIndex));
      if (items[sgIndex]) items[sgIndex].scrollIntoView({ block: 'nearest' });
      return;
    }
    if (e.key === 'Escape') { closeSuggest(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (sgIndex >= 0 && items[sgIndex]) { items[sgIndex].click(); return; }
      runSearch($('#searchInput').value.trim());
    }
  });
  // 面板内点击：阻止 input 失焦，避免面板在点击前被关掉
  $('#suggestPanel').addEventListener('mousedown', e => { sgHover = true; e.preventDefault(); });
  document.addEventListener('mouseup', () => { sgHover = false; });
  $('#suggestPanel').addEventListener('click', e => {
    const clr = e.target.closest('[data-sgclear]');
    if (clr) { library.searchHistory = []; saveLibrary(); openSuggest(); return; }
    const hist = e.target.closest('[data-sghist]');
    if (hist) { runSearch(hist.dataset.sghist); return; }
    const go2 = e.target.closest('[data-sgsearch]');
    if (go2) { runSearch(go2.dataset.sgsearch); return; }
    const row = e.target.closest('[data-sgsong]');
    if (row) {
      const s = sgSongs.get(row.dataset.sgsong);
      if (s) { addSearchHistory(sgKw); closeSuggest(); $('#searchInput').blur(); playInsert(s); }
    }
  });
  // 清空按钮：用 document 级事件委托 + 捕获阶段。
  // 之前绑在元素自己身上，一旦上层有元素（建议面板/浮层）吃到事件，
  // 按钮就收不到点击，表现就是"点了没反应"。放在捕获阶段最外层，谁都拦不住。
  document.addEventListener('mousedown', e => {
    const btn = e.target && e.target.closest ? e.target.closest('#searchClear') : null;
    _dlg('捕获 mousedown target=' + (e.target && e.target.id || e.target && e.target.className || '?') + ' hit=' + !!btn);
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    clearSearchBox();
  }, true);
  document.addEventListener('click', e => {
    const btn = e.target && e.target.closest ? e.target.closest('#searchClear') : null;
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    clearSearchBox();
  }, true);
  // 键盘 Esc 也能清空，作为备用手段
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && document.activeElement === $('#searchInput')) {
      clearSearchBox();
    }
  });

  // 右键菜单
  document.addEventListener('contextmenu', e => {
    const plCard = e.target.closest('.pl-card');
    if (plCard) { e.preventDefault(); openPlCtx(e, plCard.dataset.id); return; }
    const row = e.target.closest('.song-row');
    const card = e.target.closest('.song-card');
    const drow = e.target.closest('.drawer-row');
    if (row) {
      e.preventDefault();
      const list = getList(row.dataset.list) || [];
      const i = Number(row.dataset.i);
      // 歌单详情页的元素 id 是 'pdList'，但"移出歌单"需要真正的歌单 id（pl-xxx），
      // 这里换成 pdState.id，否则右键菜单永远不会出现「从该歌单移除」。
      let ln = row.dataset.list;
      if (ln === 'pdList' && pdState && pdState.kind === 'local' && pdState.id) ln = pdState.id;
      openCtx(e, list[i], list, i, ln);
      return;
    }
    if (card) {
      e.preventDefault();
      const list = getList(card.dataset.list) || [];
      const i = Number(card.dataset.i);
      openCtx(e, list[i], list, i, card.dataset.list);
      return;
    }
    if (drow) {
      e.preventDefault();
      const i = Number(drow.dataset.i);
      openCtx(e, queue[i], queue, i, 'queue');
    }
  });
  $('#ctxMenu').addEventListener('click', e => {
    const plc = e.target.closest('[data-plctx]');
    if (plc) { plCtxAction(plc.dataset.plctx); return; }
    const add = e.target.closest('[data-ctxpl]');
    if (add) { ctxAddToPlaylist(add.dataset.ctxpl); return; }
    if (e.target.closest('[data-ctxnew]')) { ctxNewPlaylist(); return; }
    const it = e.target.closest('[data-ctx]');
    if (it) ctxAction(it.dataset.ctx);
  });
  document.addEventListener('mousedown', e => {
    if (!e.target.closest('#ctxMenu') && !e.target.closest('.song-row, .song-card, .drawer-row')) closeCtx();
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeCtx(); });
  $('#content').addEventListener('scroll', closeCtx, { passive: true });
  window.addEventListener('resize', closeCtx);
  $('#searchPrev').onclick = () => { if (searchPage > 1) doSearch(searchPage - 1); };
  $('#searchNext').onclick = () => doSearch(searchPage + 1);
  // 搜索类型切换：歌曲 / 歌单
  $$('#searchTabs .st-tab').forEach(t => {
    t.onclick = () => {
      const v = t.dataset.st;
      if (searchType === v) return;
      searchType = v;
      $$('#searchTabs .st-tab').forEach(x => x.classList.toggle('on', x.dataset.st === v));
      // 歌单已是 QQ + 网易云 双源聚合，不再需要"仅支持某音源"的提示
      const hint = $('#stHint');
      if (hint) hint.textContent = '';
      if (searchKeyword) doSearch(1);
    };
  });

  document.addEventListener('click', e => {
    const like = e.target.closest('[data-like]');
    if (like) { e.stopPropagation(); const id = like.dataset.like; const s = (getList(like.closest('.song-row') ? like.closest('.song-row').dataset.list : '') || []).find(x => x.id === id) || current; toggleLike(s); return; }
    const card = e.target.closest('.song-card');
    if (card) { const list = getList(card.dataset.list); playSong(list[Number(card.dataset.i)], list, Number(card.dataset.i)); return; }
    const row = e.target.closest('.song-row');
    if (row) {
      const list = getList(row.dataset.list);
      const idx = Number(row.dataset.i);
      const song = list[idx];
      if (!song) return;
      // 搜索结果里的单曲用插播：放完回到原来在听的歌单
      if (row.dataset.list === 'searchList' && queue.length) { playInsert(song); return; }
      playSong(song, list, idx); return;
    }
    const folder = e.target.closest('.folder-card');
    if (folder) {
      if (folder.dataset.qqid) openQqPlaylist(folder.dataset.qqid);
      else if (folder.dataset.ncid) openNcPlaylist(folder.dataset.ncid);
      else openBiliFav(folder.dataset.id);
      return;
    }
    const dlPlay = e.target.closest('[data-dlplay]');
    if (dlPlay) { const t = dlTasks.find(x => x.id === dlPlay.dataset.dlplay); if (t && t.file) { audio.src = '/api/dl/file?id=' + t.id; audio.play().catch(() => {}); } return; }
    const dlCancel = e.target.closest('[data-dlcancel]');
    if (dlCancel) { api('/api/dl/cancel?id=' + dlCancel.dataset.dlcancel); return; }
    const dlRemove = e.target.closest('[data-dlremove]');
    if (dlRemove) { api('/api/dl/remove?id=' + dlRemove.dataset.dlremove).then(() => renderDownloads()); return; }
    const preset = e.target.closest('[data-preset]');
    if (preset) { const g = EQ_PRESETS[preset.dataset.preset]; library.settings.eqGains = g.slice(); library.settings.eqPreset = preset.dataset.preset; saveLibrary(); renderEq(); return; }
    const plMore = e.target.closest('[data-plmore]');
    if (plMore) { openPlCtx(e, plMore.dataset.plmore); return; }
    const pl = e.target.closest('.pl-card');
    if (pl) {
      if (plManage) { togglePlSel(pl.dataset.id); return; }
      const p = plById(pl.dataset.id); if (p) openLocalPlaylist(p); return;
    }
    const lyricLine = e.target.closest('.lyric-line');
    if (lyricLine) { const l = lyricLines[Number(lyricLine.dataset.i)]; if (l && audio.src) { audio.currentTime = l.t; audio.play().catch(() => {}); } }
  });

  $('#btnPlay').onclick = togglePlay;
  $('#btnPrev').onclick = prev; $('#btnNext').onclick = () => next(true);
  $('#btnMode').onclick = cycleMode;
  $('#btnLike').onclick = () => toggleLike(current);
  $('#btnComment').onclick = () => openComments(current);
  $('#btnDownload').onclick = startCurrentDownload;
  $('#btnEqTag').onclick = () => go('eq');
  $('#btnVol').onclick = () => {
    audio.muted = !audio.muted;
    $('#btnVol').style.opacity = audio.muted ? '.42' : '';
    toast(audio.muted ? '已静音' : '已取消静音');
  };
  // 歌词入口：点底部封面进入歌曲详情 / 歌词二级页（原底部“词”按钮已去掉）
  $('#pCover').onclick = () => {
    if (!current) { toast('先在发现页或搜索页选一首歌'); return; }
    switchLyTab('lyric');
    toggleLyric(true);
  };
  $('#lyricClose').onclick = () => toggleLyric(false);
  $('#lyComment').onclick = () => openComments(current);
  if ($('#lyRematch')) $('#lyRematch').onclick = () => rematchLyric();
  $$('.ly-tabs button').forEach(b => b.onclick = () => switchLyTab(b.dataset.ly));
  $('#cmBack').onclick = () => back();
  $('#cmMore').onclick = () => loadComments(cmState.page + 1);

  /* MV */
  $('#btnMv').onclick = () => {
    if ($('#btnMv').disabled) return;
    openMv(current);
  };
  $('#mvBack').onclick = () => back();
  $('#mvFallback').onclick = () => {
    // 兜底：按 B 站视频重新解析一次（有些歌的 cid 变了，重取即可）
    const s = mvState.song;
    if (!s) return;
    $('#mvEmpty').style.display = 'none';
    $('#mvLoading').style.display = 'flex';
    $('#mvLoadText').textContent = '正在重新解析…';
    loadMv('');
  };
  $('#mvFull').onclick = () => {
    const st = document.querySelector('.mv-stage');
    if (!st) return;
    const on = st.classList.toggle('mv-fs');
    setIco('#mvFull', on ? 'mv' : 'expand');
    $('#mvFull').title = on ? '退出全屏' : '网页全屏';
  };
  $('#mvComment').onclick = () => openComments(mvState.song || current);
  $('#mvVideo').onclick = () => {
    const v = $('#mvVideo');
    if (v.paused) v.play().catch(() => {}); else v.pause();
  };
  $('#mvQualities').onclick = e => {
    const b = e.target.closest('button[data-q]');
    if (!b) return;
    const key = b.dataset.q;
    if (!key || key === mvState.activeKey) return;
    mvState.activeKey = key;
    renderMvQualities();
    loadMv(key);
  };

  /* 顶栏空白处拖动窗口：pointer capture 跟随 + 每帧合并，避免消息洪泛导致卡顿 */
  const hostPost = msg => { try { window.chrome && window.chrome.webview && window.chrome.webview.postMessage(msg); } catch (e) {} };
  const barHit = el => el && el.closest && el.closest('.topbar') && !el.closest('input,button,a,textarea,select,.search-wrap,.suggest-panel');
  let dragOn = false, dragLast = null, dragRaf = 0;
  const flushDrag = () => {
    dragRaf = 0;
    if (dragOn && dragLast) hostPost({ type: 'dragmove', x: dragLast.x, y: dragLast.y });
  };
  document.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !barHit(e.target)) return;
    dragOn = true; dragLast = null;
    hostPost({ type: 'dragstart', x: e.screenX, y: e.screenY });
    try { document.documentElement.setPointerCapture(e.pointerId); } catch (_) {}
  }, true);
  document.addEventListener('pointermove', e => {
    if (!dragOn) return;
    dragLast = { x: e.screenX, y: e.screenY };
    if (!dragRaf) dragRaf = requestAnimationFrame(flushDrag);
  }, true);
  const endDrag = () => {
    if (!dragOn) return;
    dragOn = false; dragLast = null;
    if (dragRaf) { cancelAnimationFrame(dragRaf); dragRaf = 0; }
    hostPost({ type: 'dragend' });
  };
  document.addEventListener('pointerup', endDrag, true);
  document.addEventListener('pointercancel', endDrag, true);
  window.addEventListener('blur', endDrag);
  document.addEventListener('dblclick', e => {
    if (!barHit(e.target)) return;
    hostPost({ type: 'dragdbl' });
  }, true);
  $('#btnDrawer').onclick = () => $('#drawer').classList.toggle('show');
  $('#drawerClose').onclick = () => $('#drawer').classList.remove('show');
  // 进度条：MV 页拖的是视频进度，其他时候拖音频
  $('#seek').addEventListener('input', e => {
    const m = activeMedia();
    const d = (m && isFinite(m.duration)) ? m.duration : 0;
    $('#curTime').textContent = secStr(d * e.target.value / 1000);
  });
  $('#seek').addEventListener('change', e => {
    const m = activeMedia();
    const d = (m && isFinite(m.duration)) ? m.duration : 0;
    if (!d) return;
    try { m.currentTime = d * e.target.value / 1000; } catch (x) {}
    if (m === audio) updateLyricHighlight();
  });
  // 音量一并落盘：以前每次启动都回到 80%，调过音量的用户每次都要重调
  $('#volume').addEventListener('input', e => {
    audio.volume = Number(e.target.value) / 100;
    library.settings.volume = Number(e.target.value);
    saveLibrary();
  });
  $('#drawerList').addEventListener('click', e => {
    const del = e.target.closest('[data-del]');
    if (del) { e.stopPropagation(); queue.splice(Number(del.dataset.del), 1); if (qIndex >= queue.length) qIndex = queue.length - 1; renderDrawer(); return; }
    const row = e.target.closest('.drawer-row');
    if (row) playSong(queue[Number(row.dataset.i)], queue, Number(row.dataset.i));
  });
  // 「随便听听」按钮已在改版中并入今日推荐大卡（hero 位置被卡片占据），
  // 这里保留逻辑但加存在性判断，避免空引用报错；同时暴露成全局函数供大卡调用。
  const heroPlayHandler = async () => {
    // 走设置里选定的音源（默认三源混合随机），不再固定只取 B 站
    toast('正在挑选音乐…');
    const batch = await fetchRadioBatch();
    let list = batch.list.slice();
    if (list.length < 3) {
      // 当前源没取到就退回页面已有的池子，别让按钮点了没反应
      list = (window._popular || window._rank || []).slice();
      if (!list.length) { toast('曲库还没准备好，稍后再试'); return; }
    }
    // 从列表里随机起点，避免每次都从第一首开始
    const start = Math.floor(Math.random() * Math.min(list.length, 10));
    const rot = list.slice(start).concat(list.slice(0, start));
    playSong(rot[0], rot, 0);
    if ((window._popular || []).length < 5) {
      window._popular = list.slice(0, 20);
      renderSimple($('#popularList'), window._popular, '暂无热门音乐');
    }
    setTimeout(() => toast('随便听听：来自「' + (batch.from || '本地列表') + '」，队列 ' + rot.length + ' 首'), 700);
  };
  const heroBtn = $('#heroPlay');
  if (heroBtn) heroBtn.onclick = heroPlayHandler;
  window.__radioPlay = heroPlayHandler;   // 供「今日推荐」大卡复用
  $('#rankMore').onclick = () => { go('search'); $('#searchInput').value = '音乐'; searchKeyword = '音乐'; doSearch(1); };
  /* 新建歌单：弹输入框让用户起名，建出来就是空歌单，归到「我的歌单」分类。
   * 不带 importedFrom 字段 = 本地歌单，分组时自然落到「我的歌单」。 */
  if ($('#btnNewPlaylist')) $('#btnNewPlaylist').onclick = async () => {
    const name = await askText({
      title: '新建歌单',
      ok: '创建',
      placeholder: '给歌单起个名字，例如：通勤循环',
      value: ''
    });
    if (!name) return;
    const pl = {
      id: 'pl-' + Date.now(),
      name: name.trim(),
      songs: [],
      at: Date.now()
    };
    library.playlists.unshift(pl);
    saveLibrary();
    renderPlaylists();
    toast('已新建歌单「' + pl.name + '」，右键可删除或重命名');
    // 新建后自动展开「我的歌单」分组，让用户看到刚建的那个
    library.settings.plCollapsed = library.settings.plCollapsed || {};
    library.settings.plCollapsed.local = false;
    saveLibrary();
    renderPlaylists();
  };
  // 一键导入网易云 / QQ 音乐歌单
  if ($('#btnImportNc')) $('#btnImportNc').onclick = () => openImport('nc');
  if ($('#btnImportQq')) $('#btnImportQq').onclick = () => openImport('qq');
  if ($('#importClose')) $('#importClose').onclick = () => $('#importModal').classList.remove('show');
  if ($('#importDo')) $('#importDo').onclick = doImport;
  // 全选 / 取消全选
  if ($('#importAll')) {
    $('#importAll').onchange = e => {
      const on = e.target.checked;
      importPicked = new Set();
      $$('#importList .import-row').forEach(row => {
        row.classList.toggle('on', on);
        if (on) importPicked.add(row.dataset.id);
      });
      syncImportSel();
    };
  }
  if ($('#importModal')) $('#importModal').onclick = e => {
    if (e.target.id === 'importModal') $('#importModal').classList.remove('show');
  };
  // 歌单管理 / 批量管理
  $('#btnPlManage').onclick = () => setPlManage(!plManage);
  $('#plBulkDone').onclick = () => setPlManage(false);
  $('#plSelAll').onchange = e => {
    plSel.clear();
    if (e.target.checked) (library.playlists || []).forEach(p => plSel.add(p.id));
    renderPlaylists();
  };
  $('#plBulkDel').onclick = () => {
    if (!plSel.size) { toast('先勾选要删除的歌单'); return; }
    deletePlaylists(Array.from(plSel));
  };
  $('#plBulkMerge').onclick = () => mergeSelectedPlaylists();
  $('#btnLogin').onclick = () => openLogin();
  $('#settingLoginBtn').onclick = async () => {
    if ((await api('/api/status')).logged) { await api('/api/logout'); syncLoginUI(); toast('已退出 B站登录'); }
    else openLogin('bili');
  };
  $('#ncSettingLoginBtn').onclick = async () => {
    if ((await api('/api/nc/status')).logged) { await api('/api/nc/logout'); syncLoginUI(); toast('已退出网易云登录'); }
    else openLogin('netease');
  };
  if ($('#qqSettingLoginBtn')) $('#qqSettingLoginBtn').onclick = async () => {
    if ((await api('/api/qq/status')).logged) { await api('/api/qq/logout'); syncLoginUI(); toast('已退出 QQ 音乐登录'); if (view === 'qq-fav') loadQqFolders(); }
    else openLogin('qq');
  };
  $$('#sourceSeg button').forEach(b => b.onclick = () => switchSource(b.dataset.v));
  $('#modalClose').onclick = closeLogin;
  $('#qrRefresh').onclick = refreshQR;
  if ($('#btnBrowserLogin')) $('#btnBrowserLogin').onclick = neteaseBrowserLogin;
  if ($('#btnPasteToggle')) $('#btnPasteToggle').onclick = () => {
    const box = $('#pasteBox');
    box.style.display = box.style.display === 'none' ? 'block' : 'none';
  };
  if ($('#btnPasteSave')) $('#btnPasteSave').onclick = () => (loginPlatform === 'qq' ? qqPasteCookie() : neteasePasteCookie());
  $('#loginModal').addEventListener('click', e => { if (e.target.id === 'loginModal') closeLogin(); });
  $('#settingQuality').onchange = e => { library.settings.quality = e.target.value === 'exhigh' || e.target.value === 'lossless' || e.target.value === 'higher' ? e.target.value : Number(e.target.value); saveLibrary(); toast('音质设置已保存，下次播放生效'); };
  (function bindRadioSource() {
    const boxes = $$('#radioSourceGroup input[type=checkbox]');
    if (!boxes.length) return;
    boxes.forEach(cb => {
      cb.onchange = () => {
        let picked = boxes.filter(x => x.checked).map(x => x.value);
        // 至少留一个：一个都不勾时，把刚取消的那个自动勾回来并提示
        if (!picked.length) {
          cb.checked = true;
          toast('至少要保留一个音源');
          return;
        }
        library.settings.radioSource = picked;
        saveLibrary();
        const names = picked.map(k => (RADIO_SOURCES[k] || {}).name).filter(Boolean);
        const sub = $('#radioSrcSub');
        if (sub) sub.textContent = picked.length === 3
          ? '三源全选；推荐会在三个平台之间轮流取歌'
          : ('只用「' + names.join(' / ') + '」取歌');
        toast('推荐音源：' + names.join(' / '));
      };
    });
  })();
  (function bindDesktopLyric() {
    const btn = $('#settingDesktopLyric');
    if (!btn) return;
    btn.onclick = () => {
      // 在普通浏览器里没有外壳，桌面歌词不可用
      if (!hasWebView()) { toast('桌面歌词需要在应用里使用'); return; }
      setDesktopLyric(!desktopLyricOn);
    };

    // 底部播放栏的「词」按钮（和 QQ 音乐一致，随手开关）
    const barBtn = $('#btnDesktopLyric');
    if (barBtn) {
      barBtn.onclick = () => {
        if (!hasWebView()) { toast('桌面歌词需要在应用里使用'); return; }
        setDesktopLyric(!desktopLyricOn);
      };
    }

    const saveDl = patch => {
      library.settings.desktopLyric = Object.assign(dlStyle(), patch);
      saveLibrary();
      if (desktopLyricOn) pushDlStyle();
    };

    const fs = $('#dlFontSize'), fsVal = $('#dlFontSizeVal');
    const op = $('#dlOpacity'), opVal = $('#dlOpacityVal');
    const ln = $('#dlLines'), lk = $('#dlLock');

    // 关闭行为：每次询问 / 最小化到托盘 / 直接退出
    const ca = $('#closeAction');
    if (ca) {
      ca.value = library.settings.closeAction || 'ask';
      ca.onchange = e => {
        library.settings.closeAction = e.target.value;
        // 选了具体行为就同时标记"不再提醒"，否则设置这项就没意义了
        library.settings.closeDontAsk = e.target.value !== 'ask';
        saveLibrary();
        // 同时立刻推给外壳，避免关窗口时防抖还没写盘
        postToShell({ type: 'closePref', action: e.target.value, dontAsk: e.target.value !== 'ask' });
        const sub = $('#closeActionSub');
        if (sub) sub.textContent = e.target.value === 'ask' ? '每次关闭都会询问'
          : (e.target.value === 'tray' ? '关闭时收进系统托盘，继续放歌' : '关闭时直接退出程序');
      };
      const sub = $('#closeActionSub');
      const v = ca.value;
      if (sub) sub.textContent = v === 'ask' ? '每次关闭都会询问'
        : (v === 'tray' ? '关闭时收进系统托盘，继续放歌' : '关闭时直接退出程序');
    }

    if (fs) {
      fs.value = String(dlStyle().fontSize);
      if (fsVal) fsVal.textContent = fs.value;
      fs.oninput = e => {
        if (fsVal) fsVal.textContent = e.target.value;
        saveDl({ fontSize: Number(e.target.value) });   // 拖动实时生效
      };
    }
    if (op) {
      op.value = String(Math.round(dlStyle().opacity * 100));
      if (opVal) opVal.textContent = op.value + '%';
      op.oninput = e => {
        if (opVal) opVal.textContent = e.target.value + '%';
        saveDl({ opacity: Number(e.target.value) / 100 });
      };
    }
    // 两种颜色：歌词本身 + 播放进度
    const tc = $('#dlTextColor'), tcVal = $('#dlTextColorVal');
    const lc = $('#dlLitColor'), lcVal = $('#dlLitColorVal');
    if (tc) {
      tc.value = dlStyle().textColor;
      if (tcVal) tcVal.textContent = tc.value.toUpperCase();
      tc.oninput = e => {
        const v = e.target.value.toUpperCase();
        if (tcVal) tcVal.textContent = v;
        saveDl({ textColor: v });
      };
    }
    if (lc) {
      lc.value = dlStyle().litColor;
      if (lcVal) lcVal.textContent = lc.value.toUpperCase();
      lc.oninput = e => {
        const v = e.target.value.toUpperCase();
        if (lcVal) lcVal.textContent = v;
        saveDl({ litColor: v });
      };
    }
    if (ln) {
      ln.value = dlStyle().twoLines ? '2' : '1';
      ln.onchange = e => saveDl({ twoLines: e.target.value === '2' });
    }
    if (lk) {
      lk.checked = dlStyle().locked;
      lk.onchange = e => {
        saveDl({ locked: e.target.checked });
        if (desktopLyricOn) toast(e.target.checked ? '歌词已锁定，鼠标可穿透' : '歌词已解锁，可拖动');
      };
    }
  })();
  $('#eqEnable').onchange = e => { library.settings.eqEnabled = e.target.checked; saveLibrary(); if (e.target.checked) initAudioEq(); eqEnabled = e.target.checked; applyEq(); };

  // 音量统一开关：默认开启（关闭后增益节点恒为 1，等于不处理）
  const loudSw = $('#loudNormalize');
  if (loudSw) {
    const on = library.settings.loudnessNormalize !== false;
    loudSw.checked = on;
    loudSw.onchange = e => {
      library.settings.loudnessNormalize = e.target.checked;
      saveLibrary();
      if (e.target.checked) {
        if (!audioCtx) { try { initAudioEq(); } catch (err) {} }
        applyLoudGain(current);
        toast('已开启音量统一');
      } else {
        if (loudGainNode) { try { loudGainNode.gain.value = 1; } catch (err) {} }
        toast('已关闭音量统一');
      }
      const sub = $('#loudSub');
      if (sub) sub.textContent = e.target.checked
        ? '拉平不同音源的音量差异；每首歌首次播放会采样一次，之后直接应用'
        : '已关闭，各音源按原始音量播放';
    };
  }
  $('#eqReset').onclick = () => { library.settings.eqGains = EQ_PRESETS['原声'].slice(); library.settings.eqPreset = '原声'; saveLibrary(); renderEq(); };
  $('#eqBands').addEventListener('input', e => {
    const b = e.target.closest('[data-eq]'); if (!b) return;
    const gains = (library.settings.eqGains || EQ_PRESETS['原声']).slice();
    gains[Number(b.dataset.eq)] = Number(b.value);
    library.settings.eqGains = gains; library.settings.eqPreset = '';
    b.nextElementSibling.textContent = (b.value > 0 ? '+' : '') + b.value + 'dB';
    saveLibrary(); applyEq();
  });
  document.addEventListener('keydown', e => {
    if (e.target.tagName === 'INPUT') return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    if (e.code === 'ArrowRight' && e.altKey) next(true);
    if (e.code === 'ArrowLeft' && e.altKey) prev();
  });
}

/* 启动预选：从三源随便挑一首歌放进播放条，但不播放。
 * 只设置 current 并刷新 UI；audio 不 load、不 play，所以不会出声、也不会消耗流量。 */
let _startupPicked = false;
async function pickStartupSong() {
  if (_startupPicked || current) return;   // 已有当前歌曲就别覆盖
  _startupPicked = true;

  const pool = [];
  // 三个源各拿一小批候选，任一成功即可
  const tryPush = (r, key) => {
    const list = (r && (r.list || r.songs)) || [];
    list.slice(0, 12).forEach(x => { if (x && x.id && x.title) pool.push(x); });
  };
  const [qq, nc, bili] = await Promise.all([
    fetchSafe(() => api('/api/qq/toplist?id=26')),
    fetchSafe(() => api('/api/nc/recommend')),
    fetchSafe(() => api('/api/recommend'))
  ]);
  tryPush(qq);
  tryPush(nc);
  if (bili) { tryPush({ list: bili.popular || bili.rank || [] }); }

  if (!pool.length) return;
  const pick = pool[Math.floor(Math.random() * pool.length)];
  if (!pick || !pick.id) return;

  // 关键：只记到 presetSong 并刷新播放条，绝不碰 current / queue / audio，
  // 否则会触发播放流程把歌真的放出来（用户要求"只展示不播放"）。
  presetSong = pick;
  presetPool = pool.slice();
  renderPresetBar();
}

/* 把待播歌曲画到播放条上（不播放） */
function renderPresetBar() {
  const s = presetSong;
  if (!s) return;
  $('#pTitle').textContent = s.title || '-';
  $('#pArtist').textContent = s.author || '-';
  $('#pCover').style.backgroundImage = s.pic ? 'url("' + pic(s.pic) + '")' : '';
  const ld = $('#lyricTitle'); if (ld) ld.textContent = s.title || '-';
  const la = $('#lyricArtist'); if (la) la.textContent = s.author || '-';
}

/* 今日推荐横排的左右翻页按钮（替代底部那根滚动条）
   行为对齐常见音乐客户端：鼠标进入这一行才浮出，一次翻一屏，到头自动收起。 */
function initDrNav() {
  const wrap = $('#dailyRecWrap'), row = $('#dailyRecCards');
  const prev = $('#drNavPrev'), next = $('#drNavNext');
  if (!wrap || !row || !prev || !next) return;

  // 一屏宽度：减去一点重叠，让用户能看出"还有下一张"
  const pageStep = () => Math.max(220, row.clientWidth - 56);

  const sync = () => {
    const max = row.scrollWidth - row.clientWidth;
    const atStart = row.scrollLeft <= 2;
    const atEnd = max <= 2 || row.scrollLeft >= max - 2;
    prev.classList.toggle('is-off', atStart);
    next.classList.toggle('is-off', atEnd);
    // 内容不够一屏时两个按钮都不出现
    wrap.classList.toggle('dr-nav-none', max <= 2);
  };

  prev.onclick = e => { e.stopPropagation(); row.scrollBy({ left: -pageStep(), behavior: 'smooth' }); };
  next.onclick = e => { e.stopPropagation(); row.scrollBy({ left: pageStep(), behavior: 'smooth' }); };

  row.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('resize', sync);
  // 卡片是异步渲染的，尺寸变了要重新判断一次"到没到头"
  if (window.ResizeObserver) new ResizeObserver(sync).observe(row);
  window.__drNavSync = sync;
  sync();
}

async function init() {
  const lib = await api('/api/library');
  library = Object.assign(library, lib || {});
  library.settings = Object.assign({ theme: 'dark', quality: 80, radioSource: ['qq', 'nc', 'bili'], eqGains: EQ_PRESETS['原声'].slice(), eqEnabled: false }, library.settings || {});
  if (!Array.isArray(library.settings.eqGains)) library.settings.eqGains = EQ_PRESETS['原声'].slice();
  ['favorites', 'history', 'playlists', 'searchHistory'].forEach(k => { if (!Array.isArray(library[k])) library[k] = []; });
  // 老数据兜底：早期版本存的歌单可能没有 id，导致"移出歌单/重命名/删除"全部失效。
  // 启动时统一补一个稳定 id，并按 name+at 去重修复。
  (function fixPlaylistIds() {
    let dirty = false;
    (library.playlists || []).forEach((p, i) => {
      if (!p) return;
      if (!p.id) { p.id = 'pl-fix-' + (p.at || Date.now()) + '-' + i; dirty = true; }
      if (!Array.isArray(p.songs)) { p.songs = []; dirty = true; }
    });
    if (dirty) saveLibrary();
  })();
  applyTheme();
  // 音量恢复：设置里存的是 0-100，缺省 80
  const vol = Number(library.settings.volume);
  const volPct = Number.isFinite(vol) && vol >= 0 && vol <= 100 ? vol : 80;
  audio.volume = volPct / 100;
  { const ve = $('#volume'); if (ve) ve.value = volPct; }
  applyMode(library.settings.playMode || 0, false);   // 恢复上次的播放模式（随机/单曲循环）
  viewStack = ['discover']; viewPos = 0;
  bind(); syncLoginUI(); loadDiscover();
  initDrNav();   // 今日推荐横排的左右翻页按钮

  // 每日推荐：查看全部 / 收起
  const rdAll = $('#dailyRecAll');
  if (rdAll) {
    rdAll.onclick = () => {
      const full = $('#dailyRecFull');
      if (!full) return;
      const open = full.style.display !== 'none';
      full.style.display = open ? 'none' : '';
      rdAll.textContent = open ? '查看全部 ›' : '收起 ‹';
      if (!open) full.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  }
  const rdFold = $('#dailyRecFold');
  if (rdFold) {
    rdFold.onclick = () => {
      const full = $('#dailyRecFull');
      if (full) full.style.display = 'none';
      const a = $('#dailyRecAll');
      if (a) a.textContent = '查看全部 ›';
    };
  }

  // 每日推荐：换一批 / 播放全部
  const rdShuffle = $('#dailyRecShuffle');
  if (rdShuffle) {
    rdShuffle.onclick = async () => {
      // 队列里备好了就直接切，不闪「生成中…」，这是预生成的全部意义
      const ready = recBatches.length > 0;
      if (!ready) { rdShuffle.disabled = true; rdShuffle.textContent = '生成中…'; }
      try {
        _knownCache = null;              // 重建前先让已知库失效
        const rec = await nextRecBatch(); // 优先取预生成的批次
        library.dailyRec = rec;           // 切过去的那批才是「今天看到的」，重启后要还原它
        saveLibrary();
        renderDailyRec(rec);              // 必须重绘，否则界面还是旧数据
        toast('今日推荐换好了');
      } catch (e) { toast('换一批失败：' + (e.message || '')); }
      finally { rdShuffle.disabled = false; rdShuffle.textContent = '换一批'; }
    };
  }
  const rdPlay = $('#dailyRecPlayAll');
  if (rdPlay) {
    rdPlay.onclick = () => {
      const list = window._dailyRecList || [];
      if (!list.length) { toast('还没有推荐歌曲'); return; }
      playSong(list[0], list, 0);
      toast('播放今日推荐 ' + list.length + ' 首');
    };
  }
  // 恢复上次的桌面歌词开关（用户关掉软件前是开着的，下次启动就自动开）
  if (dlStyle().enabled) {
    setTimeout(() => { try { setDesktopLyric(true); } catch (e) {} }, 600);
  }
  // 启动时随便挑一首填进播放条（只展示不播放）：三个源各取一批，随机选一首，
  // 这样一打开就有歌可点，不用先去找。失败就算了，不影响启动。
  pickStartupSong().catch(() => {});
  initUpdateUI().catch(() => {});   // 版本显示 / 更新检查入口（不阻塞启动）
  // 登录态兜底同步：窗口重新获得焦点、以及每 12 秒回读一次，保证账号状态不会停在旧值
  window.addEventListener('focus', () => syncLoginUI().catch(() => {}));
  setInterval(() => { if (!altBusy && !document.hidden) syncLoginUI().catch(() => {}); }, 12000);
  // 响度归一化也需要音频图，所以播放时无条件建图（EQ 关闭时只是滤波器增益为 0）
  audio.addEventListener('play', () => { if (!audioCtx) { try { initAudioEq(); } catch (e) {} } });
}
init();
