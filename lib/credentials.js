// Pure credential/config parsing helpers for the DSH DAG fanout plugin.
export function unquote(v) {
  if (typeof v !== 'string') return '';
  let s = v.trim();
  if (s.length >= 2) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

export function parseCredentialsYaml(text) {
  if (typeof text !== 'string') return {};

  const result = {};
  const lines = text.split('\n');

  for (let line of lines) {
    if (line.endsWith('\r')) line = line.slice(0, -1);

    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const match = line.match(/^\s*([A-Za-z0-9_.\-]+)\s*:\s*(.*)$/);
    if (!match) continue;

    const rawValue = match[2];
    if (rawValue.trim() === '') continue;

    result[match[1]] = unquote(rawValue);
  }

  return result;
}

/**
 * 从 cordis 配置里抽出所有「带 baseURL 的块」（每个 provider 一个）。
 *
 * 关键点：真实配置里 provider 块可能嵌在任意深度（例如
 * `llm-pi-ai.config.providers.awe` 是 6 格缩进），所以不能按固定缩进猜块名。
 * 这里用缩进栈：每遇到「只有键、没有值」的行就压栈，字段归属「最近一个缩进更浅的块」。
 * 这样 `awe:` 下的 apiKeyEnv / baseURL 不会互相串到别的 provider 上。
 */
export function parseCordisConfig(text) {
  if (typeof text !== 'string') return [];

  /** 栈元素：{ indent, entry } —— entry 就是该块自己的候选网关记录。 */
  const stack = [];
  /** 所有出现过的块（出栈时收集，最后再筛出带 baseURL 的）。 */
  const all = [];

  const popTo = (indent) => {
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      all.push(stack.pop().entry);
    }
  };

  const ownerOf = (indent) => {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i].indent < indent) return stack[i].entry;
    }
    return null;
  };

  const lines = text.split('\n');

  for (let line of lines) {
    if (line.endsWith('\r')) line = line.slice(0, -1);
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const indentMatch = line.match(/^[ \t]*/);
    const indent = indentMatch ? indentMatch[0].length : 0;

    // 只有键没有值 = 块开始（支持 YAML 列表项写法 "- key:"）。
    const blockMatch = line.match(/^[ \t]*(?:-[ \t]+)?([A-Za-z0-9_.\-]+)\s*:\s*$/);
    if (blockMatch) {
      popTo(indent);
      stack.push({ indent, entry: { key: blockMatch[1], baseURL: '', apiKeyEnv: '', apiKey: '' } });
      continue;
    }

    const baseMatch = line.match(/^\s*(?:baseURL|baseUrl|base_url)\s*:\s*(.+)$/i);
    if (baseMatch) {
      const owner = ownerOf(indent);
      if (owner) owner.baseURL = unquote(baseMatch[1]);
      continue;
    }

    const keyEnvMatch = line.match(/^\s*(?:apiKeyEnv|api_key_env|apiKeyEnvName)\s*:\s*(.+)$/i);
    if (keyEnvMatch) {
      const owner = ownerOf(indent);
      if (owner) owner.apiKeyEnv = unquote(keyEnvMatch[1]);
      continue;
    }

    // apiKey 直接写死的值也认（有些用户不用环境变量）。
    const apiKeyMatch = line.match(/^\s*(?:apiKey|api_key)\s*:\s*(.+)$/i);
    if (apiKeyMatch) {
      const owner = ownerOf(indent);
      if (owner) owner.apiKey = unquote(apiKeyMatch[1]);
      continue;
    }
  }

  // 收尾：栈里剩下的块全部出栈。
  popTo(-1);

  // 只留真的带 baseURL 的块，并按 baseURL + apiKeyEnv + apiKey 去重（同址多次声明只留第一个）。
  const results = [];
  const seen = new Set();
  for (const entry of all) {
    if (!entry.baseURL) continue;
    const sig = entry.baseURL + '\u0000' + entry.apiKeyEnv + '\u0000' + entry.apiKey;
    if (seen.has(sig)) continue;
    seen.add(sig);
    results.push({ key: entry.key, baseURL: entry.baseURL, apiKeyEnv: entry.apiKeyEnv, apiKey: entry.apiKey });
  }

  return results;
}

export function pickGateway(entries, { preferLocal = true } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return null;

  if (preferLocal) {
    for (const entry of entries) {
      if (entry && typeof entry.baseURL === 'string' && entry.baseURL.includes('127.0.0.1')) {
        return entry;
      }
    }
    for (const entry of entries) {
      if (entry && typeof entry.baseURL === 'string' && entry.baseURL.includes('localhost')) {
        return entry;
      }
    }
  }

  return entries[0];
}

export function maskSecret(s) {
  if (typeof s !== 'string') return '***';
  if (s.length < 8) return '***';
  return s.slice(0, 4) + '\u2026' + s.slice(-2);
}