'use strict';

/** 重写和直接代理同样依赖内核。先留出重启窗口，恢复时由 running 状态同步端口。 */
function createCrashGuard({ store, core, releaseSystemProxy, onFix, onError, graceMs = 4000 }) {
  let timer = null;
  const handle = () => {
    handle.cancel();
    const deadline = Date.now() + graceMs + 20000; // 控制器就绪最长等待时间
    const check = async () => {
      timer = null;
      const st = core.snapshot();
      if (st.running) return;
      if (st.status === 'starting' && Date.now() < deadline) {
        timer = setTimeout(check, 500);
        return;
      }
      try {
        const r = await releaseSystemProxy({ ifStopped: () => !core.snapshot().running });
        if (!r.ok) throw new Error(r.error);
        if (r.skipped && core.snapshot().running) return;
        if (store.get().settings.systemProxy) store.update((d) => { d.settings.systemProxy = false; });
        if (!r.skipped && onFix) onFix();
      } catch (err) {
        if (onError) onError(err.message);
      }
    };
    timer = setTimeout(check, graceMs);
  };
  handle.cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  return handle;
}

module.exports = { createCrashGuard };
