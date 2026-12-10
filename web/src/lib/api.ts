// 极简 API 客户端：同源 /api，错误带 code/status
export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new ApiError(res.status, data?.error?.code ?? 'HTTP_ERROR', data?.error?.message ?? `请求失败（${res.status}）`);
  }
  return data as T;
}

export const api = {
  get: <T = any>(path: string, token?: string) => request<T>('GET', path, undefined, token),
  post: <T = any>(path: string, body?: unknown, token?: string) => request<T>('POST', path, body ?? {}, token),
};

export const uuid = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `req-${Date.now()}-${Math.random().toString(16).slice(2)}`;

export const TOUCH_ID = 'kiosk-main';

// ---- 领域 DTO 类型（与服务端对应） ----
export interface Locker {
  id: string; zone: string; size: 'S' | 'M' | 'L';
  status: 'free' | 'occupied' | 'maintenance';
  doorState: 'open' | 'closed'; lockState: 'locked' | 'unlocked';
  itemCount: number; currentSessionId: string | null; reviewHold?: boolean;
  version: number; updatedAt: string;
}
export interface Session {
  id: string; seq: number; touchId: string; channel: string; lockerId: string;
  status: 'active' | 'completed'; receiptCode: string | null; receiptState: 'none' | 'issued';
  itemCount: number; visitCount: number; resumeCount: number; firstRecoveredAt: string | null;
  note: string; createdAt: string; updatedAt: string; completedAt: string | null;
}
export interface Command {
  id: string; clientRequestId: string; sessionId: string; lockerId: string; seq: number;
  stage: string; kind: 'OPEN' | 'LOCK'; status: 'pending' | 'confirmed' | 'rejected';
  result: Record<string, unknown>; createdAt: string; confirmedAt: string | null;
}
export interface LedgerRow {
  id: number; sessionId: string; seq: number; action: string; itemName: string;
  qty: number; qtyAfter: number; operator: string; commandId: string | null; createdAt: string;
}
export interface VerifyRequest {
  id: string; sessionId: string; touchId: string; lockerId: string; hint: string;
  status: 'pending' | 'approved' | 'rejected'; handledBy: string | null; handledNote: string;
  createdAt: string; handledAt: string | null;
}
export interface SessionDetail {
  session: Session; locker: Locker; items: { name: string; qty: number }[];
  commands: Command[]; ledger: LedgerRow[]; pendingCommand: Command | null;
}

export const STAGE_LABEL: Record<string, string> = {
  deposit_open: '初存开门',
  deposit_lock: '初存落锁',
  mid_open: '中途开门',
  mid_lock: '中途落锁',
  release_open: '释放开门',
  release_lock: '最终释放落锁',
};

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ---- 柜格复核 DTO ----
// 单窗高清解码上限：单张 192 万像素，任何同时解码（含 hidden 传感层）累计 ≤240 万像素
export const DECODED_PIXEL_LIMIT = 2_400_000;
export const PHOTO_ANGLE_LABEL: Record<string, string> = {
  front_left: '前左角', back_right: '后右角',
};
export const PHOTO_LAYER_LABEL: Record<string, string> = {
  visible: '柜内实拍', hidden: '隐藏传感层',
};

export interface WeightReading {
  id: string; lockerId: string; sessionId: string; commandId: string; stage: string;
  grams: number; thresholdGrams: number; loadPresent: boolean; createdAt: string;
}
export interface PhotoCapture {
  id: string; lockerId: string; sessionId: string; commandId: string;
  angle: 'front_left' | 'back_right'; layer: 'visible' | 'hidden'; doorState: 'open' | 'closed';
  width: number; height: number; pixels: number; url: string; sha256: string; bytes: number;
  isLate: boolean; createdAt: string;
}
export interface LockerReview {
  id: string; lockerId: string; sessionId: string; closeCommandId: string; weightId: string;
  status: 'open' | 'items_confirmed' | 'empty_confirmed';
  decision: 'pending' | 'items_present' | 'empty';
  handledBy: string | null; handledNote: string; createdAt: string; handledAt: string | null;
}
export interface ReviewOverviewItem {
  locker: Locker & { reviewHold: boolean };
  scenario: { title: string; thinItem: string | null; items: { name: string; qty: number; gramsEach: number }[] } | null;
  openTicket: LockerReview | null;
  latestWeight: WeightReading | null;
  openTicketCount: number;
  session: { id: string; status: string; receiptCode: string | null; itemCount: number } | null;
}
export interface ReviewDetail {
  review: LockerReview;
  locker: Locker & { reviewHold: boolean };
  weight: WeightReading;
  closeCommand: { id: string; stage: string; kind: string; status: string; seq: number; confirmedAt: string | null; createdAt: string };
  currentPhotos: PhotoCapture[];
  latePhotos: PhotoCapture[];
  doorMismatch: boolean;
  session: { id: string; status: string; receiptCode: string | null; itemCount: number; createdAt: string };
  ledger: { id: number; action: string; itemName: string; qty: number; qtyAfter: number; createdAt: string }[];
  pickups: { id: string; itemSummary: string; receiptCode: string | null; createdAt: string }[];
  thresholdGrams: number;
}
export interface PickupResult {
  pickup: { id: string; reviewId: string; sessionId: string; lockerId: string; touchId: string; receiptCode: string | null; itemSummary: string; createdAt: string };
  session: { id: string; lockerId: string; status: string; receiptCode: string | null; itemCount: number };
  items: { name: string; qty: number }[];
}
