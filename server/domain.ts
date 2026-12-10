import { randomUUID, randomInt } from 'node:crypto';
import type { Pool } from 'pg';
import { withTx, todayStamp } from './db';
import type { Broker } from './bus';
import { reviewInvariants, reviewCounts } from './review';

// 关门 LOCK 确认后的取证钩子（荷重/两角照片/复核工单），由 main.ts 注入，避免层间循环
type LockEvidenceSink = (p: { command: any; session: any; locker: any }) => Promise<void> | void;
let evidenceSink: LockEvidenceSink | null = null;
export function setLockEvidenceSink(fn: LockEvidenceSink | null): void { evidenceSink = fn; }

// 最终释放确认后：自动结清复核工单并解除 hold
type ReleaseSink = (p: { sessionId: string; lockerId: string }) => Promise<void> | void;
let releaseSink: ReleaseSink | null = null;
export function setReleaseSink(fn: ReleaseSink | null): void { releaseSink = fn; }

// ---------- DTO ----------
export const lockerDTO = (r: any) => ({
  id: r.id, zone: r.zone, size: r.size, status: r.status,
  doorState: r.door_state, lockState: r.lock_state, itemCount: r.item_count,
  currentSessionId: r.current_session_id ?? null, reviewHold: r.review_hold ?? false,
  version: r.version, updatedAt: r.updated_at,
});
export const sessionDTO = (r: any) => ({
  id: r.id, seq: r.seq, touchId: r.touch_id, channel: r.channel, lockerId: r.locker_id,
  status: r.status, receiptCode: r.receipt_code ?? null, receiptState: r.receipt_state,
  itemCount: r.item_count, visitCount: r.visit_count, resumeCount: r.resume_count,
  firstRecoveredAt: r.first_recovered_at ?? null, note: r.note,
  createdAt: r.created_at, updatedAt: r.updated_at, completedAt: r.completed_at ?? null,
});
export const commandDTO = (r: any) => ({
  id: r.id, clientRequestId: r.client_request_id, sessionId: r.session_id, lockerId: r.locker_id,
  seq: r.seq, stage: r.stage, kind: r.kind, status: r.status, result: r.result ?? {},
  createdAt: r.created_at, confirmedAt: r.confirmed_at ?? null,
});
export const receiptDTO = (r: any) => ({
  id: r.id, sessionId: r.session_id, commandId: r.command_id ?? null, code: r.code,
  kind: r.kind, createdAt: r.created_at,
});
export const ledgerDTO = (r: any) => ({
  id: r.id, sessionId: r.session_id, seq: r.seq, action: r.action, itemName: r.item_name,
  qty: r.qty, qtyAfter: r.qty_after, operator: r.operator, commandId: r.command_id ?? null,
  createdAt: r.created_at,
});
export const verifyDTO = (r: any) => ({
  id: r.id, sessionId: r.session_id, touchId: r.touch_id, lockerId: r.locker_id,
  hint: r.hint, status: r.status, handledBy: r.handled_by ?? null, handledNote: r.handled_note,
  createdAt: r.created_at, handledAt: r.handled_at ?? null,
});

export const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

export interface ItemLine { name: string; qty: number }

export function normalizeItems(raw: unknown): ItemLine[] {
  if (!Array.isArray(raw) || raw.length === 0) throw httpError(400, 'ITEMS_REQUIRED', '至少登记一件物品');
  const out: ItemLine[] = [];
  for (const it of raw) {
    const name = String((it as any)?.name ?? '').trim().slice(0, 20);
    const qty = Number((it as any)?.qty);
    if (!name) throw httpError(400, 'ITEM_NAME_REQUIRED', '物品名称不能为空');
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw httpError(400, 'ITEM_QTY_INVALID', `物品「${name}」数量无效`);
    const existing = out.find((x) => x.name === name);
    if (existing) existing.qty += qty; else out.push({ name, qty });
  }
  if (out.reduce((s, i) => s + i.qty, 0) > 99) throw httpError(400, 'ITEMS_TOO_MANY', '单件办理物品总数不能超过 99');
  return out;
}

export function httpError(status: number, code: string, message: string) {
  const e = new Error(message) as Error & { status?: number; code?: string };
  e.status = status; e.code = code;
  return e;
}

// 当前格内物品（由流水聚合，是“还留物”的唯一判定依据）
export async function currentItems(pool: Pool, sessionId: string): Promise<ItemLine[]> {
  const r = await pool.query(
    `SELECT item_name AS name, SUM(CASE WHEN action IN ('deposit','add') THEN qty ELSE -qty END)::int AS qty
     FROM item_ledger WHERE session_id=$1 GROUP BY item_name HAVING SUM(CASE WHEN action IN ('deposit','add') THEN qty ELSE -qty END) > 0
     ORDER BY MIN(id)`,
    [sessionId],
  );
  return r.rows.map((x) => ({ name: x.name, qty: x.qty }));
}

async function uniqueReceiptCode(client: any): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const ex = await client.query('SELECT 1 FROM receipt WHERE code=$1', [code]);
    if (ex.rowCount === 0) return code;
  }
  return `R${randomInt(1_000_000, 9_999_999)}`;
}

async function nextCommandSeq(client: any, sessionId: string): Promise<number> {
  const r = await client.query('SELECT COALESCE(MAX(seq),0)+1 AS n FROM device_command WHERE session_id=$1', [sessionId]);
  return r.rows[0].n;
}

async function insertCommand(
  client: any,
  p: { sessionId: string; lockerId: string; stage: string; kind: 'OPEN' | 'LOCK'; clientRequestId: string },
) {
  const seq = await nextCommandSeq(client, p.sessionId);
  const id = newId('cmd');
  const r = await client.query(
    `INSERT INTO device_command(id, client_request_id, session_id, locker_id, seq, stage, kind, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'pending') RETURNING *`,
    [id, p.clientRequestId, p.sessionId, p.lockerId, seq, p.stage, p.kind],
  );
  return r.rows[0];
}

async function addLedger(
  client: any,
  sessionId: string,
  action: 'deposit' | 'retrieve_one' | 'add' | 'retrieve_all',
  items: ItemLine[],
  qtyAfterTotal: number,
  operator = 'customer',
  commandId: string | null = null,
) {
  let seq = (await client.query('SELECT COALESCE(MAX(seq),0)+1 AS n FROM item_ledger WHERE session_id=$1', [sessionId])).rows[0].n;
  for (const it of items) {
    await client.query(
      `INSERT INTO item_ledger(session_id, seq, action, item_name, qty, qty_after, operator, command_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [sessionId, seq++, action, it.name, it.qty, qtyAfterTotal, operator, commandId],
    );
  }
}

function publish(broker: Broker, type: string, payload: Record<string, unknown>) {
  broker.publish({ type, ...payload });
}

// ---------- 前台工位资源 ----------
export async function acquireDesk(pool: Pool, broker: Broker, touchId: string, sessionId: string): Promise<void> {
  await pool.query(
    `INSERT INTO desk_lease(touch_id, session_id, acquired_at, released_at, release_reason)
     VALUES ($1,$2,now(),NULL,'')
     ON CONFLICT (touch_id) DO UPDATE SET session_id=EXCLUDED.session_id, acquired_at=now(),
       released_at=NULL, release_reason=''`,
    [touchId, sessionId],
  );
  await pool.query(
    'INSERT INTO desk_event(touch_id, session_id, event, reason) VALUES ($1,$2,$3,$4)',
    [touchId, sessionId, 'acquire', 'journey'],
  );
  publish(broker, 'desk.updated', { touchId, sessionId });
}

export async function releaseDesk(pool: Pool, broker: Broker, touchId: string, reason: string): Promise<string | null> {
  const cur = await pool.query('SELECT session_id FROM desk_lease WHERE touch_id=$1', [touchId]);
  const sessionId: string | null = cur.rows[0]?.session_id ?? null;
  await pool.query(
    `INSERT INTO desk_lease(touch_id, session_id, acquired_at, released_at, release_reason)
     VALUES ($1,NULL,now(),now(),$2)
     ON CONFLICT (touch_id) DO UPDATE SET session_id=NULL, released_at=now(), release_reason=$2`,
    [touchId, reason],
  );
  await pool.query(
    'INSERT INTO desk_event(touch_id, session_id, event, reason) VALUES ($1,$2,$3,$4)',
    [touchId, sessionId, 'release', reason],
  );
  publish(broker, 'desk.updated', { touchId, sessionId: null, reason });
  return sessionId;
}

// ---------- 初存：选格 + 登记 + 开门指令 ----------
export async function createDeposit(
  pool: Pool,
  broker: Broker,
  p: { touchId: string; requestId: string; lockerId?: string; size?: string; items: ItemLine[]; channel?: string },
) {
  return withTx(async (client) => {
    // 幂等：同一 requestId 重放
    const dup = await client.query('SELECT * FROM session WHERE client_request_id=$1', [p.requestId]);
    if ((dup.rowCount ?? 0) > 0) {
      const session = dup.rows[0];
      const cmd = await client.query('SELECT * FROM device_command WHERE session_id=$1 ORDER BY seq DESC LIMIT 1', [session.id]);
      return { replayed: true, session: sessionDTO(session), locker: lockerDTO((await client.query('SELECT * FROM locker WHERE id=$1', [session.locker_id])).rows[0]), command: cmd.rows[0] ? commandDTO(cmd.rows[0]) : null };
    }

    let lockerRow: any;
    if (p.lockerId) {
      const lr = await client.query('SELECT * FROM locker WHERE id=$1 FOR UPDATE', [p.lockerId]);
      if (lr.rowCount === 0) throw httpError(404, 'LOCKER_NOT_FOUND', `柜格 ${p.lockerId} 不存在`);
      lockerRow = lr.rows[0];
      if (lockerRow.review_hold) throw httpError(409, 'LOCKER_REVIEW_HOLD', `柜格 ${p.lockerId} 已复核确认留物，等待原顾客补取，暂不可选`);
      if (lockerRow.status !== 'free') throw httpError(409, 'LOCKER_NOT_FREE', `柜格 ${p.lockerId} 当前不可用`);
    } else {
      const lr = await client.query(
        `SELECT * FROM locker WHERE status='free' AND COALESCE(review_hold,false)=false ${p.size ? 'AND size=$1' : ''}
         ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        p.size ? [p.size] : [],
      );
      if (lr.rowCount === 0) throw httpError(409, 'NO_LOCKER', '当前没有空闲柜格');
      lockerRow = lr.rows[0];
    }

    const seqRow = await client.query('SELECT nextval(\'session_seq\') AS n');
    const seq = seqRow.rows[0].n as number;
    const sessionId = `LS-${todayStamp()}-${String(seq).padStart(4, '0')}`;
    await client.query(
      `INSERT INTO session(id, seq, touch_id, channel, locker_id, status, receipt_state, item_count, client_request_id)
       VALUES ($1,$2,$3,$4,$5,'active','none',0,$6)`,
      [sessionId, seq, p.touchId, p.channel ?? 'touch', lockerRow.id, p.requestId],
    );
    await client.query(
      `UPDATE locker SET status='occupied', current_session_id=$1, version=version+1, updated_at=now() WHERE id=$2`,
      [sessionId, lockerRow.id],
    );
    await client.query(
      `INSERT INTO desk_lease(touch_id, session_id, acquired_at, released_at, release_reason)
       VALUES ($1,$2,now(),NULL,'')
       ON CONFLICT (touch_id) DO UPDATE SET session_id=EXCLUDED.session_id, acquired_at=now(), released_at=NULL, release_reason=''`,
      [p.touchId, sessionId],
    );
    await client.query('INSERT INTO desk_event(touch_id, session_id, event, reason) VALUES ($1,$2,$3,$4)',
      [p.touchId, sessionId, 'acquire', 'deposit']);

    const cmd = await insertCommand(client, {
      sessionId, lockerId: lockerRow.id, stage: 'deposit_open', kind: 'OPEN',
      clientRequestId: `${p.requestId}:open`,
    });

    const session = (await client.query('SELECT * FROM session WHERE id=$1', [sessionId])).rows[0];
    const locker = (await client.query('SELECT * FROM locker WHERE id=$1', [lockerRow.id])).rows[0];

    publish(broker, 'session.updated', { session: sessionDTO(session) });
    publish(broker, 'locker.updated', { locker: lockerDTO(locker) });
    publish(broker, 'command.updated', { command: commandDTO(cmd) });
    publish(broker, 'desk.updated', { touchId: p.touchId, sessionId });
    return { replayed: false, session: sessionDTO(session), locker: lockerDTO(locker), command: commandDTO(cmd) };
  });
}

// 放入物品并落锁（初存的第二步）；落锁确认后才签发原回执
export async function placeItems(
  pool: Pool, broker: Broker,
  sessionId: string, p: { requestId: string; items: ItemLine[] },
) {
  return withTx(async (client) => {
    const dup = await client.query('SELECT * FROM device_command WHERE client_request_id=$1', [p.requestId]);
    if ((dup.rowCount ?? 0) > 0) {
      const cmd = dup.rows[0];
      const s = (await client.query('SELECT * FROM session WHERE id=$1', [cmd.session_id])).rows[0];
      return { replayed: true, session: sessionDTO(s), command: commandDTO(cmd) };
    }
    const sRes = await client.query('SELECT * FROM session WHERE id=$1 FOR UPDATE', [sessionId]);
    if (sRes.rowCount === 0) throw httpError(404, 'SESSION_NOT_FOUND', '办理单不存在');
    const session = sRes.rows[0];
    if (session.status !== 'active') throw httpError(409, 'SESSION_CLOSED', '该办理已结束');
    const total = p.items.reduce((s, i) => s + i.qty, 0);
    await addLedger(client, sessionId, 'deposit', p.items, session.item_count + total);
    await client.query('UPDATE session SET item_count=item_count+$1, updated_at=now() WHERE id=$2', [total, sessionId]);
    const cmd = await insertCommand(client, {
      sessionId, lockerId: session.locker_id, stage: 'deposit_lock', kind: 'LOCK', clientRequestId: p.requestId,
    });
    const updated = (await client.query('SELECT * FROM session WHERE id=$1', [sessionId])).rows[0];
    publish(broker, 'session.updated', { session: sessionDTO(updated) });
    publish(broker, 'command.updated', { command: commandDTO(cmd) });
    return { replayed: false, session: sessionDTO(updated), command: commandDTO(cmd) };
  });
}

// 中途取一件：登记流水 + 开门指令；剩余物品继续在格、原回执不变
export async function retrieveOne(
  pool: Pool, broker: Broker,
  sessionId: string, p: { requestId: string; itemName: string; qty?: number },
) {
  const qty = p.qty ?? 1;
  if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw httpError(400, 'QTY_INVALID', '取件数量无效');
  return withTx(async (client) => {
    const dup = await client.query('SELECT * FROM device_command WHERE client_request_id=$1', [p.requestId]);
    if ((dup.rowCount ?? 0) > 0) return { replayed: true, command: commandDTO(dup.rows[0]) };
    const sRes = await client.query('SELECT * FROM session WHERE id=$1 FOR UPDATE', [sessionId]);
    if (!sRes.rows[0]) throw httpError(404, 'SESSION_NOT_FOUND', '办理单不存在');
    const session = sRes.rows[0];
    if (session.status !== 'active') throw httpError(409, 'SESSION_CLOSED', '该办理已结束');
    const items = await currentItems(pool, sessionId);
    const have = items.find((i) => i.name === p.itemName)?.qty ?? 0;
    if (qty > have) throw httpError(409, 'ITEM_NOT_ENOUGH', `「${p.itemName}」格内只剩 ${have} 件`);
    const after = session.item_count - qty;
    await addLedger(client, sessionId, 'retrieve_one', [{ name: p.itemName, qty }], after);
    await client.query('UPDATE session SET item_count=$1, updated_at=now() WHERE id=$2', [after, sessionId]);
    const cmd = await insertCommand(client, {
      sessionId, lockerId: session.locker_id, stage: 'mid_open', kind: 'OPEN', clientRequestId: p.requestId,
    });
    const updated = (await client.query('SELECT * FROM session WHERE id=$1', [sessionId])).rows[0];
    publish(broker, 'session.updated', { session: sessionDTO(updated) });
    publish(broker, 'command.updated', { command: commandDTO(cmd) });
    return { replayed: false, session: sessionDTO(updated), command: commandDTO(cmd), items: await currentItems(pool, sessionId) };
  });
}

// 中途放入物品
export async function addItems(
  pool: Pool, broker: Broker, sessionId: string, p: { requestId: string; items: ItemLine[] },
) {
  return withTx(async (client) => {
    const dup = await client.query('SELECT * FROM device_command WHERE client_request_id=$1', [p.requestId]);
    if ((dup.rowCount ?? 0) > 0) return { replayed: true, command: commandDTO(dup.rows[0]) };
    const sRes = await client.query('SELECT * FROM session WHERE id=$1 FOR UPDATE', [sessionId]);
    const session = sRes.rows[0];
    if (!session || session.status !== 'active') throw httpError(409, 'SESSION_CLOSED', '办理不可继续');
    const total = p.items.reduce((s, i) => s + i.qty, 0);
    await addLedger(client, sessionId, 'add', p.items, session.item_count + total);
    await client.query('UPDATE session SET item_count=item_count+$1, updated_at=now() WHERE id=$2', [total, sessionId]);
    const cmd = await insertCommand(client, {
      sessionId, lockerId: session.locker_id, stage: 'mid_open', kind: 'OPEN', clientRequestId: p.requestId,
    });
    const updated = (await client.query('SELECT * FROM session WHERE id=$1', [sessionId])).rows[0];
    publish(broker, 'session.updated', { session: sessionDTO(updated) });
    publish(broker, 'command.updated', { command: commandDTO(cmd) });
    return { replayed: false, session: sessionDTO(updated), command: commandDTO(cmd) };
  });
}

// 中途取放后的重新落锁（不换回执）
export async function midClose(pool: Pool, broker: Broker, sessionId: string, requestId: string) {
  return withTx(async (client) => {
    const dup = await client.query('SELECT * FROM device_command WHERE client_request_id=$1', [requestId]);
    if ((dup.rowCount ?? 0) > 0) return { replayed: true, command: commandDTO(dup.rows[0]) };
    const sRes = await client.query('SELECT * FROM session WHERE id=$1', [sessionId]);
    const session = sRes.rows[0];
    if (!session || session.status !== 'active') throw httpError(409, 'SESSION_CLOSED', '办理不可继续');
    const cmd = await insertCommand(client, {
      sessionId, lockerId: session.locker_id, stage: 'mid_lock', kind: 'LOCK', clientRequestId: requestId,
    });
    publish(broker, 'command.updated', { command: commandDTO(cmd) });
    return { replayed: false, command: commandDTO(cmd) };
  });
}

// 最终释放第一步：开柜取空
export async function releaseStart(pool: Pool, broker: Broker, sessionId: string, requestId: string) {
  return withTx(async (client) => {
    const dup = await client.query('SELECT * FROM device_command WHERE client_request_id=$1', [requestId]);
    if ((dup.rowCount ?? 0) > 0) return { replayed: true, command: commandDTO(dup.rows[0]) };
    const sRes = await client.query('SELECT * FROM session WHERE id=$1 FOR UPDATE', [sessionId]);
    const session = sRes.rows[0];
    if (!session) throw httpError(404, 'SESSION_NOT_FOUND', '办理单不存在');
    if (session.status !== 'active') throw httpError(409, 'SESSION_CLOSED', '该办理已结束');
    const cmd = await insertCommand(client, {
      sessionId, lockerId: session.locker_id, stage: 'release_open', kind: 'OPEN', clientRequestId: requestId,
    });
    publish(broker, 'command.updated', { command: commandDTO(cmd) });
    return { replayed: false, command: commandDTO(cmd) };
  });
}

// 最终释放第二步：顾客确认全部取空 → 记 retrieve_all → 落锁释放指令
export async function releaseFinish(pool: Pool, broker: Broker, sessionId: string, requestId: string) {
  return withTx(async (client) => {
    const dup = await client.query('SELECT * FROM device_command WHERE client_request_id=$1', [requestId]);
    if ((dup.rowCount ?? 0) > 0) return { replayed: true, command: commandDTO(dup.rows[0]) };
    const sRes = await client.query('SELECT * FROM session WHERE id=$1 FOR UPDATE', [sessionId]);
    const session = sRes.rows[0];
    if (!session) throw httpError(404, 'SESSION_NOT_FOUND', '办理单不存在');
    if (session.status !== 'active') throw httpError(409, 'SESSION_CLOSED', '该办理已结束');
    const items = await currentItems(pool, sessionId);
    if (items.length > 0) {
      await addLedger(client, sessionId, 'retrieve_all', items, 0);
    }
    await client.query('UPDATE session SET item_count=0, updated_at=now() WHERE id=$1', [sessionId]);
    const cmd = await insertCommand(client, {
      sessionId, lockerId: session.locker_id, stage: 'release_lock', kind: 'LOCK', clientRequestId: requestId,
    });
    const updated = (await client.query('SELECT * FROM session WHERE id=$1', [sessionId])).rows[0];
    publish(broker, 'session.updated', { session: sessionDTO(updated) });
    publish(broker, 'command.updated', { command: commandDTO(cmd) });
    return { replayed: false, session: sessionDTO(updated), command: commandDTO(cmd), itemsLeft: 0 };
  });
}

// 找回登记：记录一次恢复（首次/多次）
export async function markRecovered(pool: Pool, sessionId: string): Promise<void> {
  await pool.query(
    `UPDATE session SET resume_count=resume_count+1,
       first_recovered_at=COALESCE(first_recovered_at, now()), visit_count=visit_count+1, updated_at=now()
     WHERE id=$1`,
    [sessionId],
  );
}

// 无回执找回 → 待核申请（绑定格口上的未结束办理）
export async function createVerification(
  pool: Pool, broker: Broker, p: { touchId: string; lockerId: string; hint: string },
) {
  return withTx(async (client) => {
    const lr = await client.query('SELECT * FROM locker WHERE id=$1 FOR UPDATE', [p.lockerId]);
    if (lr.rowCount === 0) throw httpError(404, 'LOCKER_NOT_FOUND', '格口不存在');
    const locker = lr.rows[0];
    const sRes = await client.query(
      "SELECT * FROM session WHERE locker_id=$1 AND status='active' ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
      [p.lockerId],
    );
    if (sRes.rowCount === 0) throw httpError(409, 'NO_ACTIVE_SESSION', '该格口没有未结束办理，无需待核');
    const session = sRes.rows[0];
    const existing = await client.query(
      "SELECT * FROM verification_request WHERE session_id=$1 AND status='pending' LIMIT 1",
      [session.id],
    );
    if ((existing.rowCount ?? 0) > 0) return { replayed: true, request: verifyDTO(existing.rows[0]) };
    const id = newId('VR');
    const r = await client.query(
      `INSERT INTO verification_request(id, session_id, touch_id, locker_id, hint) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [id, session.id, p.touchId, p.lockerId, p.hint.slice(0, 200)],
    );
    await client.query(
      `INSERT INTO desk_lease(touch_id, session_id, acquired_at, released_at, release_reason)
       VALUES ($1,$2,now(),NULL,'')
       ON CONFLICT (touch_id) DO UPDATE SET session_id=EXCLUDED.session_id, acquired_at=now(), released_at=NULL, release_reason=''`,
      [p.touchId, session.id],
    );
    publish(broker, 'verification.requested', { request: verifyDTO(r.rows[0]) });
    return { replayed: false, request: verifyDTO(r.rows[0]), session: sessionDTO(session) };
  });
}

export async function resolveVerification(
  pool: Pool, broker: Broker, id: string, approve: boolean, badge: string, note: string,
) {
  return withTx(async (client) => {
    const r = await client.query('SELECT * FROM verification_request WHERE id=$1 FOR UPDATE', [id]);
    if (r.rowCount === 0) throw httpError(404, 'VERIFY_NOT_FOUND', '待核事项不存在');
    const req = r.rows[0];
    if (req.status !== 'pending') throw httpError(409, 'VERIFY_RESOLVED', '该待核事项已处理');
    const status = approve ? 'approved' : 'rejected';
    await client.query(
      'UPDATE verification_request SET status=$1, handled_by=$2, handled_note=$3, handled_at=now() WHERE id=$4',
      [status, badge, note.slice(0, 200), id],
    );
    const updated = (await client.query('SELECT * FROM verification_request WHERE id=$1', [id])).rows[0];
    publish(broker, 'verification.resolved', { request: verifyDTO(updated) });
    return verifyDTO(updated);
  });
}

// ---------- 设备事件入站（确认/晚到/重复回执的唯一入口） ----------
export interface DeviceEvent { eventId: string; commandId: string; source: string }

export async function applyDeviceEvent(pool: Pool, broker: Broker, evt: DeviceEvent) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cmdRes = await client.query('SELECT * FROM device_command WHERE id=$1 FOR UPDATE', [evt.commandId]);
    if (cmdRes.rowCount === 0) {
      await client.query(
        `INSERT INTO device_event_log(event_id, command_id, outcome, detail, payload) VALUES ($1,$2,'unknown_command','指令不存在',$3)`,
        [evt.eventId, evt.commandId, JSON.stringify(evt)],
      );
      await client.query('COMMIT');
      return { applied: false, outcome: 'unknown_command' as const };
    }
    const cmd = cmdRes.rows[0];
    const sessionRes = await client.query('SELECT * FROM session WHERE id=$1', [cmd.session_id]);
    const sessionRow = sessionRes.rows[0];

    if (cmd.status === 'confirmed') {
      const outcome = sessionRow?.status === 'completed' ? 'late_ignored' : 'idempotent';
      await client.query(
        `INSERT INTO device_event_log(event_id, command_id, session_id, locker_id, stage, outcome, detail, payload)
         VALUES ($1,$2,$3,$4,$5,$6,'重复/晚到确认，保持原指令归属与当前柜格不变',$7)`,
        [evt.eventId, cmd.id, cmd.session_id, cmd.locker_id, cmd.stage, outcome, JSON.stringify(evt)],
      );
      await client.query('COMMIT');
      return { applied: false, outcome, command: commandDTO(cmd) };
    }

    let receiptRow: any = null;

    if (cmd.stage === 'deposit_open' || cmd.stage === 'mid_open' || cmd.stage === 'release_open') {
      await client.query(
        `UPDATE locker SET door_state='open', lock_state='unlocked', version=version+1, updated_at=now() WHERE id=$1`,
        [cmd.locker_id],
      );
    } else if (cmd.stage === 'deposit_lock' || cmd.stage === 'mid_lock') {
      await client.query(
        `UPDATE locker SET door_state='closed', lock_state='locked', version=version+1, updated_at=now() WHERE id=$1`,
        [cmd.locker_id],
      );
      if (cmd.stage === 'deposit_lock' && sessionRow && !sessionRow.receipt_code) {
        const code = await uniqueReceiptCode(client);
        const rid = newId('rcp');
        const rr = await client.query(
          `INSERT INTO receipt(id, session_id, command_id, code, kind) VALUES ($1,$2,$3,$4,'deposit') RETURNING *`,
          [rid, cmd.session_id, cmd.id, code],
        );
        receiptRow = rr.rows[0];
        await client.query(
          `UPDATE session SET receipt_code=$1, receipt_state='issued', updated_at=now() WHERE id=$2`,
          [code, cmd.session_id],
        );
      }
    } else if (cmd.stage === 'release_lock') {
      if (!sessionRow || sessionRow.item_count > 0) {
        // 已落锁但还留物：绝不释放柜格
        await client.query(
          `UPDATE device_command SET status='rejected', confirmed_at=now(), result=$2 WHERE id=$1`,
          [cmd.id, JSON.stringify({ reason: 'ITEMS_REMAIN', itemCount: sessionRow?.item_count ?? null })],
        );
        await client.query(
          `INSERT INTO device_event_log(event_id, command_id, session_id, locker_id, stage, outcome, detail, payload)
           VALUES ($1,$2,$3,$4,$5,'rejected_items_remain','柜内仍有物品，拒绝释放',$6)`,
          [evt.eventId, cmd.id, cmd.session_id, cmd.locker_id, cmd.stage, JSON.stringify(evt)],
        );
        await client.query('COMMIT');
        broker.publish({ type: 'command.rejected', command: commandDTO({ ...cmd, status: 'rejected' }), reason: 'ITEMS_REMAIN' });
        return { applied: false, outcome: 'rejected_items_remain' as const };
      }
      await client.query(
        `UPDATE locker SET status='free', door_state='closed', lock_state='locked', item_count=0,
           current_session_id=NULL, version=version+1, updated_at=now() WHERE id=$1`,
        [cmd.locker_id],
      );
      await client.query(`UPDATE session SET status='completed', completed_at=now(), updated_at=now() WHERE id=$1`, [cmd.session_id]);
      await client.query(
        `UPDATE desk_lease SET session_id=NULL, released_at=now(), release_reason='completed' WHERE touch_id=$1 AND session_id=$2`,
        [sessionRow.touch_id, cmd.session_id],
      );
      await client.query(
        'INSERT INTO desk_event(touch_id, session_id, event, reason) VALUES ($1,$2,$3,$4)',
        [sessionRow.touch_id, cmd.session_id, 'release', 'completed'],
      );
    }

    await client.query(
      `UPDATE device_command SET status='confirmed', confirmed_at=now(), result=$2 WHERE id=$1`,
      [cmd.id, JSON.stringify({ eventId: evt.eventId, source: evt.source })],
    );
    await client.query(
      `INSERT INTO device_event_log(event_id, command_id, session_id, locker_id, stage, outcome, detail, payload)
       VALUES ($1,$2,$3,$4,$5,'applied',$6,$7)`,
      [evt.eventId, cmd.id, cmd.session_id, cmd.locker_id, cmd.stage, `设备确认（${evt.source}）`, JSON.stringify(evt)],
    );

    const locker = (await client.query('SELECT * FROM locker WHERE id=$1', [cmd.locker_id])).rows[0];
    const session = (await client.query('SELECT * FROM session WHERE id=$1', [cmd.session_id])).rows[0];
    await client.query('COMMIT');

    // 关门取证在事务提交后执行（含文件 IO）；失败不影响设备确认本身，只记录日志
    if (cmd.kind === 'LOCK' && cmd.stage !== 'release_lock') {
      try { await evidenceSink?.({ command: { ...cmd, status: 'confirmed' }, session, locker }); }
      catch (err) { console.error('[review] lock evidence capture failed:', (err as Error).message); }
    }
    // 最终取空释放：结清该办理单的复核工单并解除留物 hold
    if (cmd.stage === 'release_lock') {
      try { await releaseSink?.({ sessionId: cmd.session_id, lockerId: cmd.locker_id }); }
      catch (err) { console.error('[review] release sink failed:', (err as Error).message); }
    }

    broker.publish({ type: 'command.confirmed', command: commandDTO({ ...cmd, status: 'confirmed', confirmed_at: new Date() }), locker: lockerDTO(locker) });
    broker.publish({ type: 'locker.updated', locker: lockerDTO(locker) });
    broker.publish({ type: 'session.updated', session: sessionDTO(session) });
    if (receiptRow) broker.publish({ type: 'receipt.issued', receipt: receiptDTO(receiptRow) });
    if (cmd.stage === 'release_lock') broker.publish({ type: 'session.completed', session: sessionDTO(session) });
    return { applied: true, outcome: 'applied' as const, commandId: cmd.id, receipt: receiptRow ? receiptDTO(receiptRow) : null, session: sessionDTO(session), locker: lockerDTO(locker) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

// ---------- 一致性核对（两类办理记录 + 不变量） ----------
export async function reconcile(pool: Pool) {
  const errors: string[] = [];
  const sessions = (await pool.query('SELECT * FROM session')).rows;
  const lockers = (await pool.query('SELECT * FROM locker')).rows;
  const commands = (await pool.query('SELECT * FROM device_command')).rows;
  const receipts = (await pool.query('SELECT * FROM receipt')).rows;
  const ledger = (await pool.query('SELECT * FROM item_ledger')).rows;
  const eventLog = (await pool.query('SELECT * FROM device_event_log')).rows;
  const verifies = (await pool.query('SELECT * FROM verification_request')).rows;
  const desks = (await pool.query('SELECT * FROM desk_lease')).rows;

  // 1) 每个 completed 办理：流水聚合剩余必须为 0，且其柜格必须 free
  for (const s of sessions) {
    const items = await currentItems(pool, s.id);
    if (s.status === 'completed') {
      if (items.length > 0) errors.push(`completed session ${s.id} 仍有物品 ${JSON.stringify(items)}`);
      const l = lockers.find((x) => x.id === s.locker_id);
      if (!l || l.status !== 'free' || l.current_session_id) {
        errors.push(`completed session ${s.id} 的柜格 ${s.locker_id} 未释放`);
      }
    } else {
      const l = lockers.find((x) => x.id === s.locker_id);
      if (!l || l.status !== 'occupied' || l.current_session_id !== s.id) {
        errors.push(`active session ${s.id} 与柜格 ${s.locker_id} 占用状态不一致`);
      }
      if (s.item_count !== items.reduce((a, i) => a + i.qty, 0)) {
        errors.push(`active session ${s.id} item_count=${s.item_count} 与流水聚合不一致`);
      }
    }
  }
  // 2) free 柜格不得挂会话/物品
  for (const l of lockers) {
    if (l.status === 'free' && (l.current_session_id || l.item_count !== 0)) {
      errors.push(`free locker ${l.id} 仍挂会话或物品`);
    }
  }
  // 3) 回执码唯一且归属于正确办理
  const codes = new Set<string>();
  for (const r of receipts) {
    if (codes.has(r.code)) errors.push(`回执码重复 ${r.code}`);
    codes.add(r.code);
  }
  // 4) 待确认指令必须属于 active 会话
  for (const c of commands.filter((c) => c.status === 'pending')) {
    const s = sessions.find((x) => x.id === c.session_id);
    if (!s || s.status !== 'active') errors.push(`pending command ${c.id} 不属于 active 办理`);
  }
  // 5) 前台租约：有绑定的 touch 必须对应 active 会话
  for (const d of desks) {
    if (d.session_id) {
      const s = sessions.find((x) => x.id === d.session_id);
      if (!s || s.status !== 'active') errors.push(`desk ${d.touch_id} 绑定了非 active 会话 ${d.session_id}`);
    }
  }

  // 6) 柜格复核不变量（hold/工单/两角证据/荷重对应/补取）
  const reviewErr = await reviewInvariants(pool);
  errors.push(...reviewErr);
  const review = await reviewCounts(pool);

  return {
    counts: {
      lockers: lockers.length,
      sessions: sessions.length,
      completed: sessions.filter((s) => s.status === 'completed').length,
      active: sessions.filter((s) => s.status === 'active').length,
      commands: commands.length,
      pendingCommands: commands.filter((c) => c.status === 'pending').length,
      confirmedCommands: commands.filter((c) => c.status === 'confirmed').length,
      rejectedCommands: commands.filter((c) => c.status === 'rejected').length,
      receipts: receipts.length,
      ledgerRows: ledger.length,
      verificationRequests: verifies.length,
      pendingVerifications: verifies.filter((v) => v.status === 'pending').length,
      eventLogRows: eventLog.length,
      deskBound: desks.filter((d) => d.session_id).length,
      ...review,
    },
    eventOutcomes: eventLog.reduce<Record<string, number>>((acc, e) => {
      acc[e.outcome] = (acc[e.outcome] ?? 0) + 1;
      return acc;
    }, {}),
    invariantErrors: errors,
  };
}
