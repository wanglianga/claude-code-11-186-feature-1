// 柜格复核领域：关门荷重读数、两角（front_left/back_right）× 两层（visible/hidden）照片取证、
// 复核工单（确认留物 → review_hold 占用；确认空格）、未结案顾客回原格补取、晚到旧照片注入。
// 自包含，不反向依赖 domain.ts，避免循环依赖。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';
import type { Broker } from './bus';
import {
  renderPhoto, savePhoto, reviewScenario, isReviewLocker, PHOTO_ANGLES, REVIEW_WEIGHT_THRESHOLD_G,
  type PhotoLayer,
} from './imaging';

const REVIEW_ANGLES = PHOTO_ANGLES;

export const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

export function reviewError(status: number, code: string, message: string) {
  const e = new Error(message) as Error & { status?: number; code?: string };
  e.status = status; e.code = code;
  return e;
}

// ---------------- DTO ----------------
export const weightDTO = (r: any) => ({
  id: r.id, lockerId: r.locker_id, sessionId: r.session_id, commandId: r.command_id, stage: r.stage,
  grams: r.grams, thresholdGrams: r.threshold_grams, loadPresent: r.load_present, createdAt: r.created_at,
});
export const photoDTO = (r: any) => ({
  id: r.id, lockerId: r.locker_id, sessionId: r.session_id, commandId: r.command_id,
  angle: r.angle, layer: r.layer, doorState: r.door_state, width: r.width, height: r.height,
  pixels: r.pixels, url: `/review-data/${r.file_path}`, sha256: r.sha256, bytes: r.bytes,
  isLate: r.is_late, createdAt: r.created_at,
});
export const reviewDTO = (r: any) => ({
  id: r.id, lockerId: r.locker_id, sessionId: r.session_id, closeCommandId: r.close_command_id,
  weightId: r.weight_id, status: r.status, decision: r.decision,
  handledBy: r.handled_by ?? null, handledNote: r.handled_note,
  createdAt: r.created_at, handledAt: r.handled_at ?? null,
});
export const pickupDTO = (r: any) => ({
  id: r.id, reviewId: r.review_id, sessionId: r.session_id, lockerId: r.locker_id, touchId: r.touch_id,
  receiptCode: r.receipt_code ?? null, itemSummary: r.item_summary, createdAt: r.created_at,
});

function publish(broker: Broker, type: string, payload: Record<string, unknown>) {
  broker.publish({ type, ...payload });
}

// 非复核格的荷重估算：按物品名稳定映射；复核格以场景剧本重量为准
const ITEM_WEIGHTS: Record<string, number> = {
  行李箱: 4200, 背包: 2800, 手提袋: 900, 外套: 1100, 电脑包: 2300, 购物袋: 700, 文件袋: 320, 核验物品: 1500,
};

async function estimateGrams(pool: Pool, sessionId: string, lockerId: string): Promise<number> {
  const sc = reviewScenario(lockerId);
  if (sc) return sc.totalGrams;
  const r = await pool.query(
    `SELECT item_name AS name,
            SUM(CASE WHEN action IN ('deposit','add') THEN qty ELSE -qty END)::int AS qty
     FROM item_ledger WHERE session_id=$1 GROUP BY item_name
     HAVING SUM(CASE WHEN action IN ('deposit','add') THEN qty ELSE -qty END) > 0`,
    [sessionId],
  );
  return r.rows.reduce((sum, row) => sum + (ITEM_WEIGHTS[row.name] ?? 1000) * row.qty, 0);
}

// ---------------- 关门取证（applyDeviceEvent 提交后调用） ----------------
export async function captureReviewEvidence(
  pool: Pool, broker: Broker, dataDir: string,
  p: { command: any; session: any; locker: any },
): Promise<{ weight: any; review: any | null; photoCount: number }> {
  const { command: cmd, session } = p;
  const grams = await estimateGrams(pool, cmd.session_id, cmd.locker_id);
  const wtId = newId('wt');
  const wr = await pool.query(
    `INSERT INTO weight_reading(id, locker_id, session_id, command_id, stage, grams, threshold_grams, load_present)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [wtId, cmd.locker_id, cmd.session_id, cmd.id, cmd.stage, grams, REVIEW_WEIGHT_THRESHOLD_G, grams > REVIEW_WEIGHT_THRESHOLD_G],
  );
  const weight = wr.rows[0];

  if (!isReviewLocker(cmd.locker_id)) {
    publish(broker, 'weight.recorded', { weight: weightDTO(weight) });
    return { weight, review: null, photoCount: 0 };
  }

  // 复核三格：两角 × 两层，门况以当前关门动作为准（closed）
  const photoRows: any[] = [];
  for (const angle of REVIEW_ANGLES) {
    for (const layer of ['visible', 'hidden'] as PhotoLayer[]) {
      const rendered = renderPhoto({
        lockerId: cmd.locker_id, angle, layer, doorOpen: false,
        seq: cmd.seq, grams,
      });
      const photoId = newId('ph');
      const rel = savePhoto(dataDir, cmd.locker_id, photoId, rendered.buffer);
      const pr = await pool.query(
        `INSERT INTO photo_capture(id, locker_id, session_id, command_id, angle, layer, door_state,
                                    width, height, pixels, file_path, sha256, bytes, is_late)
         VALUES ($1,$2,$3,$4,$5,$6,'closed',$7,$8,$9,$10,$11,$12,false) RETURNING *`,
        [photoId, cmd.locker_id, cmd.session_id, cmd.id, angle, layer,
          rendered.width, rendered.height, rendered.pixels, rel, rendered.sha256, rendered.bytes],
      );
      photoRows.push(pr.rows[0]);
    }
  }

  // 每次关门一张复核工单（同一办理单的旧工单保持 open，列表只取最新）
  const rvId = newId('rv');
  const rr = await pool.query(
    `INSERT INTO locker_review(id, locker_id, session_id, close_command_id, weight_id)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [rvId, cmd.locker_id, cmd.session_id, cmd.id, weight.id],
  );
  const ticket = rr.rows[0];
  publish(broker, 'review.updated', { review: reviewDTO(ticket), lockerId: cmd.locker_id });
  publish(broker, 'weight.recorded', { weight: weightDTO(weight) });
  return { weight, review: ticket, photoCount: photoRows.length };
}

// 最终释放确认后：清 hold、结清该办理单全部未决/待补取工单。
// 已判定“留物”的工单保留 items_present 结论（补取记录需关联），仅把状态推进到 empty_confirmed。
export async function autoResolveReviews(pool: Pool, broker: Broker, sessionId: string, lockerId: string): Promise<void> {
  await pool.query('UPDATE locker SET review_hold=false, version=version+1, updated_at=now() WHERE id=$1', [lockerId]);
  const r = await pool.query(
    `UPDATE locker_review
       SET status='empty_confirmed',
           decision=CASE WHEN decision='items_present' THEN decision ELSE 'empty' END,
           handled_by=COALESCE(handled_by, 'system-release'),
           handled_note=CASE WHEN decision='items_present'
                        THEN '原顾客回原格补取后取空释放，工单结清（留物结论保留）'
                        ELSE '顾客最终取空释放，工单自动结清' END,
           handled_at=now()
     WHERE session_id=$1 AND status IN ('open','items_confirmed') RETURNING *`,
    [sessionId],
  );
  for (const row of r.rows) publish(broker, 'review.updated', { review: reviewDTO(row), lockerId });
}

// ---------------- 查询 ----------------
async function latestOpenTicket(pool: Pool, lockerId: string) {
  const r = await pool.query(
    `SELECT * FROM locker_review WHERE locker_id=$1 AND status='open'
     ORDER BY created_at DESC, close_command_id DESC LIMIT 1`,
    [lockerId],
  );
  return r.rows[0] ?? null;
}

// 活跃工单：待复核(open) 或已确认留物待补取(items_confirmed)
async function latestActiveTicket(pool: Pool, lockerId: string) {
  const r = await pool.query(
    `SELECT * FROM locker_review WHERE locker_id=$1 AND status IN ('open','items_confirmed')
     ORDER BY created_at DESC, close_command_id DESC LIMIT 1`,
    [lockerId],
  );
  return r.rows[0] ?? null;
}

export async function reviewOverview(pool: Pool) {
  const lockers = (await pool.query(
    `SELECT * FROM locker WHERE id = ANY($1) OR review_hold = true OR id IN (
       SELECT locker_id FROM locker_review WHERE status='open')
     ORDER BY id`,
    [['A-01', 'A-02', 'A-03']],
  )).rows;
  const items = [];
  for (const l of lockers) {
    const ticket = await latestActiveTicket(pool, l.id);
    const latestWeight = (await pool.query(
      'SELECT * FROM weight_reading WHERE locker_id=$1 ORDER BY created_at DESC LIMIT 1', [l.id],
    )).rows[0] ?? null;
    const openCount = (await pool.query(
      "SELECT count(*)::int AS n FROM locker_review WHERE locker_id=$1 AND status='open'", [l.id],
    )).rows[0].n;
    const session = l.current_session_id
      ? (await pool.query('SELECT id, status, receipt_code, item_count FROM session WHERE id=$1', [l.current_session_id])).rows[0] ?? null
      : null;
    items.push({
      locker: {
        id: l.id, zone: l.zone, size: l.size, status: l.status, doorState: l.door_state,
        lockState: l.lock_state, itemCount: l.item_count, reviewHold: l.review_hold,
        currentSessionId: l.current_session_id ?? null, version: l.version,
      },
      scenario: reviewScenario(l.id) ? {
        title: reviewScenario(l.id)!.title,
        thinItem: reviewScenario(l.id)!.thinItem ?? null,
        items: reviewScenario(l.id)!.items,
      } : null,
      openTicket: ticket ? reviewDTO(ticket) : null,
      latestWeight: latestWeight ? weightDTO(latestWeight) : null,
      openTicketCount: openCount,
      session: session ? {
        id: session.id, status: session.status, receiptCode: session.receipt_code ?? null, itemCount: session.item_count,
      } : null,
    });
  }
  return { items, thresholdGrams: REVIEW_WEIGHT_THRESHOLD_G };
}

export async function reviewDetail(pool: Pool, lockerId: string) {
  const lr = await pool.query('SELECT * FROM locker WHERE id=$1', [lockerId]);
  if (lr.rowCount === 0) throw reviewError(404, 'LOCKER_NOT_FOUND', '柜格不存在');
  const locker = lr.rows[0];
  const ticket = await latestActiveTicket(pool, lockerId);
  if (!ticket) throw reviewError(404, 'REVIEW_NOT_FOUND', `柜格 ${lockerId} 当前没有待复核/待补取工单`);

  const weight = (await pool.query('SELECT * FROM weight_reading WHERE id=$1', [ticket.weight_id])).rows[0];
  const closeCmd = (await pool.query('SELECT * FROM device_command WHERE id=$1', [ticket.close_command_id])).rows[0];
  const currentPhotos = (await pool.query(
    'SELECT * FROM photo_capture WHERE command_id=$1 ORDER BY angle, layer', [ticket.close_command_id],
  )).rows;
  const latePhotos = (await pool.query(
    'SELECT * FROM photo_capture WHERE locker_id=$1 AND session_id=$2 AND (is_late=true OR command_id<>$3) ORDER BY created_at',
    [lockerId, ticket.session_id, ticket.close_command_id],
  )).rows;
  const session = (await pool.query('SELECT * FROM session WHERE id=$1', [ticket.session_id])).rows[0];
  const ledger = (await pool.query(
    'SELECT * FROM item_ledger WHERE session_id=$1 ORDER BY id', [ticket.session_id],
  )).rows;
  const pickups = (await pool.query(
    'SELECT * FROM pickup_record WHERE review_id=$1 ORDER BY created_at', [ticket.id],
  )).rows;
  const doorMismatch = latePhotos.some((p) => p.door_state !== 'closed') && currentPhotos.every((p) => p.door_state === 'closed');

  return {
    review: reviewDTO(ticket),
    locker: {
      id: locker.id, zone: locker.zone, size: locker.size, status: locker.status, doorState: locker.door_state,
      lockState: locker.lock_state, itemCount: locker.item_count, reviewHold: locker.review_hold,
      currentSessionId: locker.current_session_id ?? null, version: locker.version,
    },
    weight: weightDTO(weight),
    closeCommand: {
      id: closeCmd.id, stage: closeCmd.stage, kind: closeCmd.kind, status: closeCmd.status,
      seq: closeCmd.seq, confirmedAt: closeCmd.confirmed_at, createdAt: closeCmd.created_at,
    },
    currentPhotos: currentPhotos.map(photoDTO),
    latePhotos: latePhotos.map(photoDTO),
    doorMismatch,
    session: {
      id: session.id, status: session.status, receiptCode: session.receipt_code ?? null,
      itemCount: session.item_count, createdAt: session.created_at,
    },
    ledger: ledger.map((x) => ({
      id: x.id, action: x.action, itemName: x.item_name, qty: x.qty, qtyAfter: x.qty_after, createdAt: x.created_at,
    })),
    pickups: pickups.map(pickupDTO),
    thresholdGrams: REVIEW_WEIGHT_THRESHOLD_G,
  };
}

// ---------------- 站员决策 ----------------
export async function decideReview(
  pool: Pool, broker: Broker, reviewId: string,
  decision: 'items_present' | 'empty', badge: string, note: string, evidencePhotoIds: string[],
) {
  return await (async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const tr = await client.query('SELECT * FROM locker_review WHERE id=$1 FOR UPDATE', [reviewId]);
      if (tr.rowCount === 0) throw reviewError(404, 'REVIEW_NOT_FOUND', '复核工单不存在');
      const ticket = tr.rows[0];
      if (ticket.status !== 'open') throw reviewError(409, 'REVIEW_RESOLVED', '该工单已复核结束');

      // 证据校验：必须引用本次关门指令的四张当前照片；晚到旧照片不能作为当前关门证据
      const photos = await client.query(
        'SELECT * FROM photo_capture WHERE id = ANY($1)', [evidencePhotoIds],
      );
      if (photos.rows.length !== 4) throw reviewError(400, 'EVIDENCE_INCOMPLETE', '须用本次关门的两角 × 两层共 4 张照片作为证据');
      const late = photos.rows.find((p) => p.is_late || p.command_id !== ticket.close_command_id);
      if (late) {
        throw reviewError(409, 'LATE_PHOTO_NOT_EVIDENCE',
          `晚到旧照片（${late.angle}/${late.layer}，门况 ${late.door_state}）不能替代当前关门证据`);
      }
      const angles = new Set(photos.rows.map((p) => p.angle));
      const layers = new Set(photos.rows.map((p) => p.layer));
      if (angles.size !== 2 || layers.size !== 2 || ![...angles].every((a) => ['front_left', 'back_right'].includes(a))) {
        throw reviewError(400, 'EVIDENCE_ANGLE_MISSING', '证据必须覆盖两个拍摄方位与 visible/hidden 两层');
      }

      const status = decision === 'items_present' ? 'items_confirmed' : 'empty_confirmed';
      await client.query(
        `UPDATE locker_review SET status=$1, decision=$2, handled_by=$3, handled_note=$4, handled_at=now() WHERE id=$5`,
        [status, decision, badge, note.slice(0, 200), reviewId],
      );
      if (decision === 'items_present') {
        // 确认留物：格口保持占用并加复核 hold，下一位顾客不可选格
        await client.query(
          'UPDATE locker SET review_hold=true, version=version+1, updated_at=now() WHERE id=$1',
          [ticket.locker_id],
        );
      }
      const updated = (await client.query('SELECT * FROM locker_review WHERE id=$1', [reviewId])).rows[0];
      const locker = (await client.query('SELECT * FROM locker WHERE id=$1', [ticket.locker_id])).rows[0];
      await client.query('COMMIT');
      publish(broker, 'review.updated', { review: reviewDTO(updated), lockerId: ticket.locker_id });
      publish(broker, 'locker.updated', { locker: {
        id: locker.id, zone: locker.zone, size: locker.size, status: locker.status,
        doorState: locker.door_state, lockState: locker.lock_state, itemCount: locker.item_count,
        currentSessionId: locker.current_session_id ?? null, reviewHold: locker.review_hold,
        version: locker.version, updatedAt: locker.updated_at,
      } });
      return reviewDTO(updated);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  })();
}

// ---------------- 晚到旧照片注入（A-03 门况差异） ----------------
export async function injectLatePhoto(pool: Pool, broker: Broker, dataDir: string, lockerId: string) {
  if (!isReviewLocker(lockerId)) throw reviewError(400, 'NOT_REVIEW_LOCKER', '该柜格不在复核模拟场景内');
  const lr = await pool.query('SELECT * FROM locker WHERE id=$1 FOR UPDATE', [lockerId]);
  if (lr.rowCount === 0) throw reviewError(404, 'LOCKER_NOT_FOUND', '柜格不存在');
  const sessionId = lr.rows[0].current_session_id;
  if (!sessionId) throw reviewError(409, 'NO_ACTIVE_SESSION', '该格口当前没有办理，无法注入旧照片');
  // 旧照片取自最近一次 OPEN 指令（开门阶段），门况为 open
  const openCmd = (await pool.query(
    `SELECT * FROM device_command WHERE locker_id=$1 AND kind='OPEN' AND status='confirmed'
     ORDER BY created_at DESC LIMIT 1`, [lockerId],
  )).rows[0];
  if (!openCmd) throw reviewError(409, 'NO_OPEN_COMMAND', '缺少可关联的开门指令');
  const sc = reviewScenario(lockerId)!;
  const rows: any[] = [];
  for (const angle of REVIEW_ANGLES) {
    const rendered = renderPhoto({
      lockerId, angle, layer: 'visible', doorOpen: true, seq: openCmd.seq, grams: sc.totalGrams,
    });
    const photoId = newId('ph');
    const rel = savePhoto(dataDir, lockerId, photoId, rendered.buffer);
    const pr = await pool.query(
      `INSERT INTO photo_capture(id, locker_id, session_id, command_id, angle, layer, door_state,
                                  width, height, pixels, file_path, sha256, bytes, is_late)
       VALUES ($1,$2,$3,$4,$5,'visible','open',$6,$7,$8,$9,$10,$11,true) RETURNING *`,
      [photoId, lockerId, sessionId, openCmd.id, angle, rendered.width, rendered.height,
        rendered.pixels, rel, rendered.sha256, rendered.bytes],
    );
    rows.push(pr.rows[0]);
  }
  publish(broker, 'review.updated', { lockerId, latePhotoInjected: true });
  return { injected: rows.length, photos: rows.map(photoDTO), openCommandId: openCmd.id };
}

// ---------------- 未结案顾客回原格补取 ----------------
export async function recordPickup(
  pool: Pool, broker: Broker, p: { touchId: string; code: string },
) {
  const code = String(p.code ?? '').trim();
  if (!/^\d{4,8}$/.test(code)) throw reviewError(400, 'BAD_CODE', '请输入 4–8 位回执码');
  const rr = await pool.query(
    `SELECT s.* FROM receipt r JOIN session s ON s.id = r.session_id WHERE r.code=$1`, [code],
  );
  if (rr.rowCount === 0) throw reviewError(404, 'RECEIPT_NOT_FOUND', '未找到该回执');
  const session = rr.rows[0];
  if (session.status !== 'active') throw reviewError(409, 'SESSION_CLOSED', '该办理已结束，无需补取');
  const locker = (await pool.query('SELECT * FROM locker WHERE id=$1', [session.locker_id])).rows[0];
  if (!locker.review_hold) {
    throw reviewError(409, 'NOT_UNDER_REVIEW_HOLD', '该格口不在复核留物状态，请使用普通「取回/续办」');
  }
  const ticket = await latestActiveTicket(pool, locker.id);
  if (!ticket || ticket.decision !== 'items_present') {
    throw reviewError(409, 'REVIEW_NOT_CONFIRMED', '留物尚未经站员复核确认，不能补取');
  }
  const items = await pool.query(
    `SELECT item_name AS name,
            SUM(CASE WHEN action IN ('deposit','add') THEN qty ELSE -qty END)::int AS qty
     FROM item_ledger WHERE session_id=$1 GROUP BY item_name
     HAVING SUM(CASE WHEN action IN ('deposit','add') THEN qty ELSE -qty END) > 0 ORDER BY MIN(id)`,
    [session.id],
  );
  const summary = items.rows.map((i) => `${i.name}×${i.qty}`).join('、');
  const pk = await pool.query(
    `INSERT INTO pickup_record(id, review_id, session_id, locker_id, touch_id, receipt_code, item_summary)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [newId('pk'), ticket.id, session.id, locker.id, p.touchId, code, summary],
  );
  // 补取期间把前台工位租约绑回原办理单
  await pool.query(
    `INSERT INTO desk_lease(touch_id, session_id, acquired_at, released_at, release_reason)
     VALUES ($1,$2,now(),NULL,'')
     ON CONFLICT (touch_id) DO UPDATE SET session_id=EXCLUDED.session_id, acquired_at=now(),
       released_at=NULL, release_reason=''`,
    [p.touchId, session.id],
  );
  publish(broker, 'desk.updated', { touchId: p.touchId, sessionId: session.id });
  publish(broker, 'review.updated', { review: reviewDTO(ticket), lockerId: locker.id, pickup: pickupDTO(pk.rows[0]) });
  return {
    pickup: pickupDTO(pk.rows[0]),
    session: {
      id: session.id, lockerId: session.locker_id, status: session.status,
      receiptCode: session.receipt_code, itemCount: session.item_count,
    },
    items: items.rows,
  };
}

// ---------------- 复核相关不变量 ----------------
export async function reviewInvariants(pool: Pool): Promise<string[]> {
  const errors: string[] = [];
  const held = await pool.query('SELECT * FROM locker WHERE review_hold=true');
  for (const l of held.rows) {
    if (l.status !== 'occupied' || !l.current_session_id) errors.push(`hold 柜格 ${l.id} 未处于占用状态`);
    const s = (await pool.query('SELECT * FROM session WHERE id=$1', [l.current_session_id])).rows[0];
    if (!s || s.status !== 'active') errors.push(`hold 柜格 ${l.id} 未绑定 active 办理`);
    const confirmed = await pool.query(
      "SELECT 1 FROM locker_review WHERE locker_id=$1 AND decision='items_present' LIMIT 1", [l.id],
    );
    if (confirmed.rowCount === 0) errors.push(`hold 柜格 ${l.id} 缺少 items_present 复核工单`);
  }
  const tickets = await pool.query('SELECT * FROM locker_review');
  for (const t of tickets.rows) {
    const cmd = (await pool.query('SELECT * FROM device_command WHERE id=$1', [t.close_command_id])).rows[0];
    if (!cmd) { errors.push(`复核工单 ${t.id} 的关门指令不存在`); continue; }
    if (cmd.kind !== 'LOCK' || cmd.status !== 'confirmed') errors.push(`复核工单 ${t.id} 关联的不是已确认关门指令`);
    const wt = (await pool.query('SELECT * FROM weight_reading WHERE id=$1', [t.weight_id])).rows[0];
    if (!wt || wt.command_id !== t.close_command_id) errors.push(`复核工单 ${t.id} 的荷重记录与关门指令不对应`);
    if (t.status === 'open') {
      const photos = await pool.query(
        'SELECT DISTINCT angle, layer FROM photo_capture WHERE command_id=$1 AND is_late=false', [t.close_command_id],
      );
      if (photos.rowCount !== 4) errors.push(`复核工单 ${t.id} 当前关门证据缺角/缺层（${photos.rowCount}/4）`);
      const big = await pool.query('SELECT 1 FROM photo_capture WHERE command_id=$1 AND pixels > 2400000 LIMIT 1', [t.close_command_id]);
      if ((big.rowCount ?? 0) > 0) errors.push(`复核工单 ${t.id} 存在超过 240 万像素的高清图`);
    }
  }
  const pickups = await pool.query('SELECT * FROM pickup_record');
  for (const p of pickups.rows) {
    const t = (await pool.query('SELECT * FROM locker_review WHERE id=$1', [p.review_id])).rows[0];
    if (!t || t.decision !== 'items_present') errors.push(`补取记录 ${p.id} 未关联 items_present 工单`);
    if (t && t.session_id !== p.session_id) errors.push(`补取记录 ${p.id} 办理单与工单不一致`);
  }
  return errors;
}

export async function reviewCounts(pool: Pool) {
  const q = async (sql: string) => (await pool.query(sql)).rows[0].count as number;
  return {
    weightReadings: await q('SELECT count(*)::int AS count FROM weight_reading'),
    photoCaptures: await q('SELECT count(*)::int AS count FROM photo_capture'),
    latePhotos: await q('SELECT count(*)::int AS count FROM photo_capture WHERE is_late=true'),
    reviews: await q('SELECT count(*)::int AS count FROM locker_review'),
    openReviews: await q("SELECT count(*)::int AS count FROM locker_review WHERE status='open'"),
    itemsConfirmed: await q("SELECT count(*)::int AS count FROM locker_review WHERE status='items_confirmed'"),
    emptyConfirmed: await q("SELECT count(*)::int AS count FROM locker_review WHERE status='empty_confirmed'"),
    heldLockers: await q('SELECT count(*)::int AS count FROM locker WHERE review_hold=true'),
    pickups: await q('SELECT count(*)::int AS count FROM pickup_record'),
    decodedPixelLimit: 2_400_000,
  };
}

export function ensureDataDir(base: string): string {
  const dir = process.env.REVIEW_DATA_DIR || path.resolve(base, 'data');
  fs.mkdirSync(path.join(dir, 'review-photos'), { recursive: true });
  return dir;
}
