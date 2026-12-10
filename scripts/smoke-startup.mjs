#!/usr/bin/env node
import { spawn } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 500;

function parseArgs(argv) {
  const options = { name: 'service', timeout: DEFAULT_TIMEOUT_MS };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === '--command' || flag === '--url' || flag === '--name') {
      if (value === undefined) throw new Error(`Missing value for ${flag}`);
      options[flag.slice(2)] = value;
      index += 1;
    } else if (flag === '--timeout') {
      options.timeout = Number(value);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (!options.command) throw new Error('--command is required');
  if (!options.url) throw new Error('--url is required');
  return options;
}

async function isHealthy(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function main() {
  const { command, url, name, timeout } = parseArgs(process.argv.slice(2));
  const output = [];
  // `detached` makes the child a process-group leader so the whole shell tree
  // can be terminated; otherwise a shell wrapper can outlive SIGTERM and keep
  // the CI step alive.
  const child = spawn(command, { shell: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const record = (chunk) => {
    output.push(chunk.toString());
    if (output.length > 200) output.shift();
  };
  child.stdout.on('data', record);
  child.stderr.on('data', record);

  let exited = false;
  let stopping = false;
  child.on('exit', (code, signal) => {
    exited = true;
    if (!stopping && code !== 0) {
      console.error(`[smoke:${name}] process exited early (code=${code}, signal=${signal})`);
      console.error(output.join(''));
    }
  });

  const deadline = Date.now() + timeout;
  let healthy = false;
  while (Date.now() < deadline) {
    if (exited) break;
    if (await isHealthy(url)) {
      healthy = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  stopping = true;
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  }
  await new Promise((resolve) => {
    if (exited) resolve();
    else child.once('exit', resolve);
    setTimeout(resolve, 5_000);
  });

  if (!healthy) {
    console.error(`[smoke:${name}] ${url} did not become healthy within ${timeout}ms`);
    console.error(output.join(''));
    process.exit(1);
  }
  console.log(`[smoke:${name}] ${url} responded before the ${timeout}ms deadline`);
  process.exit(0);
}

await main();
