/* dsh-dag-fanout / allowlist.js
 *
 * 全部「能执行什么」的白名单集中在这一个模块（P0-1 / P0-2 的单一事实源）。
 *
 * 两条执行路径共用同一套表，避免两处漂移：
 *   1. engine.js 的 shell 节点（dag_plan / dag_run 里的 kind:"shell"）
 *   2. checks.js 的 cmd_exitcode（dag_work 的契约检查）
 *
 * 设计前提：这两条路径的命令都来自**模型输出**。所以白名单不是「防手滑」，
 * 而是「防模型指定任意程序」。判断标准是「这条命令最坏能做什么」：
 *
 *   readonly  只读查询：最坏读到文件内容，不写盘、不起子进程、不触网 → 默认放行
 *   exec      解释器/构建工具：能执行任意代码，白名单形同虚设 → 默认拒绝，需显式开关
 *   deny      壳/网络/包管理/破坏性操作：任何开关都解不开
 */

/** shell 元字符：出现在 argv 任一项里即拒绝（命令不经过 shell，出现即说明写错了）。 */
export const SHELL_METACHARS = ['|', ';', '&', String.fromCharCode(96), '$', '>', '<', String.fromCharCode(10), String.fromCharCode(13)];

/**
 * shell 节点允许的 argv[0]：全部只读查询 + git（子命令另有限制）。
 * 注意 find/sed/awk 不在此表（移入 SHELL_DENY）：
 *   - find 的 -exec/-execdir/-ok/-okdir 能执行任意子命令；
 *   - awk 的 system() 与 "cmd" | getline 同样是任意子命令；
 *   - sed 虽无执行能力，但 -i/--in-place 直接改写盘上文件。
 * 三者都无法用「参数级黑名单」可靠拦截（脚本/表达式任意构造），故整体移除。
 */
export const SHELL_ALLOW = [
  'cat', 'head', 'tail', 'wc', 'ls', 'stat', 'file', 'du', 'df', 'realpath',
  'basename', 'dirname', 'grep', 'rg', 'sort', 'uniq', 'cut', 'tr',
  'diff', 'jq', 'sha256sum', 'echo', 'printf', 'date',
  'git',
  // sleep 不读不写不触网，只消耗时间。保留它是为了让 shell 节点的超时与节流
  // 可被真实测到（否则超时路径只能靠「跑得慢的查询」碰运气）。
  'sleep',
];

/** git 允许的子命令：全部只读。写操作、网络、可执行钩子的子命令一律不在表内。 */
export const READONLY_GIT_SUBCOMMANDS = [
  'status', 'log', 'diff', 'show', 'ls-files', 'ls-tree', 'rev-parse', 'describe',
  'cat-file', 'shortlog', 'blame', 'grep', 'show-ref', 'for-each-ref',
  'count-objects', 'version', 'help',
];

/**
 * git 的危险参数：能把「只读子命令」变成任意命令执行或越出 cwd。
 *  - -c / --config-env：改写任意配置（core.pager、diff.external 都会执行命令）
 *  - --exec-path / --upload-pack / --receive-pack / --exec：直接指定可执行文件
 *  - --git-dir / --work-tree：把仓库指到别处
 *  - --ext-diff / --textconv / --open-files-in-pager：触发外部程序
 */
export const DENIED_GIT_FLAGS = [
  '-c', '-C', '--config-env', '--exec-path', '--upload-pack', '--receive-pack', '--exec',
  '--git-dir', '--work-tree', '--ext-diff', '--textconv', '--open-files-in-pager',
  '--output', '--super-prefix',
];

/** git 子命令前允许的无参安全全局选项。 */
export const SAFE_GIT_GLOBAL_FLAGS = [
  '--no-pager', '--no-optional-locks', '--bare',
  '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
];

/**
 * 一律拒绝的 argv[0]：解释器与壳、网络、包管理、破坏性操作、写盘工具，
 * 以及具备子命令执行/改写能力的文本工具（find/sed/awk，见 SHELL_ALLOW 注释）。
 */
export const SHELL_DENY = [
  'find', 'sed', 'awk',
  'rm', 'rmdir', 'dd', 'mkfs', 'mount', 'umount', 'chmod', 'chown', 'kill', 'pkill',
  'reboot', 'shutdown', 'su', 'sudo', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish',
  'node', 'nodejs', 'python', 'python3', 'perl', 'ruby', 'php', 'lua', 'deno', 'bun',
  'curl', 'wget', 'nc', 'netcat', 'ssh', 'scp', 'rsync', 'telnet',
  'pip', 'pip3', 'npm', 'npx', 'yarn', 'pnpm', 'apt', 'pkg', 'apk', 'ln',
  'tee', 'env', 'eval', 'exec', 'xargs', 'watch', 'crontab', 'install', 'touch',
  'mkdir', 'cp', 'mv', 'truncate', 'shred',
];

/* --------------------------- cmd_exitcode 的三档白名单 --------------------------- */

/** 只读查询命令：默认放行。 */
export const CHECK_READONLY_BINS = [
  'cat', 'head', 'tail', 'wc', 'ls', 'stat', 'file', 'du', 'df', 'basename',
  'dirname', 'realpath', 'grep', 'rg', 'sort', 'uniq', 'cut', 'tr', 'diff', 'jq',
  'sha256sum', 'echo', 'printf', 'date', 'git', 'test', 'true', 'false',
];

/** 解释器与构建工具：能执行任意代码，默认拒绝，需契约 allowExec:true 或宿主开关。 */
export const CHECK_EXEC_BINS = [
  'node', 'nodejs', 'python', 'python3', 'pytest', 'npm', 'npx', 'pnpm', 'yarn',
  'go', 'cargo', 'make', 'cmake', 'javac', 'java', 'mvn', 'gradle', 'dotnet',
  'ruby', 'php', 'perl', 'bun', 'deno',
];

/** 硬拒绝：任何开关都解不开。含 find/sed/awk（子命令执行/改写能力，同 SHELL_DENY）。 */
export const CHECK_DENY_BINS = [
  'find', 'sed', 'awk',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh',
  'rm', 'rmdir', 'dd', 'mkfs', 'mount', 'umount', 'chmod', 'chown', 'chgrp',
  'kill', 'pkill', 'killall', 'reboot', 'shutdown', 'halt', 'su', 'sudo', 'doas',
  'curl', 'wget', 'nc', 'netcat', 'ncat', 'socat', 'ssh', 'scp', 'sftp', 'rsync',
  'telnet', 'ftp', 'apt', 'apt-get', 'pkg', 'apk', 'yum', 'dnf', 'brew',
  'pip', 'pip3', 'gem', 'eval', 'exec', 'source', 'xargs', 'env', 'nohup',
  'crontab', 'at', 'watch', 'systemctl', 'service', 'insmod', 'modprobe',
  'tee', 'truncate', 'shred', 'ln', 'install', 'touch', 'mkdir', 'cp', 'mv',
  'chroot', 'unshare', 'nsenter', 'setcap', 'passwd', 'useradd', 'usermod',
];

/**
 * 执行契约命令时是否允许解释器：契约级 allowExec 或宿主开关，二者之一即可。
 * 宿主开关给「我确实要跑测试」的场景留口子，但它必须由人显式打开。
 */
export function execAllowed(contract, opts) {
  const o = opts || {};
  if (o.allowExec === true) return true;
  const c = contract && typeof contract === 'object' ? contract : {};
  if (c.allowExec === true) return true;
  return String(process.env.DSH_DAG_CHECK_ALLOW_EXEC || '') === '1';
}

function resolvePath(p) {
  // 只做字符串级规范化：折叠 . 与重复分隔符，不解析 symlink（symlink 由调用方 realpath 复核）。
  const parts = String(p).split('/');
  const out = [];
  for (const seg of parts) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { out.pop(); continue; }
    out.push(seg);
  }
  return '/' + out.join('/');
}

/** 从单个参数里提取可能携带路径的片段（支持 --flag=/path 与 -f/path 形式）。 */
export function extractPathCandidates(arg) {
  const a = String(arg == null ? '' : arg);
  const out = [a];
  if (a.startsWith('-') && a.includes('=')) {
    out.push(a.slice(a.indexOf('=') + 1));
  }
  if (/^-[A-Za-z]\//.test(a)) {
    out.push(a.slice(2));
  }
  return out;
}

function baseNameOf(bin) {
  const cut = bin.lastIndexOf('/');
  return cut >= 0 ? bin.slice(cut + 1) : bin;
}

/**
 * 只看不判：把 argv 归一化并分档。违反硬规则（元字符/路径式 bin/硬拒绝）即抛错。
 * 返回 { argv, bin, tier }，tier 为 'readonly' 或 'exec'。
 *
 * plan 阶段（Stage1 定契约）用这个：解释器只标记 tier=exec，不直接判死——
 * 因为是否允许执行由运行时开关决定，规划层无权替人拍板。
 */
export function inspectCommandArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new Error('cmd_exitcode 需要非空 command 数组（不接受字符串命令）');
  }
  const list = argv.map((x) => {
    if (typeof x !== 'string') throw new Error('cmd_exitcode 的 argv 每一项都必须是字符串');
    if (x.includes(String.fromCharCode(0))) throw new Error('cmd_exitcode 的 argv 不能含 NUL 字符');
    return x;
  });
  for (const a of list) {
    const hit = SHELL_METACHARS.find((ch) => a.includes(ch));
    if (hit) {
      const shown = hit === String.fromCharCode(10) ? String.fromCharCode(92) + 'n' : hit;
      throw new Error('cmd_exitcode 的 argv 不能含 shell 元字符（' + shown + '）：命令不经过 shell，请写成参数数组');
    }
  }
  const binRaw = list[0];
  if (binRaw.trim() === '') throw new Error('cmd_exitcode 缺少可执行文件名');
  if (binRaw.indexOf('/') >= 0 || binRaw.indexOf('\\') >= 0) {
    throw new Error('cmd_exitcode 的可执行文件必须走 PATH，不接受路径：' + binRaw);
  }
  const bin = baseNameOf(binRaw);
  if (CHECK_DENY_BINS.includes(bin)) {
    throw new Error('cmd_exitcode 的命令被拒绝（危险或可绕过白名单）：' + bin);
  }
  if (CHECK_EXEC_BINS.includes(bin)) return { argv: list, bin, tier: 'exec' };
  if (CHECK_READONLY_BINS.includes(bin)) {
    if (bin === 'git') checkGitArgv(list);
    return { argv: list, bin, tier: 'readonly' };
  }
  throw new Error('cmd_exitcode 的命令不在白名单里：' + bin + '（允许：' + CHECK_READONLY_BINS.join(' ') + '）');
}

/**
 * 执行前的最终安检：在 inspect 之上，解释器还需要显式授权，绝对路径参数必须在沙箱内。
 * 返回 { argv, bin, tier }；不允许执行即抛错（该检查判 failed）。
 *
 * 为什么还要管绝对路径：cmd_exitcode 的 bin 只许走 PATH，但参数可以是
 * `cat /etc/passwd` 或 `cat ../secret` 或 `--file=/etc/passwd`。
 * 给了 opts.root 就逐个候选路径校验：绝对路径必须落在 root 之内；没给 root 时
 * 退化为「不许出现绝对路径参数」。
 */
export function checkCommandArgv(argv, opts) {
  const o = opts || {};
  const seen = inspectCommandArgv(argv);
  if (seen.tier === 'exec' && !execAllowed(o.contract, o)) {
    throw new Error(
      'cmd_exitcode 不允许执行解释器/构建工具：' + seen.bin +
      '（默认只放行只读查询命令；确需执行请在契约里写 allowExec:true，或宿主设 DSH_DAG_CHECK_ALLOW_EXEC=1）'
    );
  }
  const root = o.root == null || o.root === '' ? '' : resolvePath(String(o.root));
  for (let i = 1; i < seen.argv.length; i += 1) {
    const a = seen.argv[i];
    for (const cand of extractPathCandidates(a)) {
      if (cand === '') continue;
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(cand)) {
        throw new Error('cmd_exitcode 的参数不允许 .. 路径穿越：' + a);
      }
      if (cand === '~' || cand.startsWith('~/') || cand.startsWith('~\\') || /^[A-Za-z]:[\\/]/.test(cand)) {
        throw new Error('cmd_exitcode 的参数不允许家目录或盘符路径：' + a);
      }
      if (cand.charAt(0) === '/') {
        if (root === '') {
          throw new Error('cmd_exitcode 的参数不允许绝对路径（未提供沙箱根）：' + a);
        }
        const abs = resolvePath(cand);
        if (abs !== root && !abs.startsWith(root + '/')) {
          throw new Error('cmd_exitcode 参数的绝对路径必须位于工作目录内：' + a + ' 不在 ' + root + ' 之内');
        }
      }
    }
  }
  return seen;
}

/**
 * git 参数专项安检：git 虽在只读白名单里，但 git 本身是「命令发射器」——
 * 一个 -c（或连写 -ccore.pager=...）就能改写配置让 git 去执行任意程序；
 * -C <dir> 等带参全局选项还能骗过子命令识别。所以先扫全部危险参数与连写，
 * 再强制子命令前的全局选项只能落在 SAFE_GIT_GLOBAL_FLAGS 内。
 */
export function checkGitArgv(argv) {
  const args = Array.isArray(argv) ? argv.slice(1) : [];
  for (const a of args) {
    if (a === '') continue;
    const flag = a.split('=')[0];
    if (DENIED_GIT_FLAGS.includes(flag) || a.startsWith('-c') || a.startsWith('-C')) {
      throw new Error('git 参数被拒绝（可执行外部程序或越出工作目录）：' + flag);
    }
  }
  let sub = '';
  for (const a of args) {
    if (a === '') continue;
    if (a.charAt(0) === '-') {
      if (!SAFE_GIT_GLOBAL_FLAGS.includes(a)) {
        throw new Error('git 参数被拒绝（子命令前不允许带此全局选项）：' + a);
      }
      continue;
    }
    sub = a;
    break;
  }
  if (!sub) throw new Error('git 只允许只读子命令，当前没有给出子命令');
  if (!READONLY_GIT_SUBCOMMANDS.includes(sub)) {
    throw new Error('git 子命令不在只读白名单里：' + sub + '（允许：' + READONLY_GIT_SUBCOMMANDS.join(' ') + '）');
  }
  return argv;
}

/**
 * 剥掉疑似凭据的环境变量，其余照旧。
 *
 * 只按名字判断（key/token/secret/password/credential/auth/cookie/session），
 * 不做值扫描——值扫描会误伤正常文本。更狠的一层是：shell 与 cmd_exitcode
 * 的白名单里都没有 env，所以模型也没法把整个环境打印出来。
 */
export function scrubbedEnv(base) {
  const src = base || process.env || {};
  const deny = ['key', 'token', 'secret', 'password', 'passwd', 'credential', 'auth', 'cookie', 'session'];
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    const lower = k.toLowerCase();
    if (deny.some((w) => lower.includes(w))) continue;
    out[k] = v;
  }
  return out;
}

export default {
  SHELL_ALLOW,
  SHELL_DENY,
  SHELL_METACHARS,
  READONLY_GIT_SUBCOMMANDS,
  DENIED_GIT_FLAGS,
  CHECK_READONLY_BINS,
  CHECK_EXEC_BINS,
  CHECK_DENY_BINS,
  inspectCommandArgv,
  checkCommandArgv,
  checkGitArgv,
  execAllowed,
  scrubbedEnv,
};
