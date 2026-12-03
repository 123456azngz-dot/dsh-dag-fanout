import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/index.js';

function creds() {
  const text = readFileSync(join(homedir(), '.dsh', '.credentials.yaml'), 'utf8');
  const m = /^\s*BENDI_API_KEY\s*:\s*(.+)$/m.exec(text);
  return m ? m[1].trim().replace(/^['\"]|['\"]$/g, '') : '';
}

const registry = [];
const ctx = {
  tools: { register(t) { registry.push(t); } },
  reflect: { get: (n) => (n === 'credentials' ? { resolve: async () => ({ value: creds(), source: 'file' }) } : undefined) },
  inject: () => {},
  effect: () => {},
};
apply(ctx);
console.log('registered:', registry.map((t) => t.name).join(', '));

const call = async (name, args) => registry.find((t) => t.name === name).execute(args, {});

const plan = await call('dag_plan', { task: '为一个命令行待办工具写 README 简介：一段概述、三条特性、一个使用示例。', maxNodes: 3 });
console.log('PLAN ok=', plan.ok, plan.ok ? 'planPath=' + plan.planPath : 'error=' + plan.error);
if (!plan.ok) process.exit(1);
console.log(plan.table);

const run = await call('dag_run', { planPath: plan.planPath });
console.log('RUN ok=', run.ok, 'runId=', run.runId, 'status=', run.status, 'calls=', run.calls, 'ms=', run.durationMs, run.error || '');
console.log(run.summary || '');

const st = await call('dag_status', { runId: run.runId });
console.log('STATUS ok=', st.ok);
console.log(st.text || st.error);

const list = await call('dag_status', {});
console.log('LIST ok=', list.ok);
console.log(list.text || list.error);
const firstNode = (run.summary || '').match(/\| ([A-Za-z0-9_-]+) \(/);
if (firstNode) {
  const node = await call('dag_status', { runId: run.runId, node: firstNode[1] });
  console.log('NODE ok=', node.ok);
  console.log((node.text || node.error || '').slice(0, 400));
}
