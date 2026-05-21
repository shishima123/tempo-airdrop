#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

const WORKER_PROFILES = {
  'worker-01': { minInterval: 30, maxInterval: 120, startupDelay: 0 },
  'worker-02': { minInterval: 30, maxInterval: 120, startupDelay: [10, 25] },
};

const WORKER_SCHEDULE = {
  'worker-01': { start: 8,  end: 17 },
  'worker-02': { start: 17, end: 3  },
};

const TZ_OFFSET_HOURS = 7;

const WORKER_ID = process.env.WORKER_ID;
if (!WORKER_ID) {
  console.error('[scheduler] Missing WORKER_ID env');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const pickOne = (arr) => arr[Math.floor(Math.random() * arr.length)];

function nowLocal() {
  const d = new Date();
  return new Date(d.getTime() + TZ_OFFSET_HOURS * 3600 * 1000);
}

function isWithinSchedule(schedule) {
  if (!schedule) return true;
  const h = nowLocal().getUTCHours();
  const { start, end } = schedule;
  if (start === end) return true;
  if (start < end) return h >= start && h < end;
  return h >= start || h < end;
}

function minutesUntilStart(schedule) {
  if (!schedule) return 0;
  const t = nowLocal();
  const h = t.getUTCHours();
  const m = t.getUTCMinutes();
  let delta = (schedule.start - h) * 60 - m;
  if (delta <= 0) delta += 24 * 60;
  return delta;
}

async function ensureDirs(cfg) {
  const dirs = [cfg.stateDir, cfg.logsDir, cfg.resultsDir, cfg.alertsDir, cfg.payloadsDir];
  for (const d of dirs) {
    if (!d) continue;
    const abs = resolve(ROOT, d);
    if (!existsSync(abs)) await mkdir(abs, { recursive: true });
  }
}

function runCmd(cmd, args, { input, env, timeoutMs = 120000 } = {}) {
  return new Promise((resolveP) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, ...(env || {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveP({ code: code ?? -1, stdout, stderr });
    });
    if (input != null) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

function deepClone(v) { return JSON.parse(JSON.stringify(v)); }

function applyRandomize(task) {
  const payload = deepClone(task.payload ?? {});
  const rand = task.randomize ?? {};
  for (const key of Object.keys(rand)) {
    const choices = rand[key];
    if (Array.isArray(choices) && choices.length > 0) {
      payload[key] = pickOne(choices);
    }
  }
  return payload;
}

function parseUsdcBalance(s) {
  if (!s) return null;
  const m = s.match(/([0-9]+(?:\.[0-9]+)?)\s*USDC/i) || s.match(/\bbalance\b[^0-9]*([0-9]+(?:\.[0-9]+)?)/i);
  if (m) return parseFloat(m[1]);
  return null;
}

async function checkBalance() {
  const res = await runCmd('tempo', ['wallet', '-t', 'balance']);
  const usdc = parseUsdcBalance(res.stdout) ?? parseUsdcBalance(res.stderr);
  return { raw: res.stdout || res.stderr, usdc };
}

async function callTempo(task, payload, cfg) {
  const method = (task.method || 'POST').toUpperCase();
  const args = ['request', '-t', '-X', method];
  if (method !== 'GET') {
    args.push('-H', 'Content-Type: application/json');
    args.push('-d', JSON.stringify(payload));
  } else {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(payload)) {
      qs.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    const sep = task.url.includes('?') ? '&' : '?';
    args.push(task.url + (qs.toString() ? sep + qs.toString() : ''));
    return runCmd('tempo', args, { timeoutMs: 180000 });
  }
  args.push(task.url);
  return runCmd('tempo', args, { timeoutMs: 180000 });
}

async function writeJson(file, obj) {
  await writeFile(file, JSON.stringify(obj, null, 2), 'utf8');
}

async function logLine(file, line) {
  await appendFile(file, `[${new Date().toISOString()}] ${line}\n`, 'utf8');
}

function tsTag() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function loadWorkerConfig() {
  const raw = await readFile(resolve(ROOT, 'config/workers.json'), 'utf8');
  const conf = JSON.parse(raw);
  const cfg = conf.workers.find((w) => w.id === WORKER_ID);
  if (!cfg) throw new Error(`Worker ${WORKER_ID} not found in config/workers.json`);
  return cfg;
}

async function loadTasks(cfg) {
  const file = resolve(ROOT, cfg.tasksFile || `./scripts/tasks-${cfg.id}.json`);
  const raw = await readFile(file, 'utf8');
  return JSON.parse(raw);
}

async function pollJob(jobId) {
  const args = ['request', '-t', '-X', 'GET', `https://your-tempo-proxy.example.com/jobs/${jobId}`];
  for (let i = 0; i < 20; i++) {
    await sleep(5000);
    const res = await runCmd('tempo', args, { timeoutMs: 60000 });
    try {
      const j = JSON.parse(res.stdout);
      if (j.status === 'done' || j.status === 'failed') return res;
    } catch {}
  }
  return { code: -1, stdout: '', stderr: 'job polling timeout' };
}

async function runOneTask(task, cfg) {
  const payload = applyRandomize(task);
  const stamp = tsTag();
  const payloadFile = resolve(ROOT, cfg.payloadsDir, `${task.id}_${stamp}.json`);
  const resultFile  = resolve(ROOT, cfg.resultsDir,  `${task.id}_${stamp}.json`);
  const logFile     = resolve(ROOT, cfg.logsDir,     'payment.log');

  await writeJson(payloadFile, { task: task.id, name: task.name, url: task.url, method: task.method, payload });

  console.log(`[${WORKER_ID}] -> ${task.id} (${task.name})`);
  const res = await callTempo(task, payload, cfg);

  let parsed = null;
  try { parsed = JSON.parse(res.stdout); } catch {}

  let finalOutput = parsed ?? res.stdout;

  if (task.pollJob && parsed && parsed.jobId) {
    console.log(`[${WORKER_ID}]    polling job ${parsed.jobId}`);
    const jobRes = await pollJob(parsed.jobId);
    try { finalOutput = JSON.parse(jobRes.stdout); } catch { finalOutput = jobRes.stdout; }
  }

  const ok = res.code === 0;
  await writeJson(resultFile, {
    ok,
    code: res.code,
    task: task.id,
    payloadFile,
    stderr: res.stderr || undefined,
    output: finalOutput,
  });
  await logLine(logFile, `${task.id} code=${res.code} ${ok ? 'OK' : 'ERR'}`);
  if (!ok) console.warn(`[${WORKER_ID}]    ERR code=${res.code}: ${(res.stderr || '').slice(0, 200)}`);
  return ok;
}

async function writeAlert(cfg, kind, message, extra = {}) {
  const file = resolve(ROOT, cfg.alertsDir, `${kind}_${tsTag()}.json`);
  await writeJson(file, { kind, message, when: new Date().toISOString(), ...extra });
  console.warn(`[${WORKER_ID}] ALERT(${kind}): ${message}`);
}

async function writeState(cfg, state) {
  const file = resolve(ROOT, cfg.stateDir, 'current.json');
  await writeJson(file, { ...state, when: new Date().toISOString() });
}

async function main() {
  const cfg = await loadWorkerConfig();
  await ensureDirs(cfg);
  const tasks = await loadTasks(cfg);
  if (!tasks.length) {
    console.error(`[${WORKER_ID}] no tasks configured`);
    process.exit(1);
  }

  const profile = WORKER_PROFILES[WORKER_ID] || { minInterval: 30, maxInterval: 120, startupDelay: 0 };
  const schedule = WORKER_SCHEDULE[WORKER_ID];
  const balCfg = cfg.balance || { lowThresholdUsdc: 1.0, stopThresholdUsdc: 0.25, checkEveryNTasks: 5 };

  console.log(`[${WORKER_ID}] start. tasks=${tasks.length} interval=${profile.minInterval}-${profile.maxInterval}min schedule=${schedule ? schedule.start + '-' + schedule.end : '24h'}`);

  let startupDelay = profile.startupDelay;
  if (Array.isArray(startupDelay)) startupDelay = rand(startupDelay[0], startupDelay[1]);
  if (startupDelay > 0) {
    console.log(`[${WORKER_ID}] startup delay ${Math.round(startupDelay)} min`);
    await sleep(startupDelay * 60 * 1000);
  }

  const bal0 = await checkBalance();
  console.log(`[${WORKER_ID}] initial balance: ${bal0.usdc ?? '?'} USDC`);
  await writeState(cfg, { state: 'starting', balance: bal0.usdc });
  if (bal0.usdc != null && bal0.usdc < balCfg.stopThresholdUsdc) {
    await writeAlert(cfg, 'balance-critical', `Balance ${bal0.usdc} USDC < stop ${balCfg.stopThresholdUsdc}`, { balance: bal0.usdc });
  }

  let counter = 0;
  while (true) {
    try {
      if (!isWithinSchedule(schedule)) {
        const mins = minutesUntilStart(schedule);
        console.log(`[${WORKER_ID}] outside working hours, sleeping ~${mins} min`);
        await writeState(cfg, { state: 'idle-off-hours', nextWakeMin: mins });
        await sleep(Math.min(mins, 60) * 60 * 1000);
        continue;
      }

      if (counter % balCfg.checkEveryNTasks === 0) {
        const b = await checkBalance();
        await writeState(cfg, { state: 'checking', balance: b.usdc });
        if (b.usdc != null) {
          if (b.usdc < balCfg.stopThresholdUsdc) {
            await writeAlert(cfg, 'balance-critical', `Balance ${b.usdc} USDC, halting tasks`, { balance: b.usdc });
            await sleep(30 * 60 * 1000);
            continue;
          }
          if (b.usdc < balCfg.lowThresholdUsdc) {
            await writeAlert(cfg, 'balance-low', `Balance ${b.usdc} USDC below low threshold`, { balance: b.usdc });
          }
        }
      }

      const task = pickOne(tasks);
      await writeState(cfg, { state: 'running', task: task.id });
      await runOneTask(task, cfg);
      counter += 1;

      const wait = rand(profile.minInterval, profile.maxInterval);
      console.log(`[${WORKER_ID}] sleep ${wait.toFixed(1)} min until next task`);
      await writeState(cfg, { state: 'sleeping', nextInMin: wait });
      await sleep(wait * 60 * 1000);
    } catch (e) {
      console.error(`[${WORKER_ID}] loop error:`, e?.message || e);
      await writeAlert(cfg, 'loop-error', String(e?.message || e));
      await sleep(60 * 1000);
    }
  }
}

main().catch((e) => {
  console.error(`[${WORKER_ID}] fatal:`, e);
  process.exit(1);
});
