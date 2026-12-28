'use strict';

// 某些环境会注入 ELECTRON_RUN_AS_NODE=1，它会让 Electron 退化成纯 Node，必须清掉
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const { app, BrowserWindow, Menu, shell, nativeTheme, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('./store').Store;
const { CoreManager } = require('./core/manager');
const { registerIpc, publicState, nodeList, regionSummary, updateDueSubscriptions } = require('./ipc');
const { setSystemProxy, releaseSystemProxy, syncSystemProxy, setProxyPortResolver } = require('./net/system-proxy');
const { createCrashGuard } = require('./core/crash-guard');
const { sleep } = require('./util');
const { TrayManager } = require('./tray');
const autostart = require('./autostart');
const i18n = require('./i18n');
const { notify, configure: configureNotify } = require('./notify');
const { UpdateChecker } = require('./update');

const isDev = process.env.WALLNUT_DEV === '1';
const isSmoke = process.env.WALLNUT_SMOKE === '1';
const smokeOut = process.env.WALLNUT_SMOKE_OUT || path.join(process.cwd(), 'shot.png');
app.setName('Wallnut');

// 绿色便携模式：所有应用数据、Chromium 缓存、日志和临时文件均留在程序目录。
const portableRoot = process.resourcesPath ? path.dirname(process.resourcesPath) : '';
const isPortable = process.env.WALLNUT_PORTABLE === '1' || !!(portableRoot && fs.existsSync(path.join(portableRoot, 'portable.flag')));
if (isPortable) {
  const data = path.join(portableRoot, 'data');
  const temp = path.join(portableRoot, 'temp');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(temp, { recursive: true });
  process.env.WALLNUT_PORTABLE = '1';
  process.env.WALLNUT_DATA = data;
  process.env.TEMP = temp;
  process.env.TMP = temp;
  app.setPath('userData', data);
  app.setPath('sessionData', data);
  app.setPath('temp', temp);
  app.setPath('logs', path.join(data, 'logs'));
  app.setPath('crashDumps', path.join(data, 'crash-dumps'));
}

// 便携版使用独立 AUMID，避免沿用 Electron/旧快捷方式的任务栏图标缓存。
app.setAppUserModelId(isPortable ? 'Wallnut' : 'com.wallnut.app');


const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  main();
}

let win = null;
let store = null;
let core = null;
let rewrite = null;
let ca = null;
let ipcBridge = null;
let subTimer = null;
let quitting = false;
let onCoreCrash = null;
let trayMgr = null;
let updater = null;
let notifiedHidden = false;
const hiddenLaunch = process.argv.includes('--hidden');

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function showWindow() {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isMinimized()) win.restore();
  win.setSkipTaskbar(false);
  win.show();
  win.focus();
}

function createWindow() {
  const boundsFile = path.join(require('./paths').dataDir(), 'window.json');
  let bounds = { width: 1240, height: 820 };
  try {
    if (fs.existsSync(boundsFile)) bounds = { ...bounds, ...JSON.parse(fs.readFileSync(boundsFile, 'utf8')) };
  } catch (_) {}

  win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    skipTaskbar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1C1C1E' : '#F2F2F7',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'resources', 'icon.ico'),
    title: 'Wallnut',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      offscreen: isSmoke
    }
  });

  Menu.setApplicationMenu(null);

  // 渲染层日志回显到主进程 stdout（离屏冒烟 / 开发时排查 import 与运行期错误）
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    console.log(`[renderer:${level}] ${message} (${sourceId}:${line})`);
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.log('[renderer] did-fail-load', code, desc, url);
  });
  win.webContents.on('preload-error', (_e, p, err) => {
    console.log('[preload] error', p, err && err.message);
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  let firstFrameReady = false;
  let domReady = false;
  const revealWindow = () => {
    if (!firstFrameReady || !domReady || isSmoke || hiddenLaunch) return;
    win.setSkipTaskbar(false);
    win.show();
    if (isDev) win.webContents.openDevTools({ mode: 'detach' });
  };
  win.webContents.once('did-finish-load', () => { domReady = true; revealWindow(); });

  win.once('ready-to-show', () => {
    firstFrameReady = true;
    if (isSmoke) {
      // 离屏冒烟：等首页数据就位后截图并退出，便于无人值守验证 UI
      setTimeout(async () => {
        try {
          const evalJs = (code, ms = 4000) => Promise.race([
            win.webContents.executeJavaScript(code).catch((e) => 'EVALFAIL ' + e.message),
            new Promise((r) => setTimeout(() => r('TIMEOUT'), ms))
          ]);
          const pages = (process.env.WALLNUT_SMOKE_PAGES || '').split(',').filter(Boolean);
          for (const pg of pages) {
            await win.webContents.executeJavaScript(`window.__wallnutDebug && window.__wallnutDebug.setPage('${pg}')`).catch(() => {});
            await sleep(900);
            const info = await win.webContents.executeJavaScript('JSON.stringify({errs: (window.__errs||[]).slice(-5), len: (document.getElementById("root")||{innerHTML:""}).innerHTML.length, txt: ((document.querySelector(".content")||{}).innerText||"").slice(0,600)})').catch((e) => 'evalfail ' + e.message);
            console.log('[page]', pg, info);
            const shotDir = process.env.WALLNUT_SMOKE_SHOTS;
            if (shotDir) {
              try {
                const img = await win.webContents.capturePage();
                fs.writeFileSync(path.join(shotDir, pg + '.png'), img.toPNG());
              } catch (_) {}
            }
          }
          if (process.env.WALLNUT_SMOKE_TEST) {
            console.log('[test-start]', await evalJs(`window.wallnut.invoke('test:start',{scope:'region',regionId:'hk',names:['香港 01 · HKT','香港 02 · HKT','香港 03 · IPLC'],url:'http://127.0.0.1:1/204',timeout:1500,concurrency:3}).then(r=>JSON.stringify({ok:r.ok,error:r.error})).catch(e=>'ERR '+e.message)`, 3000));
            await sleep(7000);
            console.log('[test-state]', await evalJs(`JSON.stringify({running:window.__wallnutDebug.S.test&&window.__wallnutDebug.S.test.running,done:window.__wallnutDebug.S.test&&window.__wallnutDebug.S.test.done,results:((window.__wallnutDebug.S.test&&window.__wallnutDebug.S.test.results)||[]).map(r=>r.name+':'+(r.ok?r.delay:r.error))})`, 4000));
            console.log('[region-best]', await evalJs(`JSON.stringify(window.__wallnutDebug.S.regions.filter(r=>r.id==='hk').map(r=>({best:r.best,count:r.count})))`, 3000));
          }
          if (process.env.WALLNUT_SMOKE_TABS) {
            const clickTab = async (pageId, label) => {
              await evalJs(`window.__wallnutDebug.setPage('${pageId}')`, 2000);
              await sleep(700);
              const clicked = await evalJs(`(function(){const b=[...document.querySelectorAll('.seg button')].find(x=>x.textContent.indexOf('${label}')>=0); if(!b) return 'NO_SEG'; b.click(); return 'CLICKED';})()`, 2500);
              await sleep(900);
              const text = await evalJs(`((document.querySelector('.content')||{}).innerText||'').split(String.fromCharCode(10)).join(' | ').slice(0,260)`, 2500);
              console.log(`[tab ${pageId}->${label}]`, clicked, text);
              const img = await win.webContents.capturePage();
              fs.writeFileSync(path.join(process.env.WALLNUT_SMOKE_SHOTS || '.', `${pageId}-tab.png`), img.toPNG());
            };
            await clickTab('nodes', '订阅与本地节点');
            await clickTab('groups', '地区测速');
          }
          if (process.env.WALLNUT_SMOKE_CONN) {
            const mock = JSON.stringify([
              { id: 'c1', metadata: { host: 'example.com', destinationPort: 443, type: 'HTTPS', network: 'tcp' }, chains: ['主策略', '香港', '香港 01'], upload: 1024, download: 8192, start: new Date().toISOString(), rule: 'GEOIP', rulePayload: 'CN' },
              { id: 'c2', metadata: { host: '192.168.31.1', destinationPort: 80, type: 'HTTP', network: 'tcp' }, chains: ['DIRECT'], upload: 12, download: 64, start: new Date().toISOString(), rule: 'IP-CIDR', rulePayload: '192.168.0.0/16' }
            ]);
            await evalJs(`window.__wallnutDebug.set({ runtime: Object.assign({}, window.__wallnutDebug.S.runtime, { connections: ${mock} }) })`, 3000);
            await evalJs(`window.__wallnutDebug.setPage('activity')`, 2000); await sleep(300);
            console.log('[conn policy]', await evalJs(`JSON.stringify({headers:[...document.querySelectorAll('.conn-head span')].map(x=>x.innerText),policies:[...document.querySelectorAll('.conn-policy')].map(x=>x.innerText),rows:document.querySelectorAll('.conn-row').length})`, 3000));
          }
          if (process.env.WALLNUT_SMOKE_MODES) {
            await evalJs(`window.__wallnutDebug.setPage('home')`, 2000); await sleep(350);
            const readModes = () => evalJs(`JSON.stringify({colors:[...document.querySelectorAll('.mode .mode-lines path')].map(p=>p.getAttribute('stroke')),tiles:[...document.querySelectorAll('.tiles .tile')].map(t=>t.innerText.split(String.fromCharCode(10))[0])})`, 2500);
            console.log('[mode rule]', await readModes());
            await evalJs(`window.wallnut.invoke('app:settings:save',{mode:'global'})`, 5000); await sleep(250);
            console.log('[mode global]', await readModes());
            await evalJs(`window.wallnut.invoke('app:settings:save',{mode:'direct'})`, 5000); await sleep(250);
            console.log('[mode direct]', await readModes());
            await evalJs(`window.wallnut.invoke('app:settings:save',{mode:'rule'})`, 5000);
          }
          if (process.env.WALLNUT_SMOKE_REWRITE) {
            const rule = { id: 'rw-smoke', type: 'reject', pattern: '^http://wallnut\.test/ad', action: '204', enabled: true };
            console.log('[rewrite save]', await evalJs(`window.wallnut.invoke('rewrite:save', { rule: ${JSON.stringify(rule)} })`, 5000));
            console.log('[rewrite enable]', await evalJs(`window.wallnut.invoke('app:settings:save', { rewriteEnabled: true })`, 8000));
            console.log('[rewrite status]', await evalJs(`window.wallnut.invoke('rewrite:status')`, 5000));
            const code = await new Promise((resolve) => {
              const req = require('http').get({ host: '127.0.0.1', port: 8890, path: 'http://wallnut.test/ad', headers: { Host: 'wallnut.test' } }, (res) => { res.resume(); resolve(res.statusCode); });
              req.on('error', () => resolve(0)); req.setTimeout(4000, () => { req.destroy(); resolve(0); });
            });
            console.log('[rewrite real request] status =', code);
            console.log('[rewrite proxy enabled]', JSON.stringify(await require('./net/system-proxy').readProxyState()));
            console.log('[rewrite ca generate]', await evalJs(`window.wallnut.invoke('rewrite:caGenerate')`, 20000));
            console.log('[rewrite cleanup]', await evalJs(`window.wallnut.invoke('rewrite:remove', { id: 'rw-smoke' })`, 5000));
            console.log('[rewrite disable]', await evalJs(`window.wallnut.invoke('app:settings:save', { rewriteEnabled: false })`, 8000));
            console.log('[rewrite proxy disabled]', JSON.stringify(await require('./net/system-proxy').readProxyState()));
          }
          if (process.env.WALLNUT_SMOKE_NAV) {
            await evalJs(`window.__wallnutDebug.setPage('home')`, 2000); await sleep(350);
            const clickMetric = async (i) => evalJs(`(function(){const m=document.querySelectorAll('.metric.clickable')[${i}];if(!m)return 'NO_METRIC';m.click();return 'CLICKED';})()`, 2000);
            console.log('[nav node]', await clickMetric(0));
            await sleep(250);
            console.log('[nav node page]', await evalJs(`window.__wallnutDebug.S.page`, 2000));
            await evalJs(`window.__wallnutDebug.setPage('home')`, 2000); await sleep(250);
            console.log('[nav rules]', await clickMetric(1));
            await sleep(250);
            console.log('[nav rules page]', await evalJs(`window.__wallnutDebug.S.page`, 2000));
            console.log('[icon loaded]', await evalJs(`(function(){const i=document.querySelector('.logo img');return JSON.stringify({found:!!i,complete:i&&i.complete,width:i&&i.naturalWidth});})()`, 2000));
          }
          if (process.env.WALLNUT_SMOKE_TRAY) {
            console.log('[tray status]', await evalJs(`window.wallnut.invoke('app:autostartStatus').then(r=>JSON.stringify(r)).catch(e=>'ERR '+e.message)`, 3000));
            console.log('[notify test]', await evalJs(`window.wallnut.invoke('app:notifyTest').then(r=>JSON.stringify(r)).catch(e=>'ERR '+e.message)`, 3000));
            console.log('[wallnut] smoke mode: skip autostart registry writes');
          }
          if (process.env.WALLNUT_SMOKE_CLOSE) {
            win.close();
            await sleep(400);
            console.log('[close test]', JSON.stringify({ hidden: !win.isVisible(), closeToTray: store.get().settings.closeToTray, alive: true }));
          }
          if (process.env.WALLNUT_SMOKE_DOM) {
            console.log('[dom conn]', await evalJs(`(function(){const c=document.querySelector('.conn');if(!c)return 'NO_CONN';const r=c.querySelector('.ripple');const cs=r?getComputedStyle(r):null;return JSON.stringify({cls:c.className,html:c.outerHTML.slice(0,180),anim:cs?cs.animationName:'none'});})()`, 3000));
          }
          const diag = await win.webContents.executeJavaScript('JSON.stringify({errs: window.__errs||[], rootLen: (document.getElementById("root")||{innerHTML:""}).innerHTML.length, head: (document.getElementById("root")||{innerHTML:""}).innerHTML.slice(0,120)})');
          console.log('[wallnut] renderer diag:', diag);
          const img = await win.webContents.capturePage();
          fs.writeFileSync(smokeOut, img.toPNG());
          console.log('[wallnut] smoke shot ->', smokeOut);
        } catch (err) {
          console.log('[wallnut] smoke capture failed:', err.message);
        }
        try { await core.stop(); } catch (_) {}
        app.exit(0);
      }, Number(process.env.WALLNUT_SMOKE_WAIT || 9000));
      return;
    }
    revealWindow();
  });

  /* 拖动/缩放窗口时 resize/move 每帧都会触发（每秒数十次），
     原来每次都同步 writeFileSync，直接卡住主进程导致窗口拖动掉帧。
     改为 500ms 防抖 + 异步写，退出路径仍会走一次同步兜底。 */
  let boundsTimer = null;
  const saveBounds = () => {
    if (!win || win.isDestroyed()) return;
    if (boundsTimer) return;
    boundsTimer = setTimeout(() => {
      boundsTimer = null;
      if (!win || win.isDestroyed()) return;
      const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
      fs.promises.writeFile(boundsFile, JSON.stringify(b)).catch(() => {});
    }, 500);
  };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  win.on('close', () => {
    if (!boundsTimer) return;
    clearTimeout(boundsTimer);
    boundsTimer = null;
    if (!win || win.isDestroyed()) return;
    try {
      const b = win.getNormalBounds ? win.getNormalBounds() : win.getBounds();
      fs.writeFileSync(boundsFile, JSON.stringify(b));
    } catch (_) {}
  });

  win.on('close', (e) => {
    try {
    if (quitting) return;
    const st = store ? store.get().settings : {};
    const action = st.closeAction || (st.closeToTray === false ? 'quit' : 'tray');
    if (action === 'tray' && trayMgr) {
      e.preventDefault();
      win.hide();
      if (!notifiedHidden) {
        notifiedHidden = true;
        notify({ title: 'Wallnut 仍在后台运行', body: '窗口已隐藏；右键托盘图标可切换节点、模式或退出。' });
      }
      return;
    }
    if (action === 'taskbar') {
      e.preventDefault();
      win.minimize();
      return;
    }
    } catch (err) {
      console.error('[wallnut] close handler failed:', err && (err.stack || err.message));
      try { e.preventDefault(); win.hide(); } catch (_) {}
    }
  });
  win.on('closed', () => { win = null; });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  return win;
}

async function autoUpdateSubscriptions() {
  if (!ipcBridge) return;
  try {
    const results = await updateDueSubscriptions(store, ipcBridge.applySub, (t) => send('toast', t));
    if (results.length) {
      const failed = results.filter((r) => !r.ok);
      send('toast', { kind: failed.length ? 'error' : 'info', message: `已更新 ${results.length - failed.length}/${results.length} 个订阅` });
      if (failed.length) notify({ title: '订阅更新失败', body: failed.map((f) => `${f.name}：${f.error || '未知错误'}`).slice(0, 3).join(' · ') });
    }
  } catch (err) {
    send('toast', { kind: 'error', message: '自动更新订阅失败：' + err.message });
  }
}

function main() {
  app.on('second-instance', () => showWindow());

  app.whenReady().then(async () => {
    store = new Store();
    store.load();
    i18n.setLanguage(store.get().settings.language || 'zh-CN');
    // 主题
    const ui = store.get().ui || {};
    if (['light', 'dark', 'system'].includes(ui.theme)) nativeTheme.themeSource = ui.theme;

    core = new CoreManager(store);
    // 在代理写入队列里取实际监听端口，拒绝尚未就绪时 IPC 传入的配置回退值。
    setProxyPortResolver(() => {
      if (quitting || !core.snapshot().running) return null;
      const rw = rewrite && rewrite.snapshot();
      return rw && rw.running && store.get().settings.rewriteEnabled ? rw.port : core.controllerCoords().mixedPort;
    });
    const proxyError = (message) => {
      console.error('[wallnut]', message);
      send('toast', { kind: 'error', message });
      notify({ title: 'Wallnut', body: message });
    };
    onCoreCrash = createCrashGuard({
      store, core, releaseSystemProxy,
      onError: (error) => proxyError('系统代理释放失败：' + error),
      onFix: () => {
        try { if (ipcBridge) ipcBridge.broadcastState(); } catch (_) {}
        notify({ title: 'Wallnut 内核异常退出', body: '已恢复原系统代理设置，请打开主界面查看内核日志。' });
        send('toast', { kind: 'warn', message: '内核未恢复，已还原系统代理设置' });
      }
    });
    core.on('status', (st) => {
      send('core', st);
      if (trayMgr) trayMgr.refresh(true);
      if (st.status === 'error' && st.error) {
        notify({ title: 'Wallnut 内核异常', body: st.error });
      } else if (st.running && !global.__wallnutLoggedRunning) {
        global.__wallnutLoggedRunning = true;
      }
      if (isSmoke || quitting) return;
      if (st.running) {
        onCoreCrash.cancel();
        syncSystemProxy().then((r) => {
          if (quitting) return;
          if (!r.ok) proxyError('系统代理端口同步失败：' + r.error);
          if (r.lost) store.update((d) => { d.settings.systemProxy = false; });
        });
      } else if (st.status === 'error' || st.status === 'idle') {
        // restart 也会短暂进入 idle；只在宽限期后仍未恢复时处理。
        onCoreCrash();
      }
    });
    core.on('crash', () => { if (!isSmoke && !quitting) onCoreCrash(); });
    core.on('log', (l) => {
      send('log', l);
      if (l && l.line && l.line.includes('连续崩溃')) {
        notify({ title: 'Wallnut 内核已停止自动重启', body: '连续崩溃超过上限，请打开主界面查看日志。' });
      }
    });
    core.on('meta', (m) => send('toast', { kind: 'meta', message: `配置已重建：${m.nodeCount} 个节点 / ${m.groupCount} 个策略组` }));

    const { RewriteEngine } = require('./rewrite/engine');
    const { CertificateAuthority } = require('./rewrite/ca');
    ca = new CertificateAuthority();
    rewrite = new RewriteEngine({ store, core, ca });
    rewrite.on('hit', () => send('rewrite', { engine: rewrite.snapshot() }));

    // Windows 通知归属：开始菜单快捷方式携带 AppUserModelID，否则通知会显示 Electron。
    if (process.platform === 'win32') {
      try {
        const root = path.join(__dirname, '..');
        const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Wallnut.lnk');
        const ok = shell.writeShortcutLink(link, 'replace', {
          target: process.execPath,
          cwd: root,
          args: app.isPackaged ? '' : `"${root}"`,
          description: 'Wallnut 代理客户端',
          icon: path.join(root, 'resources', 'icon.ico'),
          iconIndex: 0,
          appUserModelId: 'com.wallnut.app'
        });
        console.log('[wallnut] notification shortcut =', ok, link);
      } catch (err) { console.error('[wallnut] notification shortcut failed:', err && err.message); }
    }

    console.log('[wallnut] core =', require('./paths').coreBinary(), 'exists =', fs.existsSync(require('./paths').coreBinary()));
    // 更新检查：先用缓存渲染，窗口出来后再联网（主进程负责直连 / 走本机内核兜底）
    updater = new UpdateChecker({
      store,
      currentVersion: app.getVersion(),
      coreRunning: () => !!(core && core.status === 'running'),
      proxyPort: () => {
        try {
          const p = (core.controllerCoords() || {}).mixedPort;
          return p || store.get().settings.mixedPort;
        } catch (_) { return 0; }
      }
    });
    updater.on('change', (snap) => send('update', snap));
    createWindow();
    ipcBridge = registerIpc({ store, core, rewrite, ca, getWindow: () => win, showWindow, quitApp: requestQuit, trayMgr, updater });
    updater.start();
    // 启动后补一次流量（只请求响应头，不影响订阅更新流程）
    setTimeout(() => { ipcBridge.refreshStaleUsage().catch(() => {}); }, 6000);

    // 系统通知 + 托盘
    configureNotify({
      enabled: () => store.get().settings.notifications !== false,
      icon: path.join(__dirname, '..', 'resources', 'icon.png'),
      tray: () => trayMgr && trayMgr.tray
    });
    trayMgr = new TrayManager({
      store, core, rewrite, getWindow: () => win, showWindow,
      quit: requestQuit
    });
    trayMgr.init();

    // 托盘图标可能被系统折叠，注册快捷键兜底：Ctrl+Alt+Q 随时唤出窗口
    try {
      const ok = globalShortcut.register('Control+Alt+Q', () => showWindow());
      console.log('[wallnut] hotkey Control+Alt+Q =', ok);
    } catch (err) {
      console.error('[wallnut] hotkey failed:', err && err.message);
    }

    if (process.env.WALLNUT_TEST_CLOSE) {
      setTimeout(() => {
        try { win.close(); } catch (err) { console.error('[test] close threw', err && err.message); }
      }, 1200);
      setTimeout(() => {
        console.log('[test] after close: alive=' + (!!win) + ' visible=' + (win && win.isVisible()));
      }, 4200);
      setTimeout(() => app.exit(0), 6000);
    }
    console.log('[wallnut] tray ready, autostart =', JSON.stringify(autostart.status()));

    // Windows 会把新图标折叠进 ^：4 秒后仍无 bounds 就强制重建一次（Explorer 偶发缓存）
    setTimeout(() => {
      try {
        const b = trayMgr.tray && trayMgr.tray.getBounds();
        if (!b || b.width === 0) {
          console.log('[wallnut] tray not pinned by shell, reinit');
          trayMgr.reinit();
        }
      } catch (_) {}
    }, 4000);

    // 开机自启动：启动时校准注册表（离屏冒烟不写系统项）
    if (!isSmoke) {
      try { autostart.sync(store.get().settings.launchAtLogin === true); } catch (_) {}
    }

    store.onChange((state) => {
      try {
        // nodeList 只计算一次：它内部会遍历全部节点并做地区识别，重复调用纯浪费
        const nodes = nodeList(state);
        send('state', { state: publicState(state), nodes, regions: regionSummary(state, nodes) });
      } catch (_) {}
      if (trayMgr) trayMgr.refresh(true);
    });

    // 自动启动内核和重写代理，系统代理始终指向最终生效的入口
    // 离屏 smoke / 自动化验证时绝不碰网络：不拉起内核、不启重写、不动系统代理，
    // 否则测试副本会抢占正式实例的端口、TUN 适配器和系统代理注册表（曾导致主实例内核被顶掉后自动重启）。
    if (isSmoke) console.log('[wallnut] smoke mode: skip core/rewrite/system-proxy side effects');
    if (!isSmoke && store.get().settings.autoStartCore !== false) {
      const r = await core.start();
      if (!r.ok) {
        send('toast', { kind: 'error', message: '内核启动失败：' + (r.error || '未知错误') });
        notify({ title: 'Wallnut 内核启动失败', body: r.error || '请打开主界面查看日志' });
      }
    }
    if (quitting) return;
    if (!isSmoke && store.get().settings.rewriteEnabled) {
      const r = await rewrite.start();
      if (!r.ok) send('toast', { kind: 'error', message: '重写引擎启动失败：' + (r.error || '未知错误') });
    }
    if (quitting) return;
    if (!isSmoke && (store.get().settings.systemProxy || (store.get().settings.rewriteEnabled && rewrite.snapshot().running))) {
      // 启动时不接管已有的外部代理，也不根据配置猜测上次进程的所有权。
      let active = false;
      if (core.snapshot().running) {
        const r = await setSystemProxy(true, { startup: true });
        if (quitting) return;
        active = r.ok && !r.skipped;
        if (!r.ok) proxyError('系统代理启动失败：' + r.error);
        else if (r.skipped) send('toast', { kind: 'warn', message: '已有系统代理，未自动接管' });
      } else {
        send('toast', { kind: 'warn', message: '内核未运行，未自动开启系统代理' });
      }
      if (store.get().settings.systemProxy !== active) store.update((d) => { d.settings.systemProxy = active; });
    }

    // 订阅自动更新巡检
    startSubTimer();
  });

  function startSubTimer() {
    if (ipcBridge && !subTimer && !quitting) {
      subTimer = setInterval(() => { autoUpdateSubscriptions(); }, 10 * 60 * 1000);
    }
  }

  // 仅用户在警告后明确再次选择退出才允许带故障退出；关窗和重入不算确认。
  let warnedUntil = 0;
  let confirmedQuit = false;
  function requestQuit() {
    if (quitting) return;
    confirmedQuit = Date.now() < warnedUntil;
    app.quit();
  }

  app.on('window-all-closed', () => {
    // 关闭窗口即退出（closeToTray 为 true 时窗口只是隐藏）
    if (!quitting && process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', async (e) => {
    // 连续退出也必须拦截，只有首个请求完成清理后才能直接 exit。
    e.preventDefault();
    if (quitting) return;
    quitting = true;
    const confirmed = confirmedQuit;
    confirmedQuit = false;
    if (onCoreCrash) onCoreCrash.cancel();
    if (subTimer) { clearInterval(subTimer); subTimer = null; }
    if (!isSmoke) {
      // quitting 已通过端口解析器阻止新接管。shutdown 会永久锁住代理队列，不能用于可取消的退出。
      let released = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await sleep(300);
        try {
          const r = await releaseSystemProxy();
          if (r.ok) { released = true; break; } // 未持有或已由外部接管也可正常退出
          console.error('[wallnut] 系统代理释放失败：', r.error);
        } catch (err) { console.error('[wallnut] proxy cleanup:', err); }
      }
      if (!released) {
        const serving = (core && core.snapshot().running) || (rewrite && rewrite.snapshot().running);
        if (serving && !confirmed) {
          quitting = false;
          startSubTimer();
          if (onCoreCrash && !core.snapshot().running) onCoreCrash();
          warnedUntil = Date.now() + 60000;
          const message = '系统代理释放失败，已取消退出。请检查系统代理后再退出。1 分钟内再次选择“退出”时，若仍失败将强制退出，可能断网。';
          const notice = notify({ title: 'Wallnut', body: message });
          try {
            if (!notice.ok && (!win || win.isDestroyed())) showWindow();
            const target = win;
            if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) {
              const warn = () => {
                if (quitting || win !== target || target.isDestroyed() || target.webContents.isDestroyed()) return;
                if (!notice.ok) showWindow(); // --hidden 启动时，新建窗口加载后仍可能隐藏
                send('toast', { kind: 'error', message });
              };
              if (target.webContents.isLoading()) target.webContents.once('did-finish-load', warn);
              else warn();
            }
          } catch (err) { console.error('[wallnut] quit warning:', err); }
          return;
        }
        notify({ title: 'Wallnut', body: '系统代理释放失败，即将退出，请手动检查系统代理设置。' });
      } else {
        try {
          if (store && store.get().settings.systemProxy) store.update((d) => { d.settings.systemProxy = false; });
        } catch (err) { console.error('[wallnut] proxy cleanup:', err); }
      }
    }
    try { if (rewrite) await rewrite.stop(); } catch (_) {}
    try { if (core) await core.stop(); } catch (_) {}
    try { trayMgr && trayMgr.destroy(); } catch (_) {}
    try { if (store) store.saveNow(); } finally { app.exit(0); }
  });

  app.on('activate', () => showWindow());
}
