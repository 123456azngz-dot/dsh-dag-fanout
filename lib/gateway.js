/**
 * dsh-dag-fanout / gateway.js
 *
 * 直连 OpenAI 兼容网关（不经过 ctx.llm），因此不受 DSH 模型白名单限制。
 * 纯 Node 模块：不依赖 ctx，可在任何 Node 进程里单测。
 */

export const DEFAULT_TIMEOUT_TEXT_MS = 180_000;
export const DEFAULT_TIMEOUT_AGENT_MS = 600_000;

import { AppError, isRetryable, redactSecret } from './errors.js';

/** 上游返回的错误体可能很大，切一段用于诊断；先脱敏再截断，避免 Bearer/apiKey 泄漏。 */
function snippet(text, n = 400) {
  const s = redactSecret(String(text ?? ''));
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/** 判定一个失败是否值得重试：仅 429 / 5xx / 网络层错误（复用 errors.js 统一实现）。 */
export { isRetryable };

/** 网关错误：继承 AppError 以统一 code/status/cause 处理，保留 GatewayError 名字兼容既有调用方。 */
export class GatewayError extends AppError {
  constructor(message, extra = {}) {
    super({ message, ...extra });
    this.name = 'GatewayError';
    Object.assign(this, extra);
  }
}

export function createGateway({ baseURL, apiKey, fetchImpl, headers = {} }) {
  if (!baseURL) throw new GatewayError('gateway: baseURL is required');
  const f = fetchImpl ?? globalThis.fetch;
  if (typeof f !== 'function') throw new GatewayError('gateway: no fetch implementation available');
  const root = baseURL.replace(/\/+$/, '');

  function authHeaders() {
    const h = { 'content-type': 'application/json', ...headers };
    if (apiKey) h.authorization = `Bearer ${apiKey}`;
    return h;
  }

  return {
    baseURL: root,

    /** GET /v1/models → 网关登记的完整模型清单（本地实际 90 个）。 */
    async listModels({ timeoutMs = 30_000, signal } = {}) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs);
      const onAbort = () => ac.abort(signal?.reason);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      try {
        const res = await f(`${root}/models`, { headers: authHeaders(), signal: ac.signal });
        const text = await res.text();
        if (!res.ok) throw new GatewayError(`listModels: HTTP ${res.status} ${snippet(text)}`, { status: res.status });
        let parsed;
        try { parsed = JSON.parse(text); } catch { throw new GatewayError('listModels: response is not JSON'); }
        const ids = (parsed?.data ?? []).map((m) => m?.id).filter((x) => typeof x === 'string');
        return ids;
      } catch (err) {
        if (err?.name === 'AbortError') throw new GatewayError('listModels: aborted or timed out', { code: 'TIMEOUT' });
        if (err instanceof GatewayError) throw err;
        throw new GatewayError(`listModels: ${err?.message ?? err}`, { code: 'NETWORK', cause: err });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      }
    },

    /**
     * 单次对话补全（非流式）。返回 { text, usage, model, elapsed }；失败抛 GatewayError。
     * 这里不做重试 —— 重试策略在 engine 里按节点配置执行。
     */
    async complete({ model, messages, timeoutMs = DEFAULT_TIMEOUT_TEXT_MS, signal, temperature, maxTokens, extraBody = {} }) {
      if (!model) throw new GatewayError('complete: model is required');
      const started = Date.now();
      const ac = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; ac.abort(); }, timeoutMs);
      const onAbort = () => ac.abort();
      signal?.addEventListener?.('abort', onAbort, { once: true });

      const body = { model, messages, ...extraBody };
      if (typeof temperature === 'number') body.temperature = temperature;
      if (typeof maxTokens === 'number') body.max_tokens = maxTokens;

      try {
        const res = await f(`${root}/chat/completions`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify(body),
          signal: ac.signal,
        });
        const raw = await res.text();
        if (!res.ok) {
          throw new GatewayError(`HTTP ${res.status}: ${snippet(raw)}`, { status: res.status, model });
        }
        let parsed;
        try { parsed = JSON.parse(raw); } catch {
          throw new GatewayError(`response is not JSON: ${snippet(raw)}`, { model });
        }
        const choice = parsed?.choices?.[0];
        if (!choice) throw new GatewayError(`no choices in response: ${snippet(raw)}`, { model });
        const msg = choice.message ?? {};
        let text = typeof msg.content === 'string' ? msg.content : '';
        if (!text && Array.isArray(msg.content)) {
          text = msg.content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
        }
        if (!text && typeof msg.reasoning_content === 'string') text = msg.reasoning_content;
        return {
          text,
          usage: parsed?.usage ?? null,
          model: parsed?.model ?? model,
          finishReason: choice.finish_reason ?? null,
          elapsed: Date.now() - started,
        };
      } catch (err) {
        if (timedOut) {
          throw new GatewayError(`timeout after ${timeoutMs}ms`, { code: 'TIMEOUT', model, elapsed: Date.now() - started });
        }
        if (err?.name === 'AbortError') {
          throw new GatewayError('aborted by caller', { code: 'ABORTED', model, elapsed: Date.now() - started });
        }
        if (err instanceof GatewayError) throw err;
        throw new GatewayError(`network: ${err?.message ?? err}`, { code: 'NETWORK', model, cause: err, elapsed: Date.now() - started });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      }
    },

    /** 探测单个模型是否真的可用（健康扫描用）。 */
    async probe(model, { timeoutMs = 45_000, signal } = {}) {
      const t0 = Date.now();
      try {
        await this.complete({
          model,
          messages: [{ role: 'user', content: 'ping' }],
          timeoutMs,
          signal,
          maxTokens: 8,
        });
        return { model, ok: true, ms: Date.now() - t0 };
      } catch (err) {
        return { model, ok: false, ms: Date.now() - t0, error: err?.message ?? String(err), status: err?.status, code: err?.code };
      }
    },
  };
}
