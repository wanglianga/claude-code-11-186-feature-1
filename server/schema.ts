// 数据库结构与种子数据。所有状态以 PostgreSQL 为事实来源；
// 设备指令/回执/物品流水全部落表，保证晚到回执可按原指令归属、两类办理记录可核对。

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS staff (
  badge      TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'station_agent',
  pin_sha    TEXT NOT NULL,
  shift      TEXT NOT NULL DEFAULT 'day',
  active     BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS locker (
  id                 TEXT PRIMARY KEY,          -- 柜格编号，如 A-01
  zone               TEXT NOT NULL,
  size               TEXT NOT NULL CHECK (size IN ('S','M','L')),
  status             TEXT NOT NULL DEFAULT 'free'
                     CHECK (status IN ('free','occupied','maintenance')),
  door_state         TEXT NOT NULL DEFAULT 'closed' CHECK (door_state IN ('open','closed')),
  lock_state         TEXT NOT NULL DEFAULT 'locked' CHECK (lock_state IN ('locked','unlocked')),
  item_count         INTEGER NOT NULL DEFAULT 0 CHECK (item_count >= 0),
  current_session_id TEXT,
  review_hold        BOOLEAN NOT NULL DEFAULT false, -- 柜格复核确认留物：下一位顾客不可选格，直到原顾客补取释放
  version            INTEGER NOT NULL DEFAULT 0,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_locker_status ON locker(status);

CREATE SEQUENCE IF NOT EXISTS session_seq START 1;

CREATE TABLE IF NOT EXISTS session (
  id                  TEXT PRIMARY KEY,         -- 办理单号 LS-YYYYMMDD-####
  seq                 INTEGER NOT NULL DEFAULT nextval('session_seq'),
  touch_id            TEXT NOT NULL,            -- 发起办理的触屏终端
  channel             TEXT NOT NULL DEFAULT 'touch',
  locker_id           TEXT NOT NULL REFERENCES locker(id),
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed')),
  receipt_code        TEXT UNIQUE,              -- 原回执码；无回执时为 NULL（走待核）
  receipt_state       TEXT NOT NULL DEFAULT 'none' CHECK (receipt_state IN ('none','issued')),
  item_count          INTEGER NOT NULL DEFAULT 0,
  visit_count         INTEGER NOT NULL DEFAULT 1,
  resume_count        INTEGER NOT NULL DEFAULT 0,
  first_recovered_at  TIMESTAMPTZ,
  client_request_id   TEXT UNIQUE,
  note                TEXT NOT NULL DEFAULT '',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_session_status ON session(status);
CREATE INDEX IF NOT EXISTS idx_session_touch  ON session(touch_id);
CREATE INDEX IF NOT EXISTS idx_session_locker ON session(locker_id);

CREATE TABLE IF NOT EXISTS device_command (
  id                TEXT PRIMARY KEY,            -- 指令 id（UUID）
  client_request_id TEXT NOT NULL UNIQUE,       -- 客户端幂等键
  session_id        TEXT NOT NULL REFERENCES session(id),
  locker_id         TEXT NOT NULL REFERENCES locker(id),
  seq               INTEGER NOT NULL,            -- 同一办理单内单调递增
  stage             TEXT NOT NULL,              -- deposit_open/deposit_lock/mid_open/mid_lock/release_open/release_lock
  kind              TEXT NOT NULL CHECK (kind IN ('OPEN','LOCK')),
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','confirmed','rejected')),
  result            JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_cmd_session  ON device_command(session_id);
CREATE INDEX IF NOT EXISTS idx_cmd_pending  ON device_command(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_cmd_locker   ON device_command(locker_id);

CREATE TABLE IF NOT EXISTS receipt (
  id         TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session(id),
  command_id TEXT REFERENCES device_command(id),
  code       TEXT NOT NULL UNIQUE,              -- 回执/取件码
  kind       TEXT NOT NULL DEFAULT 'deposit' CHECK (kind IN ('deposit')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_receipt_session ON receipt(session_id);

CREATE TABLE IF NOT EXISTS item_ledger (
  id          BIGSERIAL PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES session(id),
  seq         INTEGER NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('deposit','retrieve_one','add','retrieve_all')),
  item_name   TEXT NOT NULL,
  qty         INTEGER NOT NULL CHECK (qty > 0),
  qty_after   INTEGER NOT NULL CHECK (qty_after >= 0),
  operator    TEXT NOT NULL DEFAULT 'customer',
  command_id  TEXT REFERENCES device_command(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ledger_session ON item_ledger(session_id);

CREATE TABLE IF NOT EXISTS verification_request (
  id           TEXT PRIMARY KEY,                -- VR-xxxx
  session_id   TEXT NOT NULL REFERENCES session(id),
  touch_id     TEXT NOT NULL,
  locker_id    TEXT NOT NULL REFERENCES locker(id),
  hint         TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','approved','rejected')),
  handled_by   TEXT,
  handled_note TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  handled_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_verify_status ON verification_request(status);

-- 前台工位资源租约：触屏离开/办理结束即释放，未结束办理仍可被找回
CREATE TABLE IF NOT EXISTS desk_lease (
  touch_id       TEXT PRIMARY KEY,
  session_id     TEXT,
  acquired_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at    TIMESTAMPTZ,
  release_reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS desk_event (
  id         BIGSERIAL PRIMARY KEY,
  touch_id   TEXT NOT NULL,
  session_id TEXT,
  event      TEXT NOT NULL CHECK (event IN ('acquire','release')),
  reason     TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS staff_token (
  token      TEXT PRIMARY KEY,
  badge      TEXT NOT NULL REFERENCES staff(badge),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '12 hours'
);

-- 设备通道全部入站事件审计：晚到/重复回执的归属判定依据
CREATE TABLE IF NOT EXISTS device_event_log (
  id         BIGSERIAL PRIMARY KEY,
  event_id   TEXT NOT NULL,
  command_id TEXT,
  session_id TEXT,
  locker_id  TEXT,
  stage      TEXT,
  outcome    TEXT NOT NULL,   -- applied | idempotent | late_ignored | unknown_command | rejected_items_remain
  detail     TEXT NOT NULL DEFAULT '',
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_eventlog_cmd ON device_event_log(command_id);

-- ---------- 柜格复核：荷重 / 两角照片 / 复核工单 ----------
-- 每次关门（LOCK 指令确认）产生一条荷重读数；复核场景格同时产生两角 × 两层照片。
CREATE TABLE IF NOT EXISTS weight_reading (
  id              TEXT PRIMARY KEY,            -- wt_xxx
  locker_id       TEXT NOT NULL REFERENCES locker(id),
  session_id      TEXT NOT NULL REFERENCES session(id),
  command_id      TEXT NOT NULL REFERENCES device_command(id), -- 对应那次关门指令
  stage           TEXT NOT NULL,
  grams           INTEGER NOT NULL,
  threshold_grams INTEGER NOT NULL,
  load_present    BOOLEAN NOT NULL,            -- grams > threshold
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_weight_locker ON weight_reading(locker_id, created_at);
CREATE INDEX IF NOT EXISTS idx_weight_command ON weight_reading(command_id);

-- 柜内两角照片：每个关门事件 × 两个拍摄方位 × visible/hidden 两层（hidden 同样下发并计入像素预算）
CREATE TABLE IF NOT EXISTS photo_capture (
  id            TEXT PRIMARY KEY,              -- ph_xxx
  locker_id     TEXT NOT NULL REFERENCES locker(id),
  session_id    TEXT NOT NULL REFERENCES session(id),
  command_id    TEXT NOT NULL REFERENCES device_command(id),
  angle         TEXT NOT NULL CHECK (angle IN ('front_left','back_right')),
  layer         TEXT NOT NULL CHECK (layer IN ('visible','hidden')),
  door_state    TEXT NOT NULL CHECK (door_state IN ('open','closed')), -- 拍摄瞬间门况
  width         INTEGER NOT NULL,
  height        INTEGER NOT NULL,
  pixels        INTEGER NOT NULL,
  file_path     TEXT NOT NULL,
  sha256        TEXT NOT NULL,
  bytes         INTEGER NOT NULL,
  is_late       BOOLEAN NOT NULL DEFAULT false, -- 晚到旧照片：不能替代当前关门证据
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_photo_locker ON photo_capture(locker_id, created_at);
CREATE INDEX IF NOT EXISTS idx_photo_command ON photo_capture(command_id);

-- 复核工单：站员把“两角照片 + 那次关门荷重”对上后，才能确认留物/空格
CREATE TABLE IF NOT EXISTS locker_review (
  id                TEXT PRIMARY KEY,          -- rv_xxx
  locker_id         TEXT NOT NULL REFERENCES locker(id),
  session_id        TEXT NOT NULL REFERENCES session(id),
  close_command_id  TEXT NOT NULL REFERENCES device_command(id), -- 被复核的那次关门
  weight_id         TEXT NOT NULL REFERENCES weight_reading(id),
  status            TEXT NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open','items_confirmed','empty_confirmed')),
  decision          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (decision IN ('pending','items_present','empty')),
  handled_by        TEXT,
  handled_note      TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  handled_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_review_status ON locker_review(status);
CREATE INDEX IF NOT EXISTS idx_review_locker ON locker_review(locker_id);

-- 未结案顾客回原格补取记录（凭原回执，格口处于复核留物 hold）
CREATE TABLE IF NOT EXISTS pickup_record (
  id          TEXT PRIMARY KEY,                -- pk_xxx
  review_id   TEXT NOT NULL REFERENCES locker_review(id),
  session_id  TEXT NOT NULL REFERENCES session(id),
  locker_id   TEXT NOT NULL REFERENCES locker(id),
  touch_id    TEXT NOT NULL,
  receipt_code TEXT,
  item_summary TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pickup_session ON pickup_record(session_id);
`;

// 36 个柜格：A 区偏小件、B 区中件、C 区混合
const LOCKER_PATTERN: Array<'S' | 'M' | 'L'> = [
  'S', 'S', 'M', 'M', 'S', 'M', 'L', 'M', 'S', 'L', 'M', 'L',
];

export function seedLockers(): Array<{ id: string; zone: string; size: 'S' | 'M' | 'L' }> {
  const rows: Array<{ id: string; zone: string; size: 'S' | 'M' | 'L' }> = [];
  for (const zone of ['A', 'B', 'C']) {
    for (let i = 1; i <= 12; i++) {
      rows.push({ id: `${zone}-${String(i).padStart(2, '0')}`, zone, size: LOCKER_PATTERN[i - 1] });
    }
  }
  return rows;
}

// 演示账号：STAFF-001 / 123456（值班站员 林岚），STAFF-002 / 123456（周野）
export const SEED_STAFF = [
  { badge: 'STAFF-001', name: '林岚', role: '值班站员', shift: 'day', pin: '123456' },
  { badge: 'STAFF-002', name: '周野', role: '站员', shift: 'day', pin: '123456' },
];

export const PIN_SALT = 'luggage-station-local-sim-v1';

export function pinSha(pin: string): string {
  // 仅用于本地模拟演示；生产应使用带盐慢哈希
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  return createHash('sha256').update(`${PIN_SALT}::${pin}`).digest('hex');
}
