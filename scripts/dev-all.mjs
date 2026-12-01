import { Buffer } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import console from 'node:console';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, URL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');

const DEFAULT_INFRA_TIMEOUT_MS = Number(process.env.DEV_ALL_INFRA_TIMEOUT_MS ?? 120_000);
const DEFAULT_POLL_INTERVAL_MS = Number(process.env.DEV_ALL_POLL_INTERVAL_MS ?? 1_500);
const DEFAULT_APP_READY_TIMEOUT_MS = Number(process.env.DEV_ALL_APP_TIMEOUT_MS ?? 90_000);
const DEFAULT_SHUTDOWN_GRACE_MS = Number(process.env.DEV_ALL_SHUTDOWN_GRACE_MS ?? 5_000);
export const FIXED_WEB_PORT = 3000;
export const DEFAULT_API_PORT = 4000;

const DESTRUCTIVE_SQL_PATTERNS = [
  { label: 'DROP DATABASE', re: /\bDROP\s+DATABASE\b/i },
  { label: 'DROP TABLE', re: /\bDROP\s+TABLE\b/i },
  { label: 'TRUNCATE', re: /\bTRUNCATE\b/i },
];

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const FORBIDDEN_DB_NAME_RE = /(prod|production|staging)/i;

export function pnpmExecutable(platform = process.platform) {
  return platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
}

export function parseDotEnv(content) {
  const vars = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}

export function loadEffectiveEnv(rootDir = REPO_ROOT, baseEnv = process.env) {
  const envPath = path.join(rootDir, '.env');
  const fileVars = existsSync(envPath) ? parseDotEnv(readFileSync(envPath, 'utf8')) : {};
  // Process env takes precedence over .env, matching dotenv's default behavior.
  return { ...fileVars, ...baseEnv };
}

export function parseComposePublishedPort(output) {
  const line = String(output ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(Boolean);
  if (!line) return null;
  const match = line.match(/^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/);
  if (!match) return null;
  return { host: match[1] ?? match[2], port: Number(match[3]) };
}

export function verifyLocalDatabaseTarget({
  databaseUrl,
  expectedPort,
  expectedDb = 'omnihub',
}) {
  if (!databaseUrl || typeof databaseUrl !== 'string') {
    throw new Error('DATABASE_URL is missing. Configure .env before running pnpm dev:all.');
  }
  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid URL (credentials redacted).');
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(`Unsupported DATABASE_URL protocol "${parsed.protocol}". Expected postgresql:.`);
  }
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port ? Number(parsed.port) : 5432;
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));

  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `Refusing to run migrations against non-local database host "${host}". Only loopback local Docker development databases are permitted.`,
    );
  }
  if (!database || FORBIDDEN_DB_NAME_RE.test(database)) {
    throw new Error(
      `Refusing to run migrations against database "${database || '(empty)'}". Expected local development database "${expectedDb}".`,
    );
  }
  if (expectedDb && database !== expectedDb) {
    throw new Error(
      `Database name mismatch: DATABASE_URL targets "${database}", but Compose service "postgres" serves "${expectedDb}".`,
    );
  }
  if (expectedPort !== undefined && port !== expectedPort) {
    throw new Error(
      `Database port mismatch: DATABASE_URL targets port ${port}, but Compose service "postgres" publishes port ${expectedPort}.`,
    );
  }

  return { host, port, database };
}

export function stripSqlComments(sql) {
  return String(sql)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ');
}

export function inspectPendingMigrationsSql(migrationsDir, pendingNames) {
  const violations = [];
  for (const name of pendingNames) {
    const filePath = path.join(migrationsDir, name, 'migration.sql');
    if (!existsSync(filePath)) {
      throw new Error(`Pending migration SQL file not found: prisma/migrations/${name}/migration.sql`);
    }
    const cleaned = stripSqlComments(readFileSync(filePath, 'utf8'));
    for (const pattern of DESTRUCTIVE_SQL_PATTERNS) {
      if (pattern.re.test(cleaned)) {
        violations.push({ migration: name, rule: pattern.label });
      }
    }
  }
  return violations;
}

export function parseMigrationStatus(stdout, stderr = '') {
  const combined = `${stdout ?? ''}\n${stderr ?? ''}`;
  if (/Database schema is up to date!?/i.test(combined)) {
    return { status: 'up_to_date', pending: [] };
  }
  if (/Following migrations? (?:have|has) failed/i.test(combined)) {
    return { status: 'failed', pending: [] };
  }
  const pendingHeader = /Following migrations? (?:have|has) not yet been applied:/i.exec(combined);
  if (pendingHeader) {
    const tail = combined.slice(pendingHeader.index + pendingHeader[0].length);
    const pending = [];
    for (const rawLine of tail.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        if (pending.length > 0) break;
        continue;
      }
      if (/^To apply/i.test(trimmed)) break;
      if (/^[0-9]{8,}[A-Za-z0-9_-]*$/.test(trimmed)) {
        pending.push(trimmed);
      }
    }
    if (pending.length > 0) {
      return { status: 'pending', pending };
    }
  }
  return { status: 'unknown', pending: [] };
}

export function runSyncCommand(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: options.env ?? process.env,
    encoding: 'utf8',
    shell: options.shell ?? false,
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error,
  };
}

export function runStreamingCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      shell: options.shell ?? false,
      stdio: 'inherit',
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolve(0);
      else {
        reject(
          new Error(
            `${options.label ?? command} exited with ${code !== null ? `code ${code}` : `signal ${signal ?? 'unknown'}`}`,
          ),
        );
      }
    });
  });
}

export async function waitForServiceReadiness({
  service,
  label,
  getContainerState,
  runActiveProbe,
  timeoutMs = DEFAULT_INFRA_TIMEOUT_MS,
  intervalMs = DEFAULT_POLL_INTERVAL_MS,
  log = console.log,
  sleep = delay,
}) {
  log(`[${service}] Waiting for ${label} readiness...`);
  const deadline = Date.now() + timeoutMs;
  let lastState = 'unknown';

  while (Date.now() <= deadline) {
    const state = await getContainerState();
    const stateDesc = `${state.status ?? 'unknown'}/${state.health ?? 'none'}`;
    if (stateDesc !== lastState) {
      lastState = stateDesc;
      if (state.health === 'starting') {
        log(`[${service}] Container is starting...`);
      }
    }

    if (state.status === 'exited' || state.status === 'dead' || state.status === 'missing') {
      throw new Error(`[${service}] Container is ${state.status}; cannot continue.`);
    }
    if (state.health === 'unhealthy') {
      throw new Error(`[${service}] Container reported health status "unhealthy".`);
    }

    const healthReady = state.health === 'healthy' || (state.status === 'running' && state.health === 'none');
    if (healthReady) {
      const probeOk = await runActiveProbe();
      if (probeOk) {
        log(`[${service}] ${label} is healthy.`);
        return;
      }
    }

    if (Date.now() + intervalMs > deadline) break;
    await sleep(intervalMs);
  }

  throw new Error(
    `[${service}] Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${label} readiness (last state: ${lastState}).`,
  );
}

export function isPortInUse(port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const socket = new net.Socket();
    let settled = false;
    const done = inUse => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(500);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

export function findPortOwner(port, platform = process.platform, runner = runSyncCommand) {
  if (platform === 'win32') {
    const psScript = [
      `$c = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
      'if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; Write-Output "$($c.OwningProcess)|$($p.ProcessName)" }',
    ].join('; ');
    const res = runner('powershell.exe', ['-NoProfile', '-Command', psScript]);
    if (res.status === 0 && res.stdout.trim()) {
      const [pidStr, name] = res.stdout.trim().split('|');
      const pid = Number(pidStr);
      if (Number.isInteger(pid) && pid > 0) {
        return { pid, processName: name || 'unknown' };
      }
    }
    return null;
  }

  const lsof = runner('lsof', ['-nP', `-iTCP:${Number(port)}`, '-sTCP:LISTEN', '-Fpc']);
  if (lsof.status === 0 && lsof.stdout.trim()) {
    let pid;
    let processName = 'unknown';
    for (const line of lsof.stdout.split(/\r?\n/)) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      if (line.startsWith('c')) processName = line.slice(1);
    }
    if (pid) return { pid, processName };
  }
  return null;
}

export async function verifyRequiredPortsFree(
  ports,
  {
    checkInUse = isPortInUse,
    lookupOwner = findPortOwner,
    log = console.log,
  } = {},
) {
  log(`[ports] Checking required ports (${ports.map(p => `${p.port}/${p.name}`).join(', ')})...`);
  const conflicts = [];
  for (const entry of ports) {
    const [v4, v6] = await Promise.all([
      checkInUse(entry.port, '127.0.0.1'),
      checkInUse(entry.port, '::1'),
    ]);
    if (v4 || v6) {
      const owner = lookupOwner(entry.port);
      conflicts.push({ ...entry, owner });
    }
  }
  if (conflicts.length > 0) {
    const details = conflicts
      .map(c =>
        c.owner
          ? `port ${c.port} (${c.name}) is held by PID ${c.owner.pid} (${c.owner.processName})`
          : `port ${c.port} (${c.name}) is already in use (owner unknown)`,
      )
      .join('; ');
    throw new Error(
      `Required port conflict detected: ${details}. Stop the conflicting process manually and retry pnpm dev:all.`,
    );
  }
  log('[ports] Required ports are available.');
}

export function createStreamLinePrefixer(name, targetStream, recentErr, onLine) {
  let remainder = '';

  const emitLine = line => {
    if (line.length === 0) return;
    targetStream.write(`[${name}] ${line}\n`);
    if (recentErr) {
      recentErr.push(line);
      if (recentErr.length > 8) recentErr.shift();
    }
    if (onLine) onLine(line);
  };

  return {
    write(chunk) {
      const text = remainder + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      const parts = text.split(/\r?\n/);
      remainder = parts.pop() ?? '';
      for (const line of parts) {
        emitLine(line);
      }
    },
    flush() {
      if (remainder.length > 0) {
        const finalLine = remainder;
        remainder = '';
        emitLine(finalLine);
      }
    },
  };
}

export function prefixStreamChunk(name, chunk, targetStream, recentErr, onLine) {
  const prefixer = createStreamLinePrefixer(name, targetStream, recentErr, onLine);
  prefixer.write(chunk);
  prefixer.flush();
}

export function detectFatalServiceLine(serviceName, line) {
  if (serviceName !== 'api') return null;
  if (/"code"\s*:\s*"API_START_FAILED"/.test(line) || /\blisten\s+EADDRINUSE\b/i.test(line)) {
    return `${serviceName} reported fatal startup error: ${line.trim()}`;
  }
  return null;
}

export function terminateProcessTree(pid, { force = false, platform = process.platform, runner = runSyncCommand } = {}) {
  if (!pid) return;
  if (platform === 'win32') {
    const args = ['/pid', String(pid), '/T', ...(force ? ['/F'] : [])];
    runner('taskkill', args, { stdio: 'ignore' });
    return;
  }
  const signal = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}

export async function stopManagedServices(
  services,
  {
    graceMs = DEFAULT_SHUTDOWN_GRACE_MS,
    platform = process.platform,
    terminate = terminateProcessTree,
    log = console.log,
  } = {},
) {
  await Promise.all(
    services.map(
      svc =>
        new Promise(resolve => {
          const child = svc.child;
          const cleanup = () => {
            child.stdout?.destroy();
            child.stderr?.destroy();
            resolve();
          };
          if (!child || child.exitCode !== null || child.signalCode !== null) {
            cleanup();
            return;
          }
          const forceTimer = globalThis.setTimeout(() => {
            log(`[shutdown] Force-stopping ${svc.name} process tree (PID ${child.pid}) after graceful timeout...`);
            terminate(child.pid, { force: true, platform });
            globalThis.setTimeout(cleanup, 1_000).unref?.();
          }, graceMs);
          child.once('exit', () => {
            globalThis.clearTimeout(forceTimer);
            cleanup();
          });
          terminate(child.pid, { force: false, platform });
        }),
    ),
  );
}

export function isValidApiHealthResponse(response, bodyText) {
  if (!response || response.status !== 200) return false;
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (!/application\/json/i.test(contentType)) return false;
  try {
    const data = JSON.parse(bodyText);
    return data?.status === 'ok';
  } catch {
    return false;
  }
}

export function isValidApiReadyResponse(response, bodyText) {
  if (!response || response.status !== 200) return false;
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (!/application\/json/i.test(contentType)) return false;
  try {
    const data = JSON.parse(bodyText);
    return data?.database === 'ok' && data?.redis === 'ok' && data?.realtime === 'ok';
  } catch {
    return false;
  }
}

export async function waitForHttpEndpoint(
  url,
  services,
  {
    timeoutMs = DEFAULT_APP_READY_TIMEOUT_MS,
    intervalMs = 500,
    fetchImpl = globalThis.fetch,
    sleep = delay,
    validateResponse,
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus;
  let lastError;

  while (Date.now() <= deadline) {
    for (const svc of services) {
      if (svc.fatalError) {
        throw new Error(svc.fatalError);
      }
      if (svc.exitInfo) {
        const tail = svc.recentErr.length ? ` stderr=[${svc.recentErr.join(' | ')}]` : '';
        throw new Error(`${svc.exitInfo}${tail}`);
      }
    }
    try {
      const response = await fetchImpl(url, { signal: globalThis.AbortSignal.timeout(2_500) });
      lastStatus = response.status;
      if (validateResponse) {
        const bodyText = await response.text();
        if (validateResponse(response, bodyText)) return;
        lastError = `unexpected response (status=${response.status}, contentType=${response.headers?.get?.('content-type') ?? 'none'})`;
      } else if (response.status === 200) {
        return;
      }
    } catch (error) {
      lastError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    }
    if (Date.now() + intervalMs > deadline) break;
    await sleep(intervalMs);
  }

  throw new Error(
    `Timed out waiting for ${url} (lastStatus=${lastStatus ?? 'none'}, lastError=${lastError ?? 'none'})`,
  );
}

export function resolveDevPorts(env = {}) {
  const webPort = FIXED_WEB_PORT;

  if (env.WEB_PORT !== undefined) {
    const rawWeb = String(env.WEB_PORT).trim();
    if (rawWeb !== String(FIXED_WEB_PORT)) {
      throw new Error(
        `Invalid WEB_PORT="${env.WEB_PORT}": @omnihub/web pins --port ${FIXED_WEB_PORT} in apps/web/package.json. Unset WEB_PORT or set WEB_PORT=${FIXED_WEB_PORT}.`,
      );
    }
  }

  let apiPort = DEFAULT_API_PORT;
  const hasApiPort = env.API_PORT !== undefined;
  const hasPort = env.PORT !== undefined;
  if (hasApiPort || hasPort) {
    const sourceName = hasApiPort ? 'API_PORT' : 'PORT';
    const rawApi = hasApiPort ? env.API_PORT : env.PORT;
    const trimmed = String(rawApi).trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(
        `Invalid ${sourceName}="${rawApi}": expected an integer port between 1 and 65535.`,
      );
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new Error(
        `Invalid ${sourceName}="${rawApi}": port must be an integer between 1 and 65535.`,
      );
    }
    if (parsed === webPort) {
      throw new Error(
        `Invalid ${sourceName}=${parsed}: API port cannot equal fixed Web port ${webPort}.`,
      );
    }
    apiPort = parsed;
  }

  return { apiPort, webPort };
}

export function buildServiceEnv(
  serviceName,
  baseEnv = process.env,
  { apiPort = DEFAULT_API_PORT, webPort = FIXED_WEB_PORT } = {},
) {
  const isolated = { ...baseEnv };
  if (serviceName === 'web') {
    return { ...isolated, PORT: String(webPort) };
  }
  if (serviceName === 'api') {
    return { ...isolated, PORT: String(apiPort) };
  }
  delete isolated.PORT;
  return isolated;
}

export function createDefaultDeps({
  rootDir = REPO_ROOT,
  platform = process.platform,
  baseEnv = process.env,
  env = loadEffectiveEnv(rootDir, baseEnv),
} = {}) {
  const pnpm = pnpmExecutable(platform);
  const shellForPnpm = platform === 'win32';
  const { apiPort, webPort } = resolveDevPorts(env);

  return {
    rootDir,
    platform,
    env,
    pnpm,
    apiPort,
    webPort,
    log: console.log,
    errorLog: console.error,
    checkDockerDaemon() {
      const res = runSyncCommand('docker', ['info', '--format', '{{.ServerVersion}}'], { cwd: rootDir, env });
      if (res.status !== 0) {
        throw new Error(
          'Docker daemon is not reachable. Please start Docker Desktop, wait until the engine is running, and re-run pnpm.cmd dev:all.',
        );
      }
      return res.stdout.trim();
    },
    async startInfrastructure() {
      await runStreamingCommand(pnpm, ['infra:up'], {
        cwd: rootDir,
        env,
        shell: shellForPnpm,
        label: 'pnpm infra:up',
      });
    },
    resolveComposeContainerId(service) {
      const res = runSyncCommand('docker', ['compose', 'ps', '-q', service], { cwd: rootDir, env });
      if (res.status !== 0 || !res.stdout.trim()) {
        throw new Error(`Docker Compose service "${service}" container could not be resolved.`);
      }
      return res.stdout.trim().split(/\r?\n/)[0].trim();
    },
    getContainerState(containerId) {
      const res = runSyncCommand(
        'docker',
        ['inspect', '--format', '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}', containerId],
        { cwd: rootDir, env },
      );
      if (res.status !== 0 || !res.stdout.trim()) {
        return { status: 'missing', health: 'none' };
      }
      const [status, health] = res.stdout.trim().split('|');
      return { status, health };
    },
    probePostgres(containerId) {
      const res = runSyncCommand(
        'docker',
        ['exec', containerId, 'pg_isready', '-U', 'omnihub', '-d', 'omnihub'],
        { cwd: rootDir, env },
      );
      return res.status === 0;
    },
    probeRedis(containerId) {
      const res = runSyncCommand(
        'docker',
        ['exec', containerId, 'redis-cli', 'ping'],
        { cwd: rootDir, env },
      );
      return res.status === 0 && res.stdout.trim() === 'PONG';
    },
    getPublishedPostgresPort() {
      const res = runSyncCommand('docker', ['compose', 'port', 'postgres', '5432'], { cwd: rootDir, env });
      if (res.status !== 0) {
        throw new Error('Could not determine published port for Docker Compose service "postgres".');
      }
      const parsed = parseComposePublishedPort(res.stdout);
      if (!parsed) {
        throw new Error(`Unexpected docker compose port output for postgres: "${res.stdout.trim()}"`);
      }
      return parsed;
    },
    async generatePrismaClient() {
      await runStreamingCommand(pnpm, ['db:generate'], {
        cwd: rootDir,
        env,
        shell: shellForPnpm,
        label: 'pnpm db:generate',
      });
    },
    checkPrismaMigrationStatus() {
      return runSyncCommand(pnpm, ['exec', 'prisma', 'migrate', 'status'], {
        cwd: rootDir,
        env,
        shell: shellForPnpm,
      });
    },
    inspectPendingMigrations(pendingNames) {
      return inspectPendingMigrationsSql(path.join(rootDir, 'prisma', 'migrations'), pendingNames);
    },
    async deployMigrations() {
      await runStreamingCommand(pnpm, ['db:migrate'], {
        cwd: rootDir,
        env,
        shell: shellForPnpm,
        label: 'pnpm db:migrate',
      });
    },
    async buildContracts() {
      await runStreamingCommand(pnpm, ['--filter', '@omnihub/contracts', 'build'], {
        cwd: rootDir,
        env,
        shell: shellForPnpm,
        label: 'pnpm --filter @omnihub/contracts build',
      });
      const jsArtifact = path.join(rootDir, 'packages', 'contracts', 'dist', 'index.js');
      const dtsArtifact = path.join(rootDir, 'packages', 'contracts', 'dist', 'index.d.ts');
      if (!existsSync(jsArtifact) || !existsSync(dtsArtifact)) {
        throw new Error('Contracts build completed but expected dist artifacts (index.js, index.d.ts) are missing.');
      }
    },
    async checkPorts() {
      await verifyRequiredPortsFree(
        [
          { name: 'web', port: webPort },
          { name: 'api', port: apiPort },
        ],
        { log: console.log },
      );
    },
    spawnAppServices() {
      const specs = [
        { name: 'api', args: ['--filter', '@omnihub/api', 'dev'] },
        { name: 'web', args: ['--filter', '@omnihub/web', 'dev'] },
        { name: 'worker', args: ['worker'] },
      ];
      return specs.map(spec => {
        const child = spawn(pnpm, spec.args, {
          cwd: rootDir,
          env: buildServiceEnv(spec.name, baseEnv, { apiPort, webPort }),
          shell: shellForPnpm,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: platform !== 'win32',
        });
        const managed = { name: spec.name, child, exitInfo: null, fatalError: null, exitCode: null, signal: null, recentErr: [] };
        const checkFatalLine = line => {
          if (!managed.fatalError) {
            const fatal = detectFatalServiceLine(spec.name, line);
            if (fatal) managed.fatalError = fatal;
          }
        };
        const stdoutPrefixer = createStreamLinePrefixer(spec.name, process.stdout, null, checkFatalLine);
        const stderrPrefixer = createStreamLinePrefixer(spec.name, process.stderr, managed.recentErr, checkFatalLine);
        child.stdout?.on('data', chunk => stdoutPrefixer.write(chunk));
        child.stdout?.on('end', () => stdoutPrefixer.flush());
        child.stderr?.on('data', chunk => stderrPrefixer.write(chunk));
        child.stderr?.on('end', () => stderrPrefixer.flush());
        child.on('exit', (code, signal) => {
          managed.exitCode = code;
          managed.signal = signal;
          managed.exitInfo = `${spec.name} exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
        });
        return managed;
      });
    },
    async waitForAppEndpoints(services) {
      const apiBase = `http://127.0.0.1:${apiPort}`;
      const webBase = `http://127.0.0.1:${webPort}`;
      console.log(`[ready] Waiting for ${apiBase}/health...`);
      await waitForHttpEndpoint(`${apiBase}/health`, services, { validateResponse: isValidApiHealthResponse });
      console.log(`[ready] Waiting for ${apiBase}/ready...`);
      await waitForHttpEndpoint(`${apiBase}/ready`, services, { validateResponse: isValidApiReadyResponse });
      console.log(`[ready] Waiting for ${webBase}...`);
      await waitForHttpEndpoint(webBase, services);
      console.log(`[ready] OMNIHUB is ready: Web=${webBase} | API=${apiBase} | Outbox Worker running. Press Ctrl+C to stop app processes (PostgreSQL & Redis stay running).`);
    },
    async stopServices(services) {
      await stopManagedServices(services, { platform, log: console.log });
    },
  };
}

export async function runPreparationPhase(deps) {
  const { log } = deps;

  log('[infra] Checking Docker daemon...');
  const dockerVersion = deps.checkDockerDaemon();
  log(`[infra] Docker daemon is ready (Engine ${dockerVersion || 'running'}).`);

  log('[infra] Starting PostgreSQL and Redis via pnpm infra:up...');
  await deps.startInfrastructure();

  const postgresContainer = deps.resolveComposeContainerId('postgres');
  await waitForServiceReadiness({
    service: 'postgres',
    label: 'PostgreSQL',
    getContainerState: () => deps.getContainerState(postgresContainer),
    runActiveProbe: () => deps.probePostgres(postgresContainer),
    timeoutMs: deps.infraTimeoutMs ?? DEFAULT_INFRA_TIMEOUT_MS,
    intervalMs: deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    log,
    sleep: deps.sleep ?? delay,
  });

  const redisContainer = deps.resolveComposeContainerId('redis');
  await waitForServiceReadiness({
    service: 'redis',
    label: 'Redis',
    getContainerState: () => deps.getContainerState(redisContainer),
    runActiveProbe: () => deps.probeRedis(redisContainer),
    timeoutMs: deps.infraTimeoutMs ?? DEFAULT_INFRA_TIMEOUT_MS,
    intervalMs: deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    log,
    sleep: deps.sleep ?? delay,
  });

  log('[db] Verifying local database target...');
  const published = deps.getPublishedPostgresPort();
  const target = verifyLocalDatabaseTarget({
    databaseUrl: deps.env.DATABASE_URL,
    expectedPort: published.port,
    expectedDb: 'omnihub',
  });
  log(
    `[db] Verified local target: host=${target.host} port=${target.port} database=${target.database} (Compose postgres -> ${published.host}:${published.port}).`,
  );

  log('[prisma] Generating Prisma Client...');
  await deps.generatePrismaClient();

  log('[prisma] Checking migration status...');
  const statusRes = deps.checkPrismaMigrationStatus();
  const parsedStatus = parseMigrationStatus(statusRes.stdout, statusRes.stderr);

  if (parsedStatus.status === 'failed') {
    throw new Error(
      'Prisma reports failed migrations in the database. Stopping without automatic repair; resolve manually first.',
    );
  }
  if (parsedStatus.status === 'unknown') {
    const summary = `${statusRes.stderr || statusRes.stdout}`.trim().slice(0, 400);
    throw new Error(`Could not verify Prisma migration status (exit ${statusRes.status}): ${summary}`);
  }
  if (parsedStatus.status === 'up_to_date') {
    log('[prisma] Database schema is already up to date (0 pending migrations).');
  } else {
    log(`[prisma] Pending migrations detected (${parsedStatus.pending.length}): ${parsedStatus.pending.join(', ')}`);
    const violations = deps.inspectPendingMigrations(parsedStatus.pending);
    if (violations.length > 0) {
      const desc = violations.map(v => `${v.migration} (${v.rule})`).join(', ');
      throw new Error(
        `Refusing to auto-apply pending migrations containing destructive SQL: ${desc}. Review and apply manually.`,
      );
    }
    log('[prisma] Applying safe pending migrations via prisma migrate deploy...');
    await deps.deployMigrations();
    log('[prisma] Migrations applied cleanly.');
  }

  log('[contracts] Building @omnihub/contracts...');
  await deps.buildContracts();
  log('[contracts] @omnihub/contracts built successfully.');

  await deps.checkPorts();
}

export async function runDevAll(deps = createDefaultDeps()) {
  const { log, errorLog } = deps;
  await runPreparationPhase(deps);

  log('[app] Starting API, Web, and Outbox Worker...');
  const services = deps.spawnAppServices();
  let shuttingDown = false;
  let intentionalShutdown = false;

  const shutdown = async (reason, exitCode) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`[shutdown] ${reason} Stopping API, Web, and Worker...`);
    await deps.stopServices(services);
    log('[shutdown] Application processes stopped. PostgreSQL and Redis containers remain running.');
    process.exitCode = exitCode;
  };

  let resolveRun;
  const runDone = new Promise(resolve => {
    resolveRun = resolve;
  });

  const onSignal = signal => {
    intentionalShutdown = true;
    void shutdown(`Received ${signal}.`, 0).finally(() => resolveRun());
  };

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  if (deps.platform === 'win32') {
    process.once('SIGBREAK', onSignal);
  }

  for (const svc of services) {
    svc.child.once('exit', (code, signal) => {
      if (shuttingDown || intentionalShutdown) return;
      errorLog(
        `[${svc.name}] Exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'}). Shutting down remaining services...`,
      );
      void shutdown(`${svc.name} exited unexpectedly.`, typeof code === 'number' && code !== 0 ? code : 1).finally(() =>
        resolveRun(),
      );
    });
  }

  try {
    await deps.waitForAppEndpoints(services);
    await runDone;
  } catch (error) {
    if (!shuttingDown) {
      const message = error instanceof Error ? error.message : String(error);
      errorLog(`[ready] Startup failed: ${message}`);
      await shutdown('Startup readiness check failed.', 1);
    }
    throw error;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (deps.platform === 'win32') {
      process.off('SIGBREAK', onSignal);
    }
  }
}

const isEntrypoint = Boolean(process.argv[1] && path.resolve(process.argv[1]) === __filename);

if (isEntrypoint) {
  void runDevAll().catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[dev:all] FAILED: ${message}`);
    if (!process.exitCode || process.exitCode === 0) {
      process.exitCode = 1;
    }
  });
}
