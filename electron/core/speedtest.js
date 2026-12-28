'use strict';

/**
 * 节点批量测速：并发池 + 逐条结果推送 + 可取消。
 * 全部通过 mihomo 的 GET /proxies/{name}/delay，走的是真实代理链路。
 */
class SpeedTestRunner {
  constructor(api) {
    this.api = api;
    this.running = false;
    this.cancelled = false;
  }

  cancel() {
    this.cancelled = true;
  }

  /**
   * @param {object} opts
   * @param {string[]} opts.names 节点名
   * @param {string} opts.url 测速 URL
   * @param {number} opts.timeout ms
   * @param {number} opts.concurrency
   * @param {(ev:object)=>void} opts.onProgress
   */
  async run({ names, url, timeout = 5000, concurrency = 16, onProgress = () => {} }) {
    if (this.running) throw new Error('已有测速任务进行中');
    const results = [];
    const total = names.length;
    let index = 0;
    let done = 0;

    // 广播不阻塞测速；无论同步抛错还是异步拒绝，都不影响任务及其返回值。
    const notify = async (ev) => {
      try { await onProgress(ev); } catch (_) { /* IPC 接收端可能已关闭 */ }
    };

    const worker = async () => {
      while (index < total) {
        if (this.cancelled) return;
        const i = index++;
        const name = names[i];
        let res;
        try {
          const delay = await this.api.delay(name, { url, timeout });
          res = { name, delay, ok: true };
        } catch (err) {
          res = { name, delay: null, ok: false, error: [400, 504].includes(err.status) ? '超时' : (err.message || '失败') };
        }
        if (this.cancelled) return;
        results.push(res);
        done += 1;
        notify({ type: 'result', ...res, done, total });
      }
    };

    this.running = true;
    this.cancelled = false;
    try {
      notify({ type: 'start', total, url, timeout, concurrency });
      const pool = Array.from({ length: Math.max(1, Math.min(concurrency, total || 1)) }, worker);
      await Promise.all(pool);
    } finally {
      this.running = false;
    }

    const ok = results.filter((r) => r.ok && r.delay > 0).sort((a, b) => a.delay - b.delay);
    const failed = results.filter((r) => !r.ok || !r.delay);
    const summary = {
      type: 'done',
      total,
      okCount: ok.length,
      failCount: failed.length,
      cancelled: this.cancelled,
      fastest: ok[0] || null,
      slowest: ok[ok.length - 1] || null,
      avg: ok.length ? Math.round(ok.reduce((a, b) => a + b.delay, 0) / ok.length) : null,
      results: [...ok, ...failed]
    };
    notify(summary);
    return summary;
  }
}

module.exports = { SpeedTestRunner };
