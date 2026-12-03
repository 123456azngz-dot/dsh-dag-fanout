// dsh-dag-fanout / mutex.js
//
// 进程内按 key 串行的异步互斥队列（P1-3 / P1-4 的落点）。
//
// 用途：run.json / artifacts/manifest.json / job.json 这类「读-改-写」文件，
// 并发节点同时更新会互相覆盖（后写的把先写的补丁吞掉）。这里按 runId 排队，
// 保证同一份文件严格串行；不同 runId 之间仍然完全并发。
//
// 纪律：
//  - 锁只在单进程内有效。多进程同时写同一 run 目录不在本机制保护范围内
//    （插件本身不跨进程共享 run 目录，DSH 里每个 run 只由起它的那个进程推进）。
//  - fn 抛错不会断链：后续等待者照常获得锁，错误原样抛回调用方。
//  - key 用字符串；调用方自己负责把 runId 拼进 key，避免跨 run 互相阻塞。

const chains = new Map();

/**
 * 在 key 对应的串行队列里执行 fn。返回 fn 的结果；fn 抛错则原样抛出。
 * 同一个 key 的多次调用严格按调用顺序执行（先到先得）。
 */
export function withLock(key, fn) {
  const k = String(key == null ? '' : key);
  if (typeof fn !== 'function') throw new Error('withLock 需要 fn');
  const prev = chains.get(k) || Promise.resolve();
  const run = prev.then(() => fn(), () => fn());
  // 链条尾巴吞掉结果与错误，只用来排序，不让失败污染下一个等待者。
  const tail = run.then(() => {}, () => {});
  chains.set(k, tail);
  tail.then(() => {
    if (chains.get(k) === tail) chains.delete(k);
  });
  return run;
}

/** 观测用：当前还挂着锁的 key（测试与诊断用，不参与逻辑）。 */
export function lockState() {
  return { size: chains.size, keys: Array.from(chains.keys()) };
}

/** 仅测试用：清空队列（不影响已排队的 Promise）。 */
export function resetLocks() {
  chains.clear();
}

export default { withLock, lockState, resetLocks };
