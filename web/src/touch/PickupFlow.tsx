import { useState } from 'react';
import { api, TOUCH_ID, type PickupResult } from '../lib/api';
import { metrics } from '../lib/metrics';
import { navigate } from '../lib/router';
import { toast, Spinner } from '../components/kit';

// 未结案顾客回原格补取：格口已经站员复核确认留物（review hold），凭原回执在原格补取
export default function PickupFlow() {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PickupResult | null>(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);

  const submit = async () => {
    const c = code.trim();
    if (!/^\d{4,8}$/.test(c)) { toast('请输入 4–8 位数字回执码', 'error'); return; }
    metrics.click('pickup-submit');
    setBusy(true); setError(null);
    try {
      const r = await api.post<PickupResult>('/touch/pickup', { touchId: TOUCH_ID, code: c });
      setResult(r);
      toast(`已核验留物，可回原格 ${r.session.lockerId} 补取`, 'ok', 3200);
    } catch (e: any) {
      setError({ code: e?.code ?? 'PICKUP_FAILED', message: e?.message || '补取核验失败' });
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    return (
      <section className="card resume-wrap" data-testid="pickup-done" data-locker-id={result.session.lockerId}>
        <div className="flow-head">
          <h2>回原格补取已登记</h2>
          <button className="btn btn-ghost btn-sm" data-testid="pickup-back-home" onClick={() => navigate('/')}>返回待客页</button>
        </div>
        <div className="card" style={{ boxShadow: 'none', background: '#f4fbf7', borderColor: '#bfe6d4' }}>
          <div className="kv-grid">
            <span className="k">原柜格</span><span className="v mono" data-testid="pickup-locker">{result.session.lockerId}</span>
            <span className="k">原办理单</span><span className="v mono">{result.session.id}</span>
            <span className="k">原回执码</span><span className="v mono" data-testid="pickup-receipt">{result.session.receiptCode}</span>
            <span className="k">留物</span><span className="v" data-testid="pickup-items">{result.items.map((i) => `${i.name}×${i.qty}`).join('、')}</span>
            <span className="k">补取登记号</span><span className="v mono" style={{ fontSize: 13 }}>{result.pickup.id}</span>
          </div>
        </div>
        <p className="muted" style={{ fontSize: 16 }}>
          该格口此前经站员两角照片 + 关门荷重复核确认留物并暂停下一位选格；您现在可回原格继续取放，全部取空后格口才会重新开放。
        </p>
        <div className="row" style={{ justifyContent: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-primary btn-lg" data-testid="pickup-enter-workspace" onClick={() => navigate(`/workspace/${result.session.id}?recover=pickup`)}>
            🔓 进入原格补取 / 取空释放
          </button>
          <button className="btn btn-ghost btn-lg" data-testid="pickup-finish-home" onClick={() => navigate('/')}>先离开，稍后再办</button>
        </div>
      </section>
    );
  }

  return (
    <section className="card resume-wrap" data-testid="pickup-entry">
      <div className="flow-head">
        <h2>回原格补取（复核留物）</h2>
        <button className="btn btn-ghost btn-sm" data-testid="pickup-nav-home" onClick={() => navigate('/')}>返回待客页</button>
      </div>
      <div className="card" style={{ boxShadow: 'none', background: '#f8fafd' }}>
        <label style={{ fontWeight: 800, fontSize: 18, color: 'var(--navy)' }} htmlFor="pickup-code-input">
          输入原回执码，核验站员已确认的留物
        </label>
        <input
          id="pickup-code-input"
          className="code-input"
          data-testid="pickup-code-input"
          inputMode="numeric"
          maxLength={8}
          placeholder="例如 591163"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
          onKeyDown={(e) => { if (e.key === 'Enter') void submit(); }}
        />
        <button className="btn btn-green btn-lg btn-block" data-testid="pickup-submit" disabled={busy} onClick={submit}>
          {busy ? <><Spinner /> 核验中…</> : '🧾 凭原回执回原格补取'}
        </button>
      </div>
      {error && (
        <div className="login-error" data-testid="pickup-error" data-code={error.code} style={{ marginBottom: 0 }}>
          {error.message}（{error.code}）
        </div>
      )}
      <p className="muted" style={{ fontSize: 15 }}>
        仅当格口处于「复核确认留物、等待原顾客补取」状态时使用；普通取件/续办请走「取回 / 续办」。
      </p>
    </section>
  );
}
