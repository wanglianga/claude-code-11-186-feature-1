import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { Broker } from './bus';
import { applyDeviceEvent, commandDTO } from './domain';

export interface DevicePolicy {
  mode: 'auto' | 'manual';
  openDelayMs: number;   // OPEN 指令模拟设备反馈延迟
  confirmDelayMs: number; // LOCK 指令模拟设备反馈延迟（可调大以复现“回执晚到”）
}

// 本地柜机模拟：所有指令都经过同一入站 applyDeviceEvent，
// 自动模式按策略延迟回送设备确认；手动模式保持 pending，由站员台/验收脚本确认。
export class CabinetSimulator {
  policy: DevicePolicy = {
    mode: (process.env.DEVICE_MODE as 'auto' | 'manual') || 'auto',
    openDelayMs: Number(process.env.DEVICE_OPEN_DELAY_MS || 70),
    confirmDelayMs: Number(process.env.DEVICE_CONFIRM_DELAY_MS || 110),
  };
  private timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly pool: Pool, private readonly broker: Broker) {}

  setPolicy(patch: Partial<DevicePolicy>): DevicePolicy {
    this.policy = { ...this.policy, ...patch };
    return this.policy;
  }

  clearTimers(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  delayFor(stage: string): number {
    return stage.endsWith('_open') ? this.policy.openDelayMs : this.policy.confirmDelayMs;
  }

  // 指令落库并提交后调用
  dispatch(cmd: { id: string; stage: string }): void {
    if (this.policy.mode !== 'auto') return;
    const delay = this.delayFor(cmd.stage);
    const timer = setTimeout(() => {
      this.timers.delete(cmd.id);
      this.confirm(cmd.id, 'device-auto').catch((err) => {
        console.error(`[device] auto confirm failed for ${cmd.id}`, err.message);
      });
    }, delay);
    timer.unref?.();
    this.timers.set(cmd.id, timer);
  }

  async confirm(commandId: string, source = 'staff') {
    const timer = this.timers.get(commandId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(commandId);
    }
    const event = { eventId: `evt_${randomUUID()}`, commandId, source };
    return applyDeviceEvent(this.pool, this.broker, event);
  }

  async confirmAllPending() {
    const rows = (await this.pool.query(
      "SELECT id FROM device_command WHERE status='pending' ORDER BY created_at, seq",
    )).rows;
    const results = [];
    for (const r of rows) {
      results.push(await this.confirm(r.id, 'staff-all'));
    }
    return { confirmed: results.filter((r) => r.applied).length, total: rows.length, results };
  }

  // 模拟设备通道晚到/重复推送同一指令的确认（回执仍归原指令）
  async injectLate(commandId: string) {
    const event = { eventId: `evt_late_${randomUUID()}`, commandId, source: 'device-late' };
    return applyDeviceEvent(this.pool, this.broker, event);
  }

  async rawCommand(sessionId: string, stage: string, kind: 'OPEN' | 'LOCK') {
    const s = await this.pool.query('SELECT locker_id, status FROM session WHERE id=$1', [sessionId]);
    if (s.rowCount === 0) throw Object.assign(new Error('session not found'), { status: 404, code: 'SESSION_NOT_FOUND' });
    if (s.rows[0].status !== 'active') throw Object.assign(new Error('session closed'), { status: 409, code: 'SESSION_CLOSED' });
    const id = `cmd_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const seqRow = await this.pool.query('SELECT COALESCE(MAX(seq),0)+1 AS n FROM device_command WHERE session_id=$1', [sessionId]);
    const reqId = `admin-raw-${randomUUID()}`;
    const r = await this.pool.query(
      `INSERT INTO device_command(id, client_request_id, session_id, locker_id, seq, stage, kind, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending') RETURNING *`,
      [id, reqId, sessionId, s.rows[0].locker_id, seqRow.rows[0].n, stage, kind],
    );
    this.broker.publish({ type: 'command.updated', command: commandDTO(r.rows[0]) });
    return commandDTO(r.rows[0]);
  }

  async pendingList() {
    const r = await this.pool.query(
      `SELECT c.*, s.touch_id, s.receipt_code, l.id AS locker_code, l.zone
       FROM device_command c
       JOIN session s ON s.id = c.session_id
       JOIN locker l ON l.id = c.locker_id
       WHERE c.status='pending' ORDER BY c.created_at, c.seq`,
    );
    return r.rows.map((c) => ({
      ...commandDTO(c),
      touchId: c.touch_id, receiptCode: c.receipt_code ?? null, lockerCode: c.locker_code, zone: c.zone,
    }));
  }
}
