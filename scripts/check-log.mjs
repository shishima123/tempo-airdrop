#!/usr/bin/env node
import { readFile, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

async function loadConfig() {
  const raw = await readFile(resolve(ROOT, 'config/workers.json'), 'utf8');
  return JSON.parse(raw);
}

async function listResults(dir, limit = 10) {
  if (!existsSync(dir)) return [];
  const files = await readdir(dir);
  const stats = await Promise.all(
    files.map(async (f) => ({ f, m: (await stat(join(dir, f))).mtimeMs }))
  );
  stats.sort((a, b) => b.m - a.m);
  return stats.slice(0, limit).map((s) => s.f);
}

async function tail(file, lines = 20) {
  if (!existsSync(file)) return '';
  const txt = await readFile(file, 'utf8');
  const arr = txt.split(/\r?\n/).filter(Boolean);
  return arr.slice(-lines).join('\n');
}

async function showWorker(cfg) {
  console.log(`\n=== ${cfg.id} ===`);

  const stateFile = resolve(ROOT, cfg.stateDir, 'current.json');
  if (existsSync(stateFile)) {
    const st = JSON.parse(await readFile(stateFile, 'utf8'));
    console.log(`state: ${st.state}  balance=${st.balance ?? '?'}  when=${st.when}`);
  } else {
    console.log('state: (no state file yet)');
  }

  const logFile = resolve(ROOT, cfg.logsDir, 'payment.log');
  console.log('--- payment.log (last 20) ---');
  const t = await tail(logFile, 20);
  console.log(t || '(empty)');

  const recent = await listResults(resolve(ROOT, cfg.resultsDir), 5);
  console.log('--- last 5 results ---');
  for (const f of recent) {
    const p = resolve(ROOT, cfg.resultsDir, f);
    try {
      const j = JSON.parse(await readFile(p, 'utf8'));
      console.log(`${f}  ok=${j.ok} code=${j.code} task=${j.task}`);
    } catch {
      console.log(`${f}  (unreadable)`);
    }
  }

  const alerts = await listResults(resolve(ROOT, cfg.alertsDir), 5);
  if (alerts.length) {
    console.log('--- last 5 alerts ---');
    for (const f of alerts) console.log(`  ${f}`);
  }
}

async function main() {
  const arg = process.argv[2] || 'all';
  const conf = await loadConfig();
  const workers = arg === 'all' ? conf.workers : conf.workers.filter((w) => w.id === arg);
  if (!workers.length) {
    console.error(`No worker matched '${arg}'. Available: ${conf.workers.map((w) => w.id).join(', ')}`);
    process.exit(1);
  }
  for (const cfg of workers) await showWorker(cfg);
}

main().catch((e) => {
  console.error('check-log error:', e);
  process.exit(1);
});
