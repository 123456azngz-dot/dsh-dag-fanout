// Filesystem safety utilities: path validation and atomic JSON writes.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';

export const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function safeId(id) {
  if (
    typeof id !== 'string' ||
    id === '' ||
    id === '.' ||
    id === '..' ||
    !SAFE_ID_RE.test(id)
  ) {
    throw new AppError({ code: 'VALIDATION', message: `illegal id: ${String(id)}` });
  }
  return id;
}

export function safeJoin(root, ...segments) {
  if (typeof root !== 'string' || root === '') {
    throw new AppError({ code: 'VALIDATION', message: `illegal root: ${String(root)}` });
  }
  const checked = segments.map((s) => safeId(s));
  const joined = path.join(root, ...checked);
  const resolved = path.resolve(joined);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    throw new AppError({ code: 'VALIDATION', message: 'path escapes root' });
  }
  return resolved;
}

export async function ensureDir(dir) {
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (err) {
    throw new AppError({ code: 'IO', message: `failed to ensure dir: ${dir}`, cause: err });
  }
  return dir;
}

/**
 * 相对路径的规范化与沙箱校验（P1-5）。
 *
 * 规则（全部不满足即抛 AppError，code='PATH_ESCAPE'）：
 *  1. 必须是字符串、非空、不是绝对路径（/ 开头、或 C:\ 这类盘符、或 ~ 开头）；
 *  2. 反斜杠一律视为分隔符先归一化成 /（Windows 风格写法的 .. 也要被抓住）；
 *  3. 任一段为 '..' 直接拒绝（不做「解析后还在里面就算了」的宽容）；
 *  4. 归一化后不能是 '' 或 '.'（指向沙箱根目录本身）；
 *  5. NUL 字符拒绝。
 *
 * 返回归一化后的相对路径（用 / 分隔），供后续 path.join(root, rel) 使用。
 */
export function normalizeRelativePath(raw, label) {
  const name = label ? `${label}: ` : '';
  if (typeof raw !== 'string') {
    throw new AppError({ code: 'PATH_ESCAPE', message: `${name}路径必须是字符串` });
  }
  const text = raw.trim();
  if (text === '') {
    throw new AppError({ code: 'PATH_ESCAPE', message: `${name}路径不能为空` });
  }
  if (text.includes('\u0000')) {
    throw new AppError({ code: 'PATH_ESCAPE', message: `${name}路径不能含 NUL 字符` });
  }
  const unified = text.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified) || unified.startsWith('~')) {
    throw new AppError({
      code: 'PATH_ESCAPE',
      message: `${name}不接受绝对路径或家目录展开（只允许工作目录内的相对路径）：${text}`,
    });
  }
  const segments = unified.split('/').filter((s) => s !== '' && s !== '.');
  for (const seg of segments) {
    if (seg === '..') {
      throw new AppError({
        code: 'PATH_ESCAPE',
        message: `${name}路径不允许 .. 穿越：${text}`,
      });
    }
  }
  if (segments.length === 0) {
    throw new AppError({
      code: 'PATH_ESCAPE',
      message: `${name}路径不能指向工作目录本身：${text}`,
    });
  }
  return segments.join('/');
}

/**
 * 字符串级沙箱解析：把相对路径拼到 root 下并确认结果仍在 root 内。
 * 不做 symlink 解析（那需要 IO），需要防 symlink 逃逸时再用 realpathInsideSandbox。
 */
export function resolveInSandbox(root, rel, label) {
  if (typeof root !== 'string' || root === '') {
    throw new AppError({ code: 'VALIDATION', message: `illegal root: ${String(root)}` });
  }
  const clean = normalizeRelativePath(rel, label);
  const rootResolved = path.resolve(root);
  const abs = path.resolve(rootResolved, clean);
  if (abs !== rootResolved && !abs.startsWith(rootResolved + path.sep)) {
    throw new AppError({
      code: 'PATH_ESCAPE',
      message: `${label ? label + ': ' : ''}路径逃逸：${rel} 不在 ${rootResolved} 之内`,
    });
  }
  return abs;
}

/**
 * 真实路径沙箱校验：对已存在的路径做 realpath，确认它（以及 root）都不被 symlink
 * 带出沙箱。目标不存在时返回 null（由调用方决定是否要求存在）。
 */
export async function realpathInsideSandbox(root, abs, label) {
  const rootResolved = path.resolve(root);
  let realRoot;
  try {
    realRoot = await fs.realpath(rootResolved);
  } catch {
    realRoot = rootResolved;
  }
  let realTarget;
  try {
    realTarget = await fs.realpath(path.resolve(abs));
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new AppError({ code: 'IO', message: `failed to realpath: ${abs}`, cause: err });
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new AppError({
      code: 'PATH_ESCAPE',
      message: `${label ? label + ': ' : ''}路径逃逸（symlink）：${realTarget} 不在 ${realRoot} 之内`,
    });
  }
  return realTarget;
}

/**
 * 原子写 JSON。
 *
 * 临时文件用 pid + randomUUID 双保险：同进程内同一毫秒的并发写（run.json 的多个
 * 节点同时 updateManifest）不会再撞到同一个临时文件名，rename 也不会互相覆盖。
 */
export async function atomicWriteJson(file, value) {
  const data = JSON.stringify(value, null, 2) + '\n';
  const tmp = `${file}.tmp.${process.pid}.${randomUUID()}`;
  try {
    try {
      await fs.writeFile(tmp, data, 'utf8');
      await fs.rename(tmp, file);
    } catch (err) {
      throw new AppError({ code: 'IO', message: `failed to write file: ${file}`, cause: err });
    }
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
  return file;
}

export async function readJsonOrNull(file) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new AppError({ code: 'IO', message: `failed to read file: ${file}`, cause: err });
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new AppError({ code: 'PARSE', message: `failed to parse json: ${file}`, cause: err });
  }
}
