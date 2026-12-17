/**
 * Checks that the environment of the application under test is usable before any run, and records what was checked.
 *
 *   npx tsx scripts/env-check.ts --label standard-docker --app http://localhost:4200 --api http://localhost:8091
 *
 * Writes runs/env-checks/<timestamp>-<label>.json. Exit code 0 only when every check passes.
 * The record says which environment the following results belong to (for example the standard
 * Docker setup versus an alternative local setup), so results from different environments are never mixed.
 */
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { writeJson } from '../src/shared/run-files';

const { values } = parseArgs({
  options: {
    label: { type: 'string' },
    app: { type: 'string' },
    api: { type: 'string' },
    // The test account of the application under test. Pass it on the command line or in the environment;
    // no account is stored in this repository.
    email: { type: 'string', default: process.env.TEST_ACCOUNT_EMAIL },
    password: { type: 'string', default: process.env.TEST_ACCOUNT_PASSWORD },
  },
});
if (!values.label || !values.app || !values.api || !values.email || !values.password) {
  console.error('usage: env-check.ts --label <name> --app <ui url> --api <api url> --email <test account> --password <test password>');
  console.error('       (or set TEST_ACCOUNT_EMAIL and TEST_ACCOUNT_PASSWORD)');
  process.exit(2);
}

type Check = { check: string; passed: boolean; detail: string };

async function run(name: string, fn: () => Promise<string>): Promise<Check> {
  try {
    return { check: name, passed: true, detail: await fn() };
  } catch (err) {
    return { check: name, passed: false, detail: String(err instanceof Error ? err.message : err) };
  }
}

async function getJson(url: string, init?: RequestInit) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

async function main() {
  const api = values.api!.replace(/\/$/, '');
  const checks: Check[] = [];
  checks.push(
    await run('ui_reachable', async () => {
      const res = await fetch(values.app!, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return `HTTP ${res.status}`;
    }),
  );
  checks.push(await run('api_status', async () => JSON.stringify(await getJson(`${api}/status`))));
  checks.push(
    await run('catalog_seeded', async () => {
      const page = await getJson(`${api}/products?page=1`);
      const total = Number(page.total ?? page.data?.length ?? 0);
      if (!(total > 0)) throw new Error('no products: the database is not seeded');
      return `${total} products`;
    }),
  );
  checks.push(
    await run('demo_login', async () => {
      const body = await getJson(`${api}/users/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: values.email, password: values.password }),
      });
      if (!body.access_token) throw new Error('no access token returned');
      return 'token received (not stored)';
    }),
  );

  const record = {
    label: values.label,
    checked_at: new Date().toISOString(),
    app_url: values.app,
    api_url: api,
    node: process.version,
    passed: checks.every((c) => c.passed),
    checks,
  };
  const file = join('runs', 'env-checks', `${record.checked_at.replace(/[:.]/g, '-')}-${values.label}.json`);
  writeJson(file, record);
  for (const c of checks) console.log(`${c.passed ? 'PASS' : 'FAIL'}  ${c.check}: ${c.detail}`);
  console.log(`${record.passed ? 'environment OK' : 'environment NOT usable'} · recorded in ${file}`);
  process.exit(record.passed ? 0 : 1);
}

main();
