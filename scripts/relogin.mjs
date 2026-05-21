#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

async function loadConfig() {
  const raw = await readFile(resolve(ROOT, 'config/workers.json'), 'utf8');
  return JSON.parse(raw);
}

function run(cmd, args) {
  console.log(`$ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  return r.status ?? -1;
}

async function main() {
  const id = process.argv[2];
  if (!id) {
    console.error('Usage: node scripts/relogin.mjs <worker-id>');
    process.exit(1);
  }
  const conf = await loadConfig();
  const cfg = conf.workers.find((w) => w.id === id);
  if (!cfg) {
    console.error(`Worker '${id}' not in config/workers.json`);
    process.exit(1);
  }

  console.log(`\nRe-login wallet for ${id}\n`);
  const loginCode = run('docker', ['compose', 'run', '--rm', '-it', id, 'tempo', 'wallet', 'login']);
  if (loginCode !== 0) {
    console.error(`tempo wallet login exited with code ${loginCode}`);
    process.exit(loginCode);
  }

  console.log('\nVerify session:');
  run('docker', ['compose', 'run', '--rm', id, 'tempo', 'wallet', '-t', 'whoami']);

  console.log('\nDone. Restart worker:');
  console.log(`  docker compose up -d ${id}`);
}

main().catch((e) => {
  console.error('relogin error:', e);
  process.exit(1);
});
