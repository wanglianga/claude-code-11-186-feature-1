import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api, fmtTime,
  PHOTO_ANGLE_LABEL, PHOTO_LAYER_LABEL, DECODED_PIXEL_LIMIT,
  type LockerReview, type ReviewOverviewItem, type ReviewDetail, type PhotoCapture,
} from '../lib/api';
import { toast, Spinner, Badge } from '../components/kit';
import { metrics } from '../lib/metrics';
import { realtime } from '../lib/realtime';

// 模块级“上一次拉取的格口”：面板随概览/详情切换会重挂载，跨格/同格判定需跨挂载保留
let lastFetchedLocker: string | null = null;

// 单窗图片：挂载即记账解码像素（hidden 层同样计入），卸载即释放，保证单窗同时解码 ≤240 万
function TrackedImage({ photo, testid, onDecode }: { photo: PhotoCapture; testid: string; onDecode?: (total: number) => void }) {
  const [total, setTotal] = useState(0);
  useEffect(() => {
    const r = metrics.trackDecode(photo.id, photo.pixels, true);
    setTotal(r.total);
    onDecode?.(r.total);
    return () => {
      const r2 = metrics.trackDecode(photo.id, photo.pixels, false);
      onDecode?.(r2.total);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [photo.id, photo.pixels]);
  return (
    <div className="photo-frame" data-testid={testid} data-photo-id={photo.id} data-pixels={photo.pixels}>
      <img
        src={photo.url}
        alt={`${photo.lockerId} ${PHOTO_ANGLE_LABEL[photo.angle]} ${PHOTO_LAYER_LABEL[photo.layer]}`}
        data-testid="review-photo-img"
        data-angle={photo.angle}
        data-layer={photo.layer}
        data-late={photo.isLate}
        data-decoded-total={total}
        width={photo.width}
        height={photo.height}
      />
      <div className="photo-meta mono">
        {photo.isLate && <b style={{ color: 'var(--amber)' }}>🕒 晚到旧照片 · </b>}
        {PHOTO_ANGLE_LABEL[photo.angle]} · {PHOTO_LAYER_LABEL[photo.layer]} · 门况{photo.doorState === 'closed' ? '关闭' : '打开'}
        · {photo.width}×{photo.height}（{(photo.pixels / 10000).toFixed(1)} 万像素）
      </div>
    </div>
  );
}

// ---------------- 概览（站员先看概览） ----------------
export function ReviewOverviewPanel({ token, onOpen }: { token: string; onOpen: (lockerId: string) => void }) {
  const [items, setItems] = useState<ReviewOverviewItem[]>([]);
  const [loading, setLoading] = useState(true);
  const lastLocker = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ items: ReviewOverviewItem[]; thresholdGrams: number }>('/staff/review/overview', token);
      setItems(r.items);
    } catch (e: any) { toast(e?.message || '复核概览加载失败', 'error'); }
    finally { setLoading(false); }
  }, [token]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const unsub = realtime.subscribe((e: any) => {
      if (['review.updated', 'locker.updated', 'weight.recorded'].includes(e.type)) void load();
    });
    return unsub;
  }, [load]);

  const openLocker = (lockerId: string) => {
    // 换格（含首次进入）即开始“首份可核证据”计时
    if (lastLocker.current !== lockerId) metrics.startEvidence();
    lastLocker.current = lockerId;
    onOpen(lockerId);
  };

  if (loading) return <div className="staff-card"><Spinner className="dark" /> 加载复核概览…</div>;

  return (
    <div className="staff-card" data-testid="review-overview">
      <h3>柜格复核 · 概览
        <Badge tone="blue">关门荷重 + 两角照片对位</Badge>
        <button className="btn btn-ghost btn-sm" data-testid="review-refresh" style={{ marginLeft: 'auto' }} onClick={load}>刷新</button>
      </h3>
      <p className="muted" style={{ marginTop: 0, fontSize: 14 }}>
        顾客最后一次关门后，先在本概览确认格口状态，再点格口查看本次关门的两角原图与荷重记录；晚到旧照片会被隔离，不能作为当前关门证据。
      </p>
      <div className="review-grid">
        {items.map((it) => {
          const t = it.openTicket;
          return (
            <button
              key={it.locker.id}
              className="review-cell"
              data-testid="review-overview-cell"
              data-locker-id={it.locker.id}
              data-hold={it.locker.reviewHold}
              data-ticket={t?.status ?? 'none'}
              onClick={() => openLocker(it.locker.id)}
            >
              <div className="review-cell-head">
                <span className="mono review-cell-id">{it.locker.id}</span>
                {it.locker.reviewHold
                  ? <Badge tone="red" data-testid="review-hold-badge">留物 hold·禁选</Badge>
                  : t?.status === 'open'
                    ? <Badge tone="amber">待复核</Badge>
                    : t?.status === 'items_confirmed'
                      ? <Badge tone="red">待补取</Badge>
                      : <Badge tone="green">已结清</Badge>}
              </div>
              <div className="review-cell-title">{it.scenario?.title ?? '常规柜格'}</div>
              {it.scenario?.thinItem && <div className="review-cell-thin">含薄件：{it.scenario.thinItem}（前左角易漏看）</div>}
              <div className="review-cell-kv">
                <span>关门荷重</span>
                <b data-testid="overview-weight">{it.latestWeight ? `${it.latestWeight.grams} g` : '—'}</b>
              </div>
              <div className="review-cell-kv">
                <span>留物判定</span>
                <b>{it.latestWeight?.loadPresent ? '有负载' : '无负载'}</b>
              </div>
              <div className="review-cell-kv">
                <span>关联办理</span>
                <b className="mono" style={{ fontSize: 12 }}>{it.session?.id ?? '—'}</b>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ---------------- 格口复核详情（切原图） ----------------
export function ReviewDetailPanel({ token, lockerId, onBack }: { token: string; lockerId: string; onBack: () => void }) {
  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [error, setError] = useState('');
  const [angle, setAngle] = useState<'front_left' | 'back_right'>('front_left');
  const [layer, setLayer] = useState<'visible' | 'hidden'>('visible');
  const [selectedPhotoId, setSelectedPhotoId] = useState<string | null>(null);
  const [viewed, setViewed] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [decodedTotal, setDecodedTotal] = useState(0);
  const evidenceConsumed = useRef(false);

  // 带响应体大小与耗时的拉取（记录跨格/同格回看响应量）
  const fetchDetail = useCallback(async (id: string) => {
    const t0 = performance.now();
    const res = await fetch(`/api/staff/review/lockers/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const d = await res.json().catch(() => null);
      throw new Error(d?.error?.message ?? `请求失败（${res.status}）`);
    }
    const text = await res.text();
    const data = JSON.parse(text) as ReviewDetail;
    const bytes = Number(res.headers.get('content-length')) || new Blob([text]).size || text.length;
    const ms = Math.round((performance.now() - t0) * 100) / 100;
    const scope: 'cross' | 'same' = lastFetchedLocker && lastFetchedLocker !== id ? 'cross' : 'same';
    metrics.recordResponse({
      scope, lockerId: id, bytes, photos: data.currentPhotos.length + data.latePhotos.length, ms, at: Date.now(),
    });
    lastFetchedLocker = id;
    return data;
  }, [token]);

  const load = useCallback(async (id: string) => {
    try {
      const data = await fetchDetail(id);
      setDetail(data);
      setError('');
      // 首份可核证据（本次关门 4 张照片元数据 + 荷重）到达
      if (!evidenceConsumed.current && data.currentPhotos.length === 4) {
        metrics.consumeEvidence(id);
        evidenceConsumed.current = true;
      }
    } catch (e: any) {
      setError(e?.message || '复核详情加载失败');
    }
  }, [fetchDetail]);

  useEffect(() => {
    evidenceConsumed.current = false;
    setViewed(new Set());
    setAngle('front_left');
    setLayer('visible');
    setSelectedPhotoId(null);
    void load(lockerId);
  }, [lockerId, load]);

  useEffect(() => {
    const unsub = realtime.subscribe((e: any) => {
      if (e?.lockerId === lockerId && ['review.updated', 'weight.recorded'].includes(e.type)) void load(lockerId);
    });
    return unsub;
  }, [lockerId, load]);

  // 单窗当前图片：优先显式选择（晚到照片也可在隔离警示下查看），否则按方位/层取当前关门照片
  const currentPhoto: PhotoCapture | null = useMemo(() => {
    if (!detail) return null;
    if (selectedPhotoId) {
      const hit = [...detail.currentPhotos, ...detail.latePhotos].find((p) => p.id === selectedPhotoId);
      if (hit) return hit;
    }
    return detail.currentPhotos.find((p) => p.angle === angle && p.layer === layer) ?? null;
  }, [detail, angle, layer, selectedPhotoId]);

  // 切换方位/层时回到“当前关门照片”，避免晚到图被当成当前证据
  useEffect(() => { setSelectedPhotoId(null); }, [angle, layer]);

  // 查看即登记为“已核对证据”（晚到照片不计入证据核对清单）
  useEffect(() => {
    if (currentPhoto && !currentPhoto.isLate) setViewed((prev) => {
      if (prev.has(currentPhoto.id)) return prev;
      const next = new Set(prev); next.add(currentPhoto.id); return next;
    });
  }, [currentPhoto]);

  const allCurrentViewed = detail ? detail.currentPhotos.every((p) => viewed.has(p.id)) : false;
  const decided = detail ? detail.review.status !== 'open' : false;

  const decide = async (decision: 'items_present' | 'empty') => {
    if (!detail) return;
    if (!allCurrentViewed) { toast('请先把两个方位 × 两层共 4 张当前关门照片全部查看核对', 'error', 3800); return; }
    setBusy(true);
    try {
      await api.post(`/staff/review/${detail.review.id}/decide`, {
        decision,
        evidencePhotoIds: detail.currentPhotos.map((p) => p.id),
      }, token);
      toast(decision === 'items_present' ? '已确认留物：格口保持占用并暂停下一位选格，等原顾客补取' : '已确认空格结论', 'ok', 4200);
      await load(lockerId);
    } catch (e: any) { toast(e?.message || '复核提交失败', 'error', 4600); }
    finally { setBusy(false); }
  };

  const injectLate = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ injected: number }>(`/staff/review/lockers/${lockerId}/inject-late`, {}, token);
      toast(`已注入 ${r.injected} 张晚到旧照片（开门门况），它们不能替代当前关门证据`, 'info', 4600);
      await load(lockerId);
    } catch (e: any) { toast(e?.message || '晚到照片注入失败', 'error'); }
    finally { setBusy(false); }
  };

  if (error) {
    return (
      <div className="staff-card" data-testid="review-detail-error">
        <h3>柜格 {lockerId} 复核</h3>
        <div className="profile-error">{error}</div>
        <button className="btn btn-ghost btn-sm" data-testid="review-back" onClick={onBack}>返回概览</button>
      </div>
    );
  }
  if (!detail) return <div className="staff-card"><Spinner className="dark" /> 加载 {lockerId} 复核证据…</div>;

  return (
    <div data-testid="review-detail" data-locker-id={lockerId}>
      <div className="staff-card">
        <h3>柜格复核 · {lockerId}
          <Badge tone="blue">{detail.locker.size} 号 · {detail.locker.zone} 区</Badge>
          {detail.locker.reviewHold && <Badge tone="red" data-testid="detail-hold-badge">留物 hold·下一位不可选</Badge>}
          <button className="btn btn-ghost btn-sm" data-testid="review-back" style={{ marginLeft: 'auto' }} onClick={onBack}>← 返回概览</button>
        </h3>

        {/* 荷重记录与那次关门指令对位 */}
        <div className="review-match" data-testid="review-match">
          <div className="review-match-box">
            <div className="muted" style={{ fontSize: 13, fontWeight: 700 }}>关门荷重记录</div>
            <div className="review-weight" data-testid="review-weight" data-load={detail.weight.loadPresent}>
              {detail.weight.grams} <small>g</small>
            </div>
            <div className="muted" style={{ fontSize: 13 }}>
              阈值 {detail.thresholdGrams}g · {detail.weight.loadPresent ? '判定有负载' : '判定无负载'} · {fmtTime(detail.weight.createdAt)}
            </div>
          </div>
          <div className="review-match-arrow">⇄</div>
          <div className="review-match-box">
            <div className="muted" style={{ fontSize: 13, fontWeight: 700 }}>那次关门指令</div>
            <div className="mono" style={{ fontSize: 15, marginTop: 6 }} data-testid="review-close-command">
              {detail.closeCommand.stage} · seq {detail.closeCommand.seq}
            </div>
            <div className="muted" style={{ fontSize: 13 }}>
              {detail.closeCommand.kind} / {detail.closeCommand.status} · 确认 {fmtTime(detail.closeCommand.confirmedAt)}
            </div>
            <div className="mono muted" style={{ fontSize: 11, marginTop: 4 }}>{detail.closeCommand.id}</div>
          </div>
          <div className="review-match-arrow">⇄</div>
          <div className="review-match-box">
            <div className="muted" style={{ fontSize: 13, fontWeight: 700 }}>两角照片证据</div>
            <div style={{ fontSize: 18, fontWeight: 800, marginTop: 6 }}>{detail.currentPhotos.length} 张当前关门照片</div>
            <div className="muted" style={{ fontSize: 13 }}>两个方位 × visible/hidden 两层，门况均为关闭</div>
          </div>
        </div>

        {detail.doorMismatch && (
          <div className="review-warning" data-testid="review-door-mismatch">
            ⚠️ 检测到晚到旧照片与当前关门门况不一致（旧照片为开门状态）：旧照片仅作留档，不能替代本次关门证据。
          </div>
        )}

        {/* 方位 + 图层切换：单窗同一时间只解码一张高清图 */}
        <div className="review-viewer">
          <div className="review-switch-row">
            <div className="mode-seg" role="group" aria-label="拍摄方位">
              {(['front_left', 'back_right'] as const).map((a) => (
                <button key={a} className={angle === a ? 'on' : ''} data-testid="angle-tab" data-angle={a} onClick={() => setAngle(a)}>
                  {PHOTO_ANGLE_LABEL[a]}
                </button>
              ))}
            </div>
            <div className="mode-seg" role="group" aria-label="图像层">
              {(['visible', 'hidden'] as const).map((l) => (
                <button key={l} className={layer === l ? 'on' : ''} data-testid="layer-tab" data-layer={l} onClick={() => setLayer(l)}>
                  {PHOTO_LAYER_LABEL[l]}{l === 'hidden' ? '（计入像素）' : ''}
                </button>
              ))}
            </div>
            <span className="muted mono" style={{ fontSize: 13 }} data-testid="decoded-pixels">
              单窗在解码 {decodedTotal.toLocaleString()} / 上限 {DECODED_PIXEL_LIMIT.toLocaleString()} 像素
            </span>
          </div>
          {currentPhoto?.isLate && (
            <div className="review-warning" data-testid="late-view-warning">
              🕒 当前查看的是晚到旧照片（门况{currentPhoto.doorState === 'open' ? '打开' : '关闭'}），仅留档对照，不能替代本次关门证据。
            </div>
          )}
          {currentPhoto && <TrackedImage photo={currentPhoto} testid="review-current-photo" onDecode={setDecodedTotal} />}
        </div>

        {/* 4 张当前证据核对清单 */}
        <h4 style={{ margin: '16px 0 8px' }}>本次关门证据核对清单（须逐张查看）</h4>
        <div className="evidence-list">
          {detail.currentPhotos.map((p) => (
            <button
              key={p.id}
              className={`evidence-chip ${viewed.has(p.id) ? 'viewed' : ''}`}
              data-testid="evidence-chip"
              data-photo-id={p.id}
              data-viewed={viewed.has(p.id)}
              onClick={() => { setSelectedPhotoId(null); setAngle(p.angle); setLayer(p.layer); }}
            >
              {viewed.has(p.id) ? '✅' : '⬜'} {PHOTO_ANGLE_LABEL[p.angle]} · {PHOTO_LAYER_LABEL[p.layer]}
            </button>
          ))}
        </div>

        {/* 晚到旧照片隔离区 */}
        <h4 style={{ margin: '16px 0 8px' }}>晚到旧照片（隔离留档，不可作为当前证据）</h4>
        {detail.latePhotos.length === 0 ? (
          <div className="muted" style={{ fontSize: 14 }} data-testid="late-photo-empty">暂无晚到旧照片</div>
        ) : (
          <div className="evidence-list" data-testid="late-photo-list">
            {detail.latePhotos.map((p) => (
              <button
                key={p.id}
                className="evidence-chip late"
                data-testid="late-photo-chip"
                data-photo-id={p.id}
                data-door={p.doorState}
                onClick={() => setSelectedPhotoId(p.id)}
                title="晚到旧照片：门况与本次关门不同，不能用于本次复核"
              >
                🕒 {PHOTO_ANGLE_LABEL[p.angle]} · 门况{p.doorState === 'open' ? '打开' : '关闭'} · 晚到
              </button>
            ))}
          </div>
        )}

        {/* 决策 */}
        <div className="review-actions" data-testid="review-actions">
          <button className="btn btn-green" data-testid="review-decide-items" disabled={busy || decided} onClick={() => decide('items_present')}>
            {busy ? <Spinner /> : '✅ 两角与荷重一致，确认留物（本格禁下一位选格）'}
          </button>
          <button className="btn btn-ghost" data-testid="review-decide-empty" disabled={busy || decided} onClick={() => decide('empty')}>
            确认空格
          </button>
          <button className="btn btn-amber btn-sm" data-testid="inject-late" disabled={busy || decided} onClick={injectLate}>
            模拟器：注入晚到旧照片
          </button>
        </div>
        {decided && (
          <div className="review-decided" data-testid="review-decided" data-decision={detail.review.decision}>
            复核结论：{detail.review.decision === 'items_present' ? '确认留物' : '确认空格'} · {detail.review.handledBy} · {fmtTime(detail.review.handledAt)}
            <div className="muted" style={{ fontSize: 13 }}>{detail.review.handledNote}</div>
          </div>
        )}

        {/* 物品流水与补取记录 */}
        <h4 style={{ margin: '18px 0 8px' }}>办理单 {detail.session.id} 物品流水 / 补取记录</h4>
        <div className="table-scroll" style={{ maxHeight: 240 }}>
          <table className="data-table">
            <thead><tr><th>动作</th><th>物品</th><th>数量</th><th>动作后</th><th>时间</th></tr></thead>
            <tbody>
              {detail.ledger.map((x) => (
                <tr key={x.id} data-testid="review-ledger-row"><td>{x.action}</td><td>{x.itemName}</td><td>{x.qty}</td><td>{x.qtyAfter}</td><td>{fmtTime(x.createdAt)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        {detail.pickups.length > 0 && (
          <div className="review-pickups" data-testid="review-pickups">
            {detail.pickups.map((p) => (
              <div key={p.id} className="review-pickup-row">
                🧾 原顾客回原格补取：{p.itemSummary} · 回执 {p.receiptCode ?? '—'} · {fmtTime(p.createdAt)}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------- 复核记录 ----------------
export function ReviewRecordsPanel({ token }: { token: string }) {
  const [data, setData] = useState<any>(null);
  useEffect(() => {
    api.get('/staff/review/records', token).then(setData).catch((e) => toast(e?.message || '复核记录加载失败', 'error'));
  }, [token]);
  if (!data) return <div className="staff-card"><Spinner className="dark" /> 加载复核记录…</div>;
  return (
    <>
      <div className="staff-card">
        <h3>复核工单（留物 / 空格结论）</h3>
        <div className="table-scroll" style={{ maxHeight: '30vh' }}>
          <table className="data-table">
            <thead><tr><th>工单</th><th>柜格</th><th>办理单</th><th>状态</th><th>结论</th><th>处理人</th><th>时间</th></tr></thead>
            <tbody>
              {data.reviews.map((r: any) => (
                <tr key={r.id} data-testid="review-record-row" data-decision={r.decision}>
                  <td className="mono" style={{ fontSize: 12 }}>{r.id}</td>
                  <td className="mono">{r.lockerId}</td>
                  <td className="mono">{r.sessionId}</td>
                  <td><Badge tone={r.status === 'open' ? 'amber' : 'green'}>{r.status}</Badge></td>
                  <td data-testid="review-record-decision">{r.decision}</td>
                  <td>{r.handledBy ?? '—'}</td>
                  <td>{fmtTime(r.handledAt ?? r.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="staff-card">
        <h3>关门荷重记录</h3>
        <div className="table-scroll" style={{ maxHeight: '26vh' }}>
          <table className="data-table">
            <thead><tr><th>柜格</th><th>荷重 g</th><th>阈值 g</th><th>负载</th><th>关门阶段</th><th>时间</th></tr></thead>
            <tbody>
              {data.weights.map((w: any) => (
                <tr key={w.id} data-testid="weight-record-row"><td className="mono">{w.lockerId}</td><td>{w.grams}</td><td>{w.thresholdGrams}</td><td>{w.loadPresent ? '有' : '无'}</td><td>{w.stage}</td><td>{fmtTime(w.createdAt)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="staff-card">
        <h3>照片取证记录（含晚到旧照片与 hidden 层，单张 192 万像素）</h3>
        <div className="table-scroll" style={{ maxHeight: '26vh' }}>
          <table className="data-table">
            <thead><tr><th>柜格</th><th>方位</th><th>层</th><th>门况</th><th>像素</th><th>晚到</th><th>sha256</th></tr></thead>
            <tbody>
              {data.photos.map((p: any) => (
                <tr key={p.id} data-testid="photo-record-row" data-late={p.isLate}>
                  <td className="mono">{p.lockerId}</td><td>{PHOTO_ANGLE_LABEL[p.angle]}</td><td>{PHOTO_LAYER_LABEL[p.layer]}</td>
                  <td>{p.doorState === 'closed' ? '关闭' : '打开'}</td><td className="mono">{p.pixels}</td>
                  <td>{p.isLate ? '是' : '否'}</td><td className="mono" style={{ fontSize: 11 }}>{p.sha256.slice(0, 16)}…</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="staff-card">
        <h3>回原格补取记录</h3>
        <div className="table-scroll" style={{ maxHeight: '22vh' }}>
          <table className="data-table">
            <thead><tr><th>补取号</th><th>柜格</th><th>办理单</th><th>回执</th><th>物品</th><th>时间</th></tr></thead>
            <tbody>
              {data.pickups.map((p: any) => (
                <tr key={p.id} data-testid="pickup-record-row"><td className="mono" style={{ fontSize: 12 }}>{p.id}</td><td className="mono">{p.lockerId}</td><td className="mono">{p.sessionId}</td><td className="mono">{p.receiptCode ?? '—'}</td><td>{p.itemSummary}</td><td>{fmtTime(p.createdAt)}</td></tr>
              ))}
              {data.pickups.length === 0 && <tr><td colSpan={6} className="muted">暂无补取记录</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

export type { LockerReview };
