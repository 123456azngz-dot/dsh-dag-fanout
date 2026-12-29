/**
 * dsh-dag-fanout / pool.js
 *
 * 模型池：精选默认清单（Q8=B）+ 启动读 /v1/models 拿网关真实清单（Q8=C）。
 * 任何清单都不写死为唯一事实 —— 网关上的模型会下架，实测才是准的。
 */

import { readFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { atomicWriteJson } from './fsutil.js';

/** 63 个实测可用的模型（2026-11-27 全量 90 个扫描结果），仅作发现失败时的兜底。 */
export const CURATED_POOL = [
  'codebuddy-cn/deepseek-v4-pro',
  'codebuddy-cn/deepseek-v4.1-flash',
  'codebuddy-cn/glm-5.2',
  'codebuddy-cn/glm-5.3',
  'codebuddy-cn/glm-5.3-flash',
  'codebuddy-cn/glm-5.4',
  'codebuddy-cn/hy4flash',
  'codebuddy-cn/hy4flash-free',
  'codebuddy-cn/hy4std',
  'codebuddy-cn/kimi-k2.8-preview',
  'codebuddy-cn/kimi-k3-1',
  'codebuddy-cn/kimi-k3.1-pro',
  'codebuddy-cn/mimo-v2.6-pro',
  'codebuddy-cn/minimax-m3.1-flash',
  'codebuddy-cn/space-bunny',
  'codebuddy-cn/step-5-preview',
  'loomy/DeepSeek-V4.1-Flash',
  'loomy/GLM-5.3-Flash',
  'loomy/Hy-Image-3.5-preview',
  'loomy/auto',
  'loomy/deepseek-v4-flash-1017',
  'loomy/doubao-seedream-5-lite',
  'loomy/qwen-image-3.0-pro',
  'loomy/qwen3.8-flash',
  'loomy/spark-x2.6',
  'raccoon/raccoon-090dd3',
  'raccoon/sn-deepseek-v4-1-flash-1017',
  'raccoon/sn-glm-5-3',
  'raccoon/sn-glm-5-3-flash',
  'raccoon/sn-kimi-k3-1-pro',
  'raccoon/sn-qwen4-max',
  'raccoon/sn-sensenova-6-8-flash',
  'raccoon/sn-sensenova-6-8-flash-lite',
  'trae-cn/DeepSeek-V4-Flash',
  'trae-cn/DeepSeek-V4-Flash-Official',
  'trae-cn/DeepSeek-V4-Pro',
  'trae-cn/DeepSeek-V4-Pro-Official',
  'trae-cn/Doubao-Seed-2.0-Code',
  'trae-cn/Doubao-Seed-2.1-Pro',
  'trae-cn/Doubao-Seed-2.1-Turbo',
  'trae-cn/Doubao-Seed-Evolving',
  'trae-cn/aquila',
  'trae-cn/deepseek-v4.1-flash',
  'trae-cn/glm-5',
  'trae-cn/glm-5-turbo',
  'trae-cn/glm-5.2',
  'trae-cn/glm-5.3',
  'trae-cn/glm-5.3-flash',
  'trae-cn/glm-5.3-flashx',
  'trae-cn/glm-5.4',
  'trae-cn/kimi-k2.6',
  'trae-cn/kimi-k2.7-code',
  'trae-cn/kimi-k3',
  'trae-cn/kimi-k3.1-pro',
  'trae-cn/mimo-v2.6-flash',
  'trae-cn/mimo-v2.6-pro',
  'trae-cn/minimax-m3',
  'trae-cn/minimax-m3.1-flash',
  'trae-cn/qwen-3.7-plus',
  'trae-cn/qwen3.8-max',
  'trae-cn/seed-code-pro-0430',
  'trae-cn/step-5-preview',
  'trae-cn/summary',
];

/** 默认节点模型：优先选快且稳的，池里没有就退池首。 */
export const MODEL_PREFERENCE = [
  'trae-cn/deepseek-v4.1-flash',
  'codebuddy-cn/deepseek-v4.1-flash',
  'raccoon/sn-deepseek-v4-1-flash-1017',
  'trae-cn/glm-5.3-flash',
  'codebuddy-cn/glm-5.3-flash',
];

export function defaultModel(pool) {
  const set = new Set(pool || []);
  for (const m of MODEL_PREFERENCE) if (set.has(m)) return m;
  return (pool || [])[0] || CURATED_POOL[0];
}

export const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;

/** 并发探测所有模型，返回 { healthy, dead }。 */
export async function discoverPool({ gateway, concurrency = 16, onProgress, signal }) {
  const all = await gateway.listModels({ signal });
  const healthy = [];
  const dead = [];
  let cursor = 0;
  const total = all.length;
  let done = 0;
  const workers = Array.from({ length: Math.min(concurrency, total) }, async () => {
    while (cursor < total) {
      const idx = cursor;
      cursor += 1;
      const model = all[idx];
      const res = await gateway.probe(model, { signal });
      done += 1;
      if (res.ok) healthy.push(model);
      else dead.push({ model, error: res.error });
      if (onProgress) onProgress({ done, total, model, ok: res.ok });
    }
  });
  await Promise.all(workers);
  healthy.sort();
  return { all, healthy, dead };
}

/**
 * 拿可用模型池：缓存新鲜就直接用；否则重新发现；发现失败退精选清单。
 * 返回 { pool, source, discoveredAt, total, deadCount, degraded }
 */
export async function resolvePool(options) {
  const gateway = options.gateway;
  const cachePath = options.cachePath;
  const ttlMs = options.ttlMs == null ? DEFAULT_TTL_MS : options.ttlMs;
  const force = options.force === true;

  if (cachePath && !force) {
    try {
      const cached = JSON.parse(await readFile(cachePath, 'utf8'));
      const age = Date.now() - Number(cached.at || 0);
      if (Array.isArray(cached.pool) && cached.pool.length > 0 && age < ttlMs) {
        return {
          pool: cached.pool,
          source: 'cache',
          discoveredAt: new Date(Number(cached.at)).toISOString(),
          total: cached.total || cached.pool.length,
          deadCount: cached.deadCount || 0,
          degraded: false,
        };
      }
    } catch { /* 无缓存或坏缓存：往下走真发现 */ }
  }

  try {
    const { all, healthy, dead } = await discoverPool({
      gateway,
      concurrency: options.concurrency || 16,
      onProgress: options.onProgress,
      signal: options.signal,
    });
    if (cachePath) {
      try {
        await mkdir(dirname(cachePath), { recursive: true });
        await atomicWriteJson(cachePath, { at: Date.now(), total: all.length, deadCount: dead.length, pool: healthy, dead });
      } catch { /* 缓存写不进去不影响本次运行 */ }
    }
    if (healthy.length === 0) {
      return { pool: CURATED_POOL.slice(), source: 'curated-fallback', discoveredAt: new Date().toISOString(), total: all.length, deadCount: dead.length, degraded: 'all models failed probe' };
    }
    return { pool: healthy, source: 'discovered', discoveredAt: new Date().toISOString(), total: all.length, deadCount: dead.length, degraded: false };
  } catch (err) {
    return {
      pool: CURATED_POOL.slice(),
      source: 'curated-fallback',
      discoveredAt: new Date().toISOString(),
      total: CURATED_POOL.length,
      deadCount: 0,
      degraded: 'discovery failed: ' + (err && err.message ? err.message : String(err)),
    };
  }
}
