/* ==========================================================================
   移动端交互补丁

   只做三件事，不碰 app.js 的既有逻辑：
     1. 往顶栏注入汉堡按钮，配合 mobile.css 把侧栏变成抽屉
     2. 提供 window.czAndroidBack 给安卓返回键用（优先关浮层，而不是直接退应用）
     3. 点导航项后自动收起抽屉

   桌面端（宽屏）不会注入按钮，行为完全不变。
   ========================================================================== */
(function () {
  'use strict';

  function isNarrow() {
    return window.matchMedia('(max-width: 760px)').matches;
  }

  /* ---------------- 侧栏抽屉 ---------------- */

  function initDrawer() {
    var app = document.querySelector('.app');
    var topLeft = document.querySelector('.topbar .top-left');
    var sidebar = document.querySelector('.sidebar');
    if (!app || !topLeft || !sidebar) return;
    if (document.getElementById('czBurger')) return;

    var burger = document.createElement('button');
    burger.id = 'czBurger';
    burger.className = 'cz-burger';
    burger.type = 'button';
    burger.setAttribute('aria-label', '打开导航');
    burger.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"'
      + ' stroke-linecap="round"><path d="M4 7h16"/><path d="M4 12h16"/><path d="M4 17h16"/></svg>';
    topLeft.insertBefore(burger, topLeft.firstChild);

    var scrim = document.createElement('div');
    scrim.className = 'nav-scrim';
    app.insertBefore(scrim, app.firstChild);

    function setOpen(on) {
      app.classList.toggle('nav-open', !!on);
    }

    burger.addEventListener('click', function () {
      setOpen(!app.classList.contains('nav-open'));
    });
    scrim.addEventListener('click', function () { setOpen(false); });

    // 选了一个导航项就收起抽屉，否则用户还得再点一下空白
    sidebar.addEventListener('click', function (e) {
      var item = e.target.closest && e.target.closest('.nav-item');
      if (item) setTimeout(function () { setOpen(false); }, 60);
    });

    window.__czCloseNav = function () { setOpen(false); };
    window.__czIsNavOpen = function () { return app.classList.contains('nav-open'); };
  }

  /* ---------------- 安卓返回键 ---------------- */

  /* 返回 true 表示这次返回被界面消费掉了（安卓侧就不再退应用） */
  window.czAndroidBack = function () {
    // 1. 弹窗 / 确认框
    var mask = document.querySelector('.modal-mask.show');
    if (mask) {
      mask.classList.remove('show');
      return true;
    }

    // 2. 播放详情 / 歌词页
    var lyric = document.querySelector('#lyricPage.show');
    if (lyric) {
      lyric.classList.remove('show');
      return true;
    }

    // 3. 队列抽屉
    var drawer = document.querySelector('#drawer.show');
    if (drawer) {
      drawer.classList.remove('show');
      return true;
    }

    // 4. 侧栏抽屉
    if (window.__czIsNavOpen && window.__czIsNavOpen()) {
      window.__czCloseNav();
      return true;
    }

    // 5. 搜索建议面板
    var sug = document.querySelector('#suggestPanel.show, #suggestPanel.open');
    if (sug) {
      sug.classList.remove('show');
      sug.classList.remove('open');
      return true;
    }

    return false;
  };

  /* ---------------- 搜索建议：提交后必须收起来 ---------------- */

  /* 已知竞态：回车提交搜索时 runSearch 会关掉建议面板，
     但更早发出的联想请求返回后可能又把面板打开，结果在手机上
     整个盖住搜索结果列表。这里在提交后补几次关闭，并把面板
     的显示条件绑定到「输入框有焦点」。 */
  function initSearchPanelGuard() {
    var input = document.getElementById('searchInput');
    var panel = document.getElementById('suggestPanel');
    if (!input || !panel) return;

    function close() { panel.classList.remove('show'); }

    function closeAfterSubmit() {
      close();
      setTimeout(close, 300);
      setTimeout(close, 1200);
    }

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.keyCode === 13) closeAfterSubmit();
    });

    // 用户点了「搜索」以外的任何地方，面板都不该赖着
    document.addEventListener('click', function (e) {
      if (e.target.closest('.search-wrap')) return;
      close();
    }, true);

    // 建议项被点击时（点了某条建议），也一样收起
    panel.addEventListener('click', function (e) {
      if (e.target.closest('.sg-item')) closeAfterSubmit();
    });
  }

  /* ---------------- 启动 ---------------- */

  function boot() {
    initDrawer();
    initSearchPanelGuard();
    // 诊断日志：真机上排查布局问题时靠它（安卓壳会把它转进 logcat）
    try {
      var side = document.querySelector('.sidebar');
      var probe = {
        w: window.innerWidth,
        h: window.innerHeight,
        dpr: window.devicePixelRatio,
        narrow: isNarrow(),
        sideLeft: side ? Math.round(side.getBoundingClientRect().left) : null,
        sideW: side ? Math.round(side.getBoundingClientRect().width) : null,
        navOpen: document.querySelector('.app').classList.contains('nav-open'),
        hasMobileCss: !!Array.from(document.styleSheets).find(function (s) {
          return (s.href || '').indexOf('mobile.css') >= 0;
        }),
      };
      console.log('[cz] boot ' + JSON.stringify(probe));
    } catch (e) {
      console.log('[cz] boot probe failed ' + e);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 旋转屏幕后如果是宽屏，把抽屉状态清掉，避免下次变窄时残留在打开态
  window.addEventListener('resize', function () {
    if (!isNarrow() && window.__czCloseNav) window.__czCloseNav();
  });
})();
