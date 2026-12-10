import { Pool, PoolClient, QueryResult } from 'pg';
import { SCHEMA_SQL, SEED_STAFF, seedLockers, pinSha } from './schema';

export const DATABASE_URL =
  process.env.DATABASE_URL || 'postgres://ccdev:ccdev@127.0.0.1:5432/ccdev';

export const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 12,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  // 空闲连接异常不应拖垮进程
  console.error('[db] idle client error', err.message);
});

export async function query(text: string, params: unknown[] = []): Promise<QueryResult> {
  return pool.query(text, params as any[]);
}

export async function withTx<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function migrate(): Promise<void> {
  await pool.query(SCHEMA_SQL);
}

export async function seed(): Promise<void> {
  const lockerCount = (await pool.query('SELECT count(*)::int AS n FROM locker')).rows[0].n;
  if (lockerCount === 0) {
    const lockers = seedLockers();
    for (const l of lockers) {
      await pool.query(
        'INSERT INTO locker(id, zone, size) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING',
        [l.id, l.zone, l.size],
      );
    }
    console.log(`[db] seeded ${lockers.length} lockers`);
  }
  const staffCount = (await pool.query('SELECT count(*)::int AS n FROM staff')).rows[0].n;
  if (staffCount === 0) {
    for (const s of SEED_STAFF) {
      await pool.query(
        'INSERT INTO staff(badge, name, role, pin_sha, shift) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (badge) DO NOTHING',
        [s.badge, s.name, s.role, pinSha(s.pin), s.shift],
      );
    }
    console.log(`[db] seeded ${SEED_STAFF.length} staff accounts`);
  }
}

// 验收脚本在开班前调用：整库重建 + 种子。班次进行中绝不调用。
export async function resetAll(): Promise<void> {
  await pool.query('DROP SCHEMA public CASCADE');
  await pool.query('CREATE SCHEMA public');
  await pool.query(SCHEMA_SQL);
  await seed();
}

export function todayStamp(d = new Date()): string {
  // 按北京时间生成班次日期
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get('year')}${get('month')}${get('day')}`;
}
