'use strict';

const { execFile } = require('child_process');

function run(cmd, args, timeout = 15000, env = process.env) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true, env }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? (err.code || 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

const BYPASS = '<local>;localhost;127.0.0.1;*.local';
const smoke = process.env.WALLNUT_SMOKE === '1';

// 使用类型化的注册表值；null 表示原先不存在，不能用空字符串代替。
// 参数作为数据传入，不把用户的代理地址或例外列表拼进脚本。
const WININET = `
Add-Type -Name W -Namespace Q -MemberDefinition '[System.Runtime.InteropServices.DllImport("wininet.dll")] public static extern bool InternetSetOption(System.IntPtr h, int o, System.IntPtr b, int l);'
function Refresh-Proxy {
  foreach ($option in 39,37) {
    if (![Q.W]::InternetSetOption([IntPtr]::Zero, $option, [IntPtr]::Zero, 0)) { throw 'WinINet refresh failed' }
  }
}`;
const READ = String.raw`
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Windows\CurrentVersion\Internet Settings', $write)
if (!$key) { throw 'Internet Settings unavailable' }
$types = @{ ProxyEnable = 'DWord'; ProxyServer = 'String'; ProxyOverride = 'String' }
function Read-State {
  $s = @{}
  foreach ($name in $types.Keys) {
    $v = $key.GetValue($name, $null, 'DoNotExpandEnvironmentNames')
    if ($null -ne $v -and $key.GetValueKind($name).ToString() -ne $types[$name]) { throw "Unexpected type: $name" }
    $s[$name] = $v
  }
  return $s
}`;
const WRITE = `
$inputData = ConvertFrom-Json $env:WALLNUT_PROXY_CHANGE
$before = $inputData.before
$after = $inputData.after
$expected = Read-State
if ($expected.ProxyEnable -ne $before.ProxyEnable -or $expected.ProxyServer -cne $before.ProxyServer) {
  # 加载 WinINet 期间外部已切换地址，尚未落笔，直接返回新状态。
  @{ conflict = $true; state = $expected } | ConvertTo-Json -Compress
  return
}
function Assert-State($want) {
  $actual = Read-State
  foreach ($n in $types.Keys) {
    if ($actual[$n] -cne $want.$n) { throw "Proxy changed or verification failed: $n" }
  }
}
function Write-Value($n, $value) {
  if ($null -eq $value) { $key.DeleteValue($n, $false) }
  else { $key.SetValue($n, $value, $types[$n]) }
}
Assert-State $before
$order = @('ProxyServer','ProxyOverride','ProxyEnable')
if (!$after.ProxyEnable) { [array]::Reverse($order) }
$changed = @()
try {
  foreach ($n in $order) {
    if ($expected[$n] -ceq $after.$n) { continue }
    Assert-State $expected
    Write-Value $n $after.$n
    $expected[$n] = $after.$n
    $changed = @($n) + $changed
  }
  Assert-State $after
  Refresh-Proxy
  Assert-State $after
  @{ conflict = $false; state = (Read-State) } | ConvertTo-Json -Compress
} catch {
  # 仅当当前状态仍与自己的部分写入一致时才尝试回滚。
  foreach ($n in $changed) {
    Assert-State $expected
    Write-Value $n $before.$n
    $expected[$n] = $before.$n
  }
  if ($changed.Count) { Assert-State $before; Refresh-Proxy }
  throw
}`;

async function powershell(script, change) {
  const ps = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
${script}
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
  const env = change ? { ...process.env, WALLNUT_PROXY_CHANGE: JSON.stringify(change) } : process.env;
  const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], 20000, env);
  if (!r.ok) throw new Error(r.stderr.trim().slice(0, 300) || '系统代理注册表操作失败');
  return r.stdout;
}

async function notifyWinInet() {
  await powershell(`${WININET}\nRefresh-Proxy`);
}

async function snapshot() {
  const s = JSON.parse(await powershell(`$write = $false\n${READ}\nRead-State | ConvertTo-Json -Compress`));
  if (![null, 0, 1].includes(s.ProxyEnable) || [s.ProxyServer, s.ProxyOverride].some(v => v !== null && typeof v !== 'string')) {
    throw new Error('无法确认系统代理原配置');
  }
  return s;
}

function publicState(s) {
  return { enabled: s.ProxyEnable === 1, server: s.ProxyServer || '' };
}

async function readProxyState() {
  try { return publicState(await snapshot()); }
  catch (err) { return { ok: false, error: err.message, enabled: false, server: '' }; }
}

// 快照只属于本进程本次接管。串行化 IPC、托盘、崩溃恢复和退出，端口变化不覆盖原始快照。
let lease = null;
let queue = Promise.resolve();
let resolvePort = null;
let closing = false;
function setProxyPortResolver(fn) { resolvePort = fn; }

function changeProxy(action, options) {
  if (action === 'release' && options.shutdown) closing = true;
  queue = queue.then(async () => {
    const release = action === 'release';
    if (closing && !release) return { ok: false, error: '正在退出，已停止系统代理切换' };
    const follow = action === 'follow';
    const enable = follow || action === 'enable';
    if ((release || follow) && !lease) return { ok: true, skipped: true };
    if (smoke) return { ok: false, error: '冒烟模式不修改系统代理' };
    const current = await snapshot();
    if (release && options.ifStopped && !options.ifStopped()) return { ok: true, skipped: true };
    const state = publicState(current);
    if (lease && (!state.enabled || state.server !== lease.server)) {
      lease = null;
      if (release) return { ok: true, skipped: true };
      if (follow || !enable || options.startup) return { ok: true, skipped: true, lost: true, ...state };
    }
    if (options.startup && state.enabled && !lease) return { ok: true, skipped: true, ...state };
    let target;
    if (enable) {
      const port = Number(resolvePort ? resolvePort() : options.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('内核或代理端口尚未就绪');
      const server = `${options.host || '127.0.0.1'}:${port}`;
      target = { ProxyEnable: 1, ProxyServer: server, ProxyOverride: lease ? current.ProxyOverride : BYPASS };
    } else if (lease) {
      target = { ...lease.previous };
      // 用户单独修改例外列表时，恢复地址但保留新列表。
      if (current.ProxyOverride !== BYPASS) target.ProxyOverride = current.ProxyOverride;
    } else {
      // 只有显式用户操作允许关闭未由本进程接管的代理。
      target = { ...current, ProxyEnable: 0 };
    }
    if (Object.keys(target).some(k => current[k] !== target[k])) {
      const result = JSON.parse(await powershell(`$write = $true\n${WININET}\n${READ}\n${WRITE}`, { before: current, after: target }));
      if (result.conflict) {
        const external = publicState(result.state);
        lease = null;
        if (release) return { ok: true, skipped: true };
        if (follow || options.startup) return { ok: true, skipped: true, lost: true, ...external };
        return { ok: false, error: '系统代理已被其他程序更改，请重试', ...external };
      }
      if (Object.keys(target).some(k => result.state[k] !== target[k])) throw new Error('系统代理回读不一致');
    }
    lease = enable ? { previous: lease ? lease.previous : current, server: target.ProxyServer } : null;
    return release ? { ok: true } : { ok: true, ...publicState(target) };
  }).catch(err => ({ ok: false, error: err.message }));
  return queue;
}

function setSystemProxy(enable, options = {}) {
  return changeProxy(enable ? 'enable' : 'disable', options);
}

// port 仅作调用兼容；重启后当前端口可能已变化，所有权必须核对上次实际写入的地址。
function releaseSystemProxy(options = {}) { return changeProxy('release', options); }
function syncSystemProxy(options = {}) { return changeProxy('follow', options); }

/** 是否以管理员身份运行（TUN 需要） */
async function isElevated() {
  const r = await run('net', ['session'], 8000);
  return r.ok;
}

/** 打开 Windows 网络设置页，引导用户手动排查 */
async function openProxySettings() {
  await run('cmd', ['/c', 'start', 'ms-settings:network-proxy'], 5000);
}

module.exports = { readProxyState, setSystemProxy, releaseSystemProxy, syncSystemProxy, setProxyPortResolver, isElevated, openProxySettings, notifyWinInet };
