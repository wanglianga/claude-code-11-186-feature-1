// 前端自测量埋点：验收脚本通过 window.__LUGGAGE__ 读取反馈耗时、恢复等待、
// 实时事件环与晚到回执归属。所有环形容量固定，避免整班运行时无限增长。

export interface FeedbackRec {
  n: number;
  iter: number;
  action: string;
  ms: number;
}

export interface RecoveryRec {
  ord: number;
  kind: 'receipt' | 'verify' | 'approval';
  hasReceipt: boolean;
  profileDown: boolean;
  ms: number;
  tag?: string;
  at: number;
}

export interface EventRec {
  type: string;
  recvAt: number;
  [key: string]: unknown;
}

interface RecoveryMark {
  t0: number;
  kind: 'receipt' | 'verify' | 'approval';
  hasReceipt: boolean;
  tag?: string;
}

const FEEDBACK_CAP = 1200;
const RECOVERY_CAP = 400;
const EVENT_CAP = 300;
const REVIEW_CAP = 300;

// 单窗同时解码高清图的硬上限（含 hidden 传感层）
export const DECODED_PIXEL_LIMIT = 2_400_000;

export interface ReviewEvidenceRec { lockerId: string; ms: number; at: number }
export interface ReviewResponseRec {
  scope: 'cross' | 'same'; lockerId: string; bytes: number; photos: number; ms: number; at: number;
}

class LuggageMetrics {
  feedback: FeedbackRec[] = [];
  recovery: RecoveryRec[] = [];
  events: EventRec[] = [];
  receipts: Record<string, { code: string; sessionId: string; commandId?: string; lockerId?: string; at: number }> = {};
  lastJourney: { sessionId: string; lockerId: string; touchId: string; at: number } | null = null;
  iter = 0;
  profileDown = false;
  // 柜格复核
  reviewEvidence: ReviewEvidenceRec[] = [];
  reviewResponses: ReviewResponseRec[] = [];
  private evidenceT0: number | null = null;
  private decoded = new Map<string, number>(); // 单窗在解码图片 id -> 像素
  private maxDecodedPixels = 0;
  private fbSeq = 0;
  private recSeq = 0;
  private recoveryMark: RecoveryMark | null = null;

  setIter(i: number) {
    this.iter = i;
  }

  setLastJourney(j: { sessionId: string; lockerId: string; touchId: string }) {
    this.lastJourney = { ...j, at: Date.now() };
  }

  setProfileDown(v: boolean) {
    this.profileDown = v;
  }

  // 在点击处理函数最开始调用；下一帧（含即时反馈的提交与绘制）记录耗时
  click(action: string): number {
    const t0 = performance.now();
    requestAnimationFrame(() => {
      const ms = Math.round((performance.now() - t0) * 100) / 100;
      this.feedback.push({ n: ++this.fbSeq, iter: this.iter, action, ms });
      if (this.feedback.length > FEEDBACK_CAP) {
        this.feedback.splice(0, this.feedback.length - FEEDBACK_CAP);
      }
    });
    return t0;
  }

  startRecovery(mark: Omit<RecoveryMark, 't0'> & { t0?: number }) {
    this.recoveryMark = { t0: mark.t0 ?? performance.now(), kind: mark.kind, hasReceipt: mark.hasReceipt, tag: mark.tag };
  }

  // 恢复工作区首次可操作时调用，返回本次等待毫秒
  consumeRecovery(hasReceipt: boolean): number | null {
    const mark = this.recoveryMark;
    if (!mark) return null;
    this.recoveryMark = null;
    const ms = Math.round((performance.now() - mark.t0) * 100) / 100;
    this.recovery.push({
      ord: ++this.recSeq,
      kind: mark.kind,
      hasReceipt,
      profileDown: this.profileDown,
      ms,
      tag: mark.tag,
      at: Date.now(),
    });
    if (this.recovery.length > RECOVERY_CAP) this.recovery.splice(0, this.recovery.length - RECOVERY_CAP);
    return ms;
  }

  pushEvent(e: Record<string, unknown>) {
    const rec: EventRec = { ...(e as EventRec), recvAt: Date.now() };
    this.events.push(rec);
    if (this.events.length > EVENT_CAP) this.events.splice(0, this.events.length - EVENT_CAP);
    if (e.type === 'receipt.issued' && e.receipt) {
      const r = e.receipt as any;
      this.receipts[r.sessionId] = {
        code: r.code,
        sessionId: r.sessionId,
        commandId: r.commandId ?? undefined,
        lockerId: (e.locker as any)?.id ?? r.lockerId,
        at: Date.now(),
      };
    }
  }

  // ---------- 柜格复核 ----------
  // 换格起点：记录“首份可核证据到达”计时
  startEvidence(): void {
    this.evidenceT0 = performance.now();
  }
  consumeEvidence(lockerId: string): number | null {
    if (this.evidenceT0 == null) return null;
    const ms = Math.round((performance.now() - this.evidenceT0) * 100) / 100;
    this.evidenceT0 = null;
    this.reviewEvidence.push({ lockerId, ms, at: Date.now() });
    if (this.reviewEvidence.length > REVIEW_CAP) this.reviewEvidence.splice(0, this.reviewEvidence.length - REVIEW_CAP);
    return ms;
  }
  recordResponse(rec: ReviewResponseRec): void {
    this.reviewResponses.push(rec);
    if (this.reviewResponses.length > REVIEW_CAP) this.reviewResponses.splice(0, this.reviewResponses.length - REVIEW_CAP);
  }
  // 单窗解码像素记账：图片挂载/卸载时调用，hidden 层同样计入；返回当前在解码总量
  trackDecode(id: string, pixels: number, active: boolean): { total: number; withinLimit: boolean } {
    if (active) this.decoded.set(id, pixels); else this.decoded.delete(id);
    let total = 0;
    for (const v of this.decoded.values()) total += v;
    this.maxDecodedPixels = Math.max(this.maxDecodedPixels, total);
    return { total, withinLimit: total <= DECODED_PIXEL_LIMIT };
  }
  get decodedPixels(): number {
    let total = 0;
    for (const v of this.decoded.values()) total += v;
    return total;
  }
  get maxDecoded(): number { return this.maxDecodedPixels; }
  clearDecodes(): void { this.decoded.clear(); }

  snapshot() {
    return {
      feedback: this.feedback,
      recovery: this.recovery,
      events: this.events.slice(-120),
      receipts: this.receipts,
      lastJourney: this.lastJourney,
      iter: this.iter,
      profileDown: this.profileDown,
      reviewEvidence: this.reviewEvidence,
      reviewResponses: this.reviewResponses,
      decodedPixels: this.decodedPixels,
      maxDecodedPixels: this.maxDecodedPixels,
      decodedPixelLimit: DECODED_PIXEL_LIMIT,
    };
  }
}

export const metrics = new LuggageMetrics();

if (typeof window !== 'undefined') {
  (window as unknown as { __LUGGAGE__: LuggageMetrics }).__LUGGAGE__ = metrics;
}
