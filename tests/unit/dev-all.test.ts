import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

type DevAllModule = {
  buildServiceEnv: (
    serviceName: string,
    baseEnv?: Record<string, string | undefined>,
    options?: { apiPort?: number; webPort?: number },
  ) => Record<string, string | undefined>;
  createStreamLinePrefixer: (
    name: string,
    targetStream: { write: (s: string) => void },
    recentErr: string[] | null,
    onLine?: (line: string) => void,
  ) => { write: (chunk: string | Buffer) => void; flush: () => void };
  detectFatalServiceLine: (serviceName: string, line: string) => string | null;
  inspectPendingMigrationsSql: (dir: string, pendingNames: string[]) => { migration: string; rule: string }[];
  isValidApiHealthResponse: (
    response: { status: number; headers?: { get: (k: string) => string | null } },
    bodyText: string,
  ) => boolean;
  isValidApiReadyResponse: (
    response: { status: number; headers?: { get: (k: string) => string | null } },
    bodyText: string,
  ) => boolean;
  parseComposePublishedPort: (output: string) => { host: string; port: number } | null;
  parseDotEnv: (content: string) => Record<string, string>;
  parseMigrationStatus: (stdout: string, stderr?: string) => { status: string; pending: string[] };
  resolveDevPorts: (env?: Record<string, string | undefined>) => { apiPort: number; webPort: number };
  runPreparationPhase: (deps: Record<string, unknown>) => Promise<void>;
  stopManagedServices: (
    services: { name: string; child: unknown }[],
    options?: Record<string, unknown>,
  ) => Promise<void>;
  verifyLocalDatabaseTarget: (opts: {
    databaseUrl?: string;
    expectedPort?: number;
    expectedDb?: string;
  }) => { host: string; port: number; database: string };
  verifyRequiredPortsFree: (
    ports: { name: string; port: number }[],
    options?: Record<string, unknown>,
  ) => Promise<void>;
  waitForHttpEndpoint: (
    url: string,
    services: { name?: string; exitInfo?: string | null; fatalError?: string | null; recentErr: string[] }[],
    options?: Record<string, unknown>,
  ) => Promise<void>;
  waitForServiceReadiness: (options: Record<string, unknown>) => Promise<void>;
};

const devAllModuleId = ['..', '..', 'scripts', 'dev-all.mjs'].join('/');
const {
  buildServiceEnv,
  createStreamLinePrefixer,
  detectFatalServiceLine,
  inspectPendingMigrationsSql,
  isValidApiHealthResponse,
  isValidApiReadyResponse,
  parseComposePublishedPort,
  parseDotEnv,
  parseMigrationStatus,
  resolveDevPorts,
  runPreparationPhase,
  stopManagedServices,
  verifyLocalDatabaseTarget,
  verifyRequiredPortsFree,
  waitForHttpEndpoint,
  waitForServiceReadiness,
} = (await import(devAllModuleId)) as DevAllModule;

function makePreparedDeps(overrides: Record<string, unknown> = {}) {
  const order: string[] = [];
  const deps = {
    env: { DATABASE_URL: 'postgresql://omnihub:local_only_change_me@localhost:5432/omnihub?schema=public' },
    log: vi.fn(),
    errorLog: vi.fn(),
    infraTimeoutMs: 2_000,
    pollIntervalMs: 10,
    sleep: async () => undefined,
    checkDockerDaemon: vi.fn(() => {
      order.push('docker');
      return '29.1.2';
    }),
    startInfrastructure: vi.fn(async () => {
      order.push('infra:up');
    }),
    resolveComposeContainerId: vi.fn((svc: string) => `container-${svc}`),
    getContainerState: vi.fn(() => ({ status: 'running', health: 'healthy' })),
    probePostgres: vi.fn(() => {
      order.push('probe:postgres');
      return true;
    }),
    probeRedis: vi.fn(() => {
      order.push('probe:redis');
      return true;
    }),
    getPublishedPostgresPort: vi.fn(() => {
      order.push('port:postgres');
      return { host: '127.0.0.1', port: 5432 };
    }),
    generatePrismaClient: vi.fn(async () => {
      order.push('db:generate');
    }),
    checkPrismaMigrationStatus: vi.fn(() => {
      order.push('migrate:status');
      return { status: 0, stdout: 'Database schema is up to date!\n', stderr: '' };
    }),
    inspectPendingMigrations: vi.fn(() => {
      order.push('migrate:inspect');
      return [];
    }),
    deployMigrations: vi.fn(async () => {
      order.push('db:migrate');
    }),
    buildContracts: vi.fn(async () => {
      order.push('contracts:build');
    }),
    checkPorts: vi.fn(async () => {
      order.push('ports:check');
    }),
    ...overrides,
  };
  return { deps, order };
}

describe('dev:all startup orchestration (scripts/dev-all.mjs)', () => {
  it('parses .env and compose ports cleanly without exposing credentials', () => {
    const env = parseDotEnv('# comment\nDATABASE_URL="postgresql://u:secret@localhost:5432/omnihub"\nPORT=4000\n');
    expect(env.PORT).toBe('4000');
    expect(env.DATABASE_URL).toContain('localhost:5432/omnihub');

    expect(parseComposePublishedPort('127.0.0.1:5432\n')).toEqual({ host: '127.0.0.1', port: 5432 });
    expect(parseComposePublishedPort('[::1]:5432')).toEqual({ host: '::1', port: 5432 });
    expect(parseComposePublishedPort('')).toBeNull();
  });

  it('verifies local Docker database target and blocks remote, staging, or mismatched targets', () => {
    expect(
      verifyLocalDatabaseTarget({
        databaseUrl: 'postgresql://omnihub:pw@localhost:5432/omnihub?schema=public',
        expectedPort: 5432,
        expectedDb: 'omnihub',
      }),
    ).toEqual({ host: 'localhost', port: 5432, database: 'omnihub' });

    expect(() =>
      verifyLocalDatabaseTarget({
        databaseUrl: 'postgresql://db.prod.example:5432/omnihub',
        expectedPort: 5432,
        expectedDb: 'omnihub',
      }),
    ).toThrow(/non-local database host/i);

    expect(() =>
      verifyLocalDatabaseTarget({
        databaseUrl: 'postgresql://omnihub:pw@localhost:5432/omnihub_staging',
        expectedPort: 5432,
        expectedDb: 'omnihub',
      }),
    ).toThrow(/Refusing to run migrations/i);

    expect(() =>
      verifyLocalDatabaseTarget({
        databaseUrl: 'postgresql://omnihub:pw@localhost:5433/omnihub',
        expectedPort: 5432,
        expectedDb: 'omnihub',
      }),
    ).toThrow(/port mismatch/i);
  });

  it('parses prisma migrate status and blocks pending migrations containing destructive SQL', () => {
    expect(parseMigrationStatus('Database schema is up to date!\n')).toEqual({
      status: 'up_to_date',
      pending: [],
    });

    expect(
      parseMigrationStatus(
        'Following migration have not yet been applied:\n202611280001_financial_security_hardening\n\nTo apply the migrations, run prisma migrate deploy.\n',
      ),
    ).toEqual({
      status: 'pending',
      pending: ['202611280001_financial_security_hardening'],
    });

    expect(parseMigrationStatus('Following migrations have failed:\n202611280001_bad\n')).toEqual({
      status: 'failed',
      pending: [],
    });

    const dir = mkdtempSync(path.join(tmpdir(), 'omnihub-mig-sql-'));
    try {
      mkdirSync(path.join(dir, '202611280001_safe'));
      writeFileSync(
        path.join(dir, '202611280001_safe', 'migration.sql'),
        '-- DROP TABLE ignored in comment\nALTER TABLE "Outbox" ADD COLUMN IF NOT EXISTS "attempts" INT NOT NULL DEFAULT 0;\n',
      );
      expect(inspectPendingMigrationsSql(dir, ['202611280001_safe'])).toEqual([]);

      mkdirSync(path.join(dir, '202611280002_destructive'));
      writeFileSync(
        path.join(dir, '202611280002_destructive', 'migration.sql'),
        'DROP TABLE "Order";\n',
      );
      expect(inspectPendingMigrationsSql(dir, ['202611280002_destructive'])).toEqual([
        { migration: '202611280002_destructive', rule: 'DROP TABLE' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('polls container health until healthy and fails immediately on unhealthy containers', async () => {
    const states = [
      { status: 'running', health: 'starting' },
      { status: 'running', health: 'healthy' },
    ];
    let idx = 0;
    const probe = vi.fn(() => true);
    await waitForServiceReadiness({
      service: 'postgres',
      label: 'PostgreSQL',
      getContainerState: () => states[Math.min(idx++, states.length - 1)]!,
      runActiveProbe: probe,
      timeoutMs: 1_000,
      intervalMs: 5,
      log: vi.fn(),
      sleep: async () => undefined,
    });
    expect(probe).toHaveBeenCalledTimes(1);

    await expect(
      waitForServiceReadiness({
        service: 'redis',
        label: 'Redis',
        getContainerState: () => ({ status: 'running', health: 'unhealthy' }),
        runActiveProbe: () => false,
        timeoutMs: 1_000,
        intervalMs: 5,
        log: vi.fn(),
        sleep: async () => undefined,
      }),
    ).rejects.toThrow(/unhealthy/i);
  });

  it('executes full preparation in strict order and fails fast without continuing on error', async () => {
    const { deps, order } = makePreparedDeps({
      checkPrismaMigrationStatus: vi.fn(() => {
        order.push('migrate:status');
        return {
          status: 1,
          stdout: 'Following migration has not yet been applied:\n202611280001_financial_security_hardening\n',
          stderr: '',
        };
      }),
    });

    await runPreparationPhase(deps);
    expect(order).toEqual([
      'docker',
      'infra:up',
      'probe:postgres',
      'probe:redis',
      'port:postgres',
      'db:generate',
      'migrate:status',
      'migrate:inspect',
      'db:migrate',
      'contracts:build',
      'ports:check',
    ]);

    // Fail-fast when Docker is unavailable: never runs infra, prisma, contracts, or ports
    const failCase = makePreparedDeps({
      checkDockerDaemon: vi.fn(() => {
        throw new Error('Docker daemon is not reachable.');
      }),
    });
    await expect(runPreparationPhase(failCase.deps)).rejects.toThrow(/Docker daemon is not reachable/);
    expect(failCase.deps.startInfrastructure).not.toHaveBeenCalled();
    expect(failCase.deps.generatePrismaClient).not.toHaveBeenCalled();
    expect(failCase.deps.deployMigrations).not.toHaveBeenCalled();
    expect(failCase.deps.buildContracts).not.toHaveBeenCalled();
    expect(failCase.deps.checkPorts).not.toHaveBeenCalled();
  });

  it('reports port conflicts with PID/process name and targets only spawned child PID trees on shutdown', async () => {
    await expect(
      verifyRequiredPortsFree([{ name: 'api', port: 4000 }], {
        checkInUse: async () => true,
        lookupOwner: () => ({ pid: 12345, processName: 'node' }),
        log: vi.fn(),
      }),
    ).rejects.toThrow(/port 4000 \(api\) is held by PID 12345 \(node\)/);

    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 9876,
      exitCode: null as number | null,
      signalCode: null as string | null,
      stdout: { destroy: vi.fn() },
      stderr: { destroy: vi.fn() },
    });
    const terminate = vi.fn((_pid: number, opts: { force?: boolean }) => {
      if (!opts.force) {
        fakeChild.exitCode = 0;
        fakeChild.emit('exit', 0, null);
      }
    });

    await stopManagedServices([{ name: 'api', child: fakeChild }], {
      graceMs: 200,
      platform: 'win32',
      terminate,
      log: vi.fn(),
    });
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledWith(9876, { force: false, platform: 'win32' });
  });

  it('resolves ports with API_PORT precedence, fixed Web port 3000, and fail-fast validation', () => {
    // Fallback defaults: API=4000, Web=3000
    expect(resolveDevPorts({})).toEqual({ apiPort: 4000, webPort: 3000 });
    // Explicit WEB_PORT=3000 matches pinned --port 3000
    expect(resolveDevPorts({ WEB_PORT: '3000' })).toEqual({ apiPort: 4000, webPort: 3000 });
    // API_PORT takes precedence over PORT
    expect(resolveDevPorts({ PORT: '4000', API_PORT: '4100' })).toEqual({ apiPort: 4100, webPort: 3000 });
    // Falls back to PORT when API_PORT is unset
    expect(resolveDevPorts({ PORT: '4200' })).toEqual({ apiPort: 4200, webPort: 3000 });

    // Non-3000 WEB_PORT fails fast instead of silently colliding with --port 3000
    expect(() => resolveDevPorts({ WEB_PORT: '3001' })).toThrow(/Invalid WEB_PORT="3001"/);
    expect(() => resolveDevPorts({ WEB_PORT: '' })).toThrow(/Invalid WEB_PORT=""/);
    expect(() => resolveDevPorts({ WEB_PORT: 'abc' })).toThrow(/Invalid WEB_PORT="abc"/);

    // Invalid API_PORT / PORT values are rejected fail-fast
    for (const bad of ['', '   ', 'NaN', 'abc', '-1', '0', '65536', '4000.5']) {
      expect(() => resolveDevPorts({ API_PORT: bad })).toThrow(/Invalid API_PORT/);
    }
    expect(() => resolveDevPorts({ PORT: '0' })).toThrow(/Invalid PORT="0"/);

    // API port colliding with fixed Web port 3000 is rejected
    expect(() => resolveDevPorts({ API_PORT: '3000' })).toThrow(/cannot equal fixed Web port 3000/);
    expect(() => resolveDevPorts({ PORT: '3000' })).toThrow(/cannot equal fixed Web port 3000/);
  });

  it('isolates service env without mutating parent env while preserving worker DATABASE_URL and REDIS_URL', () => {
    const baseEnv = {
      PATH: 'C:\\Windows',
      PORT: '4000',
      DATABASE_URL: 'postgresql://omnihub:local_only_change_me@localhost:5432/omnihub',
      REDIS_URL: 'redis://localhost:6379',
    };
    const snapshot = { ...baseEnv };

    expect(buildServiceEnv('web', baseEnv, { apiPort: 4100, webPort: 3000 })).toEqual({
      ...snapshot,
      PORT: '3000',
    });
    expect(buildServiceEnv('api', baseEnv, { apiPort: 4100, webPort: 3000 })).toEqual({
      ...snapshot,
      PORT: '4100',
    });

    const workerEnv = buildServiceEnv('worker', baseEnv, { apiPort: 4100, webPort: 3000 });
    expect(workerEnv.PORT).toBeUndefined();
    expect(workerEnv.DATABASE_URL).toBe(snapshot.DATABASE_URL);
    expect(workerEnv.REDIS_URL).toBe(snapshot.REDIS_URL);

    // Parent env object must never be mutated
    expect(baseEnv).toEqual(snapshot);
  });

  it('validates NestJS API /health and /ready JSON payloads, rejects malformed/HTML responses, and retries ECONNREFUSED', async () => {
    const jsonHeaders = { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) };
    const htmlHeaders = { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) };
    const missingHeaders = { get: () => null };

    // Valid /health and /ready
    expect(isValidApiHealthResponse({ status: 200, headers: jsonHeaders }, '{"status":"ok"}')).toBe(true);
    expect(
      isValidApiReadyResponse({ status: 200, headers: jsonHeaders }, '{"database":"ok","redis":"ok","realtime":"ok"}'),
    ).toBe(true);

    // Reject HTML 200, 404, invalid JSON, empty body, missing Content-Type, missing fields
    expect(isValidApiHealthResponse({ status: 200, headers: htmlHeaders }, '<!DOCTYPE html><html></html>')).toBe(false);
    expect(isValidApiHealthResponse({ status: 404, headers: htmlHeaders }, 'Not Found')).toBe(false);
    expect(isValidApiHealthResponse({ status: 200, headers: jsonHeaders }, '{invalid-json')).toBe(false);
    expect(isValidApiHealthResponse({ status: 200, headers: jsonHeaders }, '')).toBe(false);
    expect(isValidApiHealthResponse({ status: 200, headers: missingHeaders }, '{"status":"ok"}')).toBe(false);
    expect(isValidApiReadyResponse({ status: 200, headers: jsonHeaders }, '{"database":"ok"}')).toBe(false);
    expect(isValidApiReadyResponse({ status: 200, headers: jsonHeaders }, '{broken')).toBe(false);
    expect(isValidApiReadyResponse({ status: 200, headers: jsonHeaders }, '')).toBe(false);
    expect(isValidApiReadyResponse({ status: 200, headers: missingHeaders }, '{"database":"ok","redis":"ok","realtime":"ok"}')).toBe(false);

    // Rejects HTTP 200 HTML from Next.js instead of treating /health as ready
    await expect(
      waitForHttpEndpoint('http://127.0.0.1:4000/health', [{ name: 'api', recentErr: [] }], {
        timeoutMs: 30,
        intervalMs: 10,
        sleep: async () => undefined,
        validateResponse: isValidApiHealthResponse,
        fetchImpl: async () => ({
          status: 200,
          headers: htmlHeaders,
          text: async () => '<!DOCTYPE html><html>Next.js</html>',
        }),
      }),
    ).rejects.toThrow(/unexpected response/i);

    // Retries transient connection refused errors and succeeds once API responds with valid JSON
    let attempts = 0;
    await waitForHttpEndpoint('http://127.0.0.1:4000/health', [{ name: 'api', recentErr: [] }], {
      timeoutMs: 1_000,
      intervalMs: 5,
      sleep: async () => undefined,
      validateResponse: isValidApiHealthResponse,
      fetchImpl: async () => {
        attempts++;
        if (attempts < 3) {
          const err = new Error('connect ECONNREFUSED 127.0.0.1:4000');
          err.name = 'TypeError';
          throw err;
        }
        return {
          status: 200,
          headers: jsonHeaders,
          text: async () => '{"status":"ok"}',
        };
      },
    });
    expect(attempts).toBe(3);
  });

  it('detects API_START_FAILED and EADDRINUSE across split chunks, keeps stdout/stderr isolated, and flushes trailing lines', async () => {
    const fatalLine = '{"level":"fatal","service":"omnihub-api","code":"API_START_FAILED","component":"bootstrap"}';
    const detected = detectFatalServiceLine('api', fatalLine);
    expect(detected).toContain('API_START_FAILED');
    expect(detectFatalServiceLine('api', 'Error: listen EADDRINUSE: address already in use 127.0.0.1:4000')).toContain(
      'EADDRINUSE',
    );
    expect(detectFatalServiceLine('web', fatalLine)).toBeNull();

    // Split-chunk API_START_FAILED across two chunks on stdout + independent stderr buffer
    const outWritten: string[] = [];
    const errWritten: string[] = [];
    const recentErr: string[] = [];
    const detectedErrors: string[] = [];
    const onLine = (line: string) => {
      const f = detectFatalServiceLine('api', line);
      if (f) detectedErrors.push(f);
    };

    const stdoutPrefixer = createStreamLinePrefixer('api', { write: s => outWritten.push(s) }, null, onLine);
    const stderrPrefixer = createStreamLinePrefixer('api', { write: s => errWritten.push(s) }, recentErr, onLine);

    stdoutPrefixer.write('{"level":"fatal","code":"API_START_');
    stderrPrefixer.write('Error: listen EADDRINUSE: address already ');
    // Neither stream has finished a line yet; buffers must stay isolated
    expect(outWritten).toEqual([]);
    expect(errWritten).toEqual([]);
    expect(detectedErrors).toEqual([]);

    stdoutPrefixer.write('FAILED"}\n');
    expect(outWritten).toEqual(['[api] {"level":"fatal","code":"API_START_FAILED"}\n']);
    expect(detectedErrors).toHaveLength(1);
    expect(detectedErrors[0]).toContain('API_START_FAILED');

    // Final trailing line without newline must be emitted and inspected on flush() without duplicates
    stderrPrefixer.write('in use 127.0.0.1:4000');
    expect(errWritten).toEqual([]);
    stderrPrefixer.flush();
    stderrPrefixer.flush(); // second flush must be a no-op (no duplicate)
    expect(errWritten).toEqual(['[api] Error: listen EADDRINUSE: address already in use 127.0.0.1:4000\n']);
    expect(recentErr).toEqual(['Error: listen EADDRINUSE: address already in use 127.0.0.1:4000']);
    expect(detectedErrors).toHaveLength(2);
    expect(detectedErrors[1]).toContain('EADDRINUSE');

    // waitForHttpEndpoint aborts immediately on fatalError without calling fetch
    const fetchSpy = vi.fn();
    await expect(
      waitForHttpEndpoint(
        'http://127.0.0.1:4000/health',
        [{ name: 'api', fatalError: detectedErrors[0], recentErr: [] }],
        {
          timeoutMs: 5_000,
          intervalMs: 10,
          sleep: async () => undefined,
          fetchImpl: fetchSpy,
        },
      ),
    ).rejects.toThrow(/API_START_FAILED/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
