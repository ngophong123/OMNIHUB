'use client';
import { useCallback, useEffect, useState } from 'react';
import { formatDateTime } from '../lib/format';

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
type Session = { id: string; createdAt: string; expiresAt: string; _count: { orders: number } };
type Table = { id: string; name: string; active: boolean; qrEnabled: boolean; version: number; sessions: Session[] };
const labels = {
  vi: { title: 'Bàn & QR gọi món', enabled: 'Bật đặt món QR cho cửa hàng', add: 'Tạo bàn', name: 'Tên bàn', active: 'Hoạt động', qr: 'QR được bật', print: 'In / tải QR', rotate: 'Tạo lại QR', edit: 'Đổi tên', sessions: 'Phiên khách', close: 'Đóng phiên', orders: 'đơn', confirm: 'Tạo QR mới sẽ thu hồi mã cũ. Tiếp tục?', error: 'Không thể cập nhật bàn.', empty: 'Chưa có bàn nào.' },
  en: { title: 'Tables & QR ordering', enabled: 'Enable QR ordering for this store', add: 'Add table', name: 'Table name', active: 'Active', qr: 'QR enabled', print: 'Print / download QR', rotate: 'Regenerate QR', edit: 'Rename', sessions: 'Customer sessions', close: 'Close session', orders: 'orders', confirm: 'Regenerating the QR revokes the current code. Continue?', error: 'Could not update table.', empty: 'No tables yet.' },
};
const key = () => crypto.randomUUID();

export default function QrTablesPanel({ locale }: { locale: 'vi'|'en' }) {
  const t = labels[locale];
  const [tables, setTables] = useState<Table[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [qr, setQr] = useState<{ tableName: string; token: string; src: string } | null>(null);

  const call = useCallback(async <T,>(path: string, method = 'GET', body?: unknown): Promise<T> => {
    const res = await fetch(`${API}${path}`, {
      method,
      cache: 'no-store',
      credentials: 'include',
      headers: body ? { 'Content-Type': 'application/json', 'Idempotency-Key': key() } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error('REQUEST_FAILED');
    return res.json() as Promise<T>;
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [list, config] = await Promise.all([call<Table[]>('/admin/tables'), call<{ qrOrderingEnabled: boolean }>('/admin/tables/config')]);
      setTables(list);
      setEnabled(config.qrOrderingEnabled);
      setLoaded(true);
    } catch {
      setError(t.error);
    }
  }, [call, t.error]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { const src = qr?.src; return () => { if (src) URL.revokeObjectURL(src); }; }, [qr?.src]);
  useEffect(() => {
    if (!qr) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setQr(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [qr]);

  const showQr = async (tableName: string, token: string) => {
    try {
      const res = await fetch(`${API}/admin/tables/qr-code`, {
        credentials: 'include',
        cache: 'no-store',
        headers: { 'X-QR-Token': token },
      });
      if (!res.ok) throw new Error();
      const src = URL.createObjectURL(await res.blob());
      setQr(old => {
        if (old?.src) URL.revokeObjectURL(old.src);
        return { tableName, token, src };
      });
    } catch {
      setError(t.error);
    }
  };

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const trimmed = name.trim();
      const row = await call<{ token: string }>('/admin/tables', 'POST', { name: trimmed });
      setName('');
      await refresh();
      await showQr(trimmed, row.token);
    } catch {
      setError(t.error);
    } finally {
      setBusy(false);
    }
  };

  const update = async (table: Table, changes: Partial<Pick<Table, 'active'|'qrEnabled'>>) => {
    setBusy(true);
    try {
      await call(`/admin/tables/${table.id}`, 'PUT', { name: table.name, active: changes.active ?? table.active, qrEnabled: changes.qrEnabled ?? table.qrEnabled, expectedVersion: table.version });
      await refresh();
    } catch {
      setError(t.error);
    } finally {
      setBusy(false);
    }
  };

  const rename = async (table: Table) => {
    const next = window.prompt(t.name, table.name)?.trim();
    if (!next || next === table.name) return;
    setBusy(true);
    try {
      await call(`/admin/tables/${table.id}`, 'PUT', { name: next, active: table.active, qrEnabled: table.qrEnabled, expectedVersion: table.version });
      await refresh();
    } catch {
      setError(t.error);
    } finally {
      setBusy(false);
    }
  };

  const regenerate = async (table: Table) => {
    if (!window.confirm(t.confirm)) return;
    setBusy(true);
    try {
      const response = await call<{ token: string }>(`/admin/tables/${table.id}/regenerate-qr`, 'POST', { expectedVersion: table.version });
      await refresh();
      await showQr(table.name, response.token);
    } catch {
      setError(t.error);
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (value: boolean) => {
    setBusy(true);
    try {
      await call('/admin/tables/config', 'PUT', { enabled: value });
      setEnabled(value);
    } catch {
      setError(t.error);
    } finally {
      setBusy(false);
    }
  };

  const close = async (session: Session) => {
    setBusy(true);
    try {
      await call(`/admin/tables/sessions/${session.id}/close`, 'POST', {});
      await refresh();
    } catch {
      setError(t.error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="qrAdminPanel">
      <div className="qrAdminHeading">
        <div>
          <p className="eyebrow">OMNIHUB / CUSTOMER EXPERIENCE</p>
          <h2>{t.title}</h2>
        </div>
        <label className="qrEnable">
          <input type="checkbox" checked={enabled} disabled={busy || !loaded} onChange={e => void toggle(e.target.checked)} />
          {t.enabled}
        </label>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <form className="qrCreate" onSubmit={create}>
        <label>
          {t.name}
          <input value={name} onChange={e => setName(e.target.value)} maxLength={80} required />
        </label>
        <button disabled={busy}>{t.add}</button>
      </form>
      <div className="qrTableList">
        {tables.map(table => (
          <article className="qrTableCard" key={table.id}>
            <div className="qrTableTitle">
              <div>
                <h3>{table.name}</h3>
                <small>v{table.version}</small>
              </div>
              <div className="qrToggles">
                <label>
                  <input type="checkbox" checked={table.active} disabled={busy} onChange={e => void update(table, { active: e.target.checked })} />
                  {t.active}
                </label>
                <label>
                  <input type="checkbox" checked={table.qrEnabled} disabled={busy} onChange={e => void update(table, { qrEnabled: e.target.checked })} />
                  {t.qr}
                </label>
              </div>
            </div>
            <div className="qrActions">
              <button className="secondary" disabled={busy} onClick={() => void rename(table)}>{t.edit}</button>
              <button className="secondary" disabled={busy || !table.active} onClick={() => void regenerate(table)}>{t.rotate}</button>
            </div>
            {table.sessions.length > 0 && (
              <div className="qrSessions">
                <strong>{t.sessions}</strong>
                {table.sessions.map(session => (
                  <div key={session.id}>
                    <span>{formatDateTime(session.createdAt)} · {session._count.orders} {t.orders}</span>
                    <button className="textButton" disabled={busy} onClick={() => void close(session)}>{t.close}</button>
                  </div>
                ))}
              </div>
            )}
          </article>
        ))}
        {tables.length === 0 && <p className="empty">{t.empty}</p>}
      </div>
      {qr && (
        <div
          className="customerModalBackdrop"
          onClick={event => {
            if (event.target === event.currentTarget) setQr(null);
          }}
        >
          <section className="qrPrintCard" role="dialog" aria-modal="true" aria-labelledby="qr-print-title">
            <button type="button" className="customerClose" onClick={() => setQr(null)} aria-label={locale === 'vi' ? 'Đóng' : 'Close'}>×</button>
            <p className="eyebrow">{qr.tableName}</p>
            <h2 id="qr-print-title">{locale === 'vi' ? 'Quét để xem thực đơn' : 'Scan to view the menu'}</h2>
            <img src={qr.src} alt={`QR ordering for ${qr.tableName}`} />
            <p>{locale === 'vi' ? 'Quét mã để đặt món trực tiếp tại bàn.' : 'Scan to order directly at your table.'}</p>
            <div className="qrActions">
              <a className="qrDownload" href={qr.src} download={`omnihub-${qr.tableName.replace(/[^a-z0-9]+/gi, '-')}.svg`}>{locale === 'vi' ? 'Tải SVG' : 'Download SVG'}</a>
              <button type="button" onClick={() => window.print()}>{locale === 'vi' ? 'In mã QR' : 'Print QR'}</button>
            </div>
          </section>
        </div>
      )}
    </section>
  );
}
