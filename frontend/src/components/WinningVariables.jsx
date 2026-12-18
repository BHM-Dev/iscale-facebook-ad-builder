import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { authFetch } from '../lib/facebookApi';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000/api/v1';

const money = value => value == null ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value);
const preciseMoney = value => value == null ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
const percent = value => `${Math.round((value || 0) * 100)}%`;

export function ConcentrationNote({ concentration, rangeLabel }) {
  if (!concentration) return null;
  return <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
    <strong>{concentration.value}</strong> is {percent(concentration.share)} of known-format spend ({money(concentration.spend)}). If that drops {percent(concentration.drop)}, you would need to replace about {money(concentration.exposure)} {rangeLabel}. Consider building a second format.
  </div>;
}

export default function WinningVariables({ adAccountId, datePreset, dateFrom, dateTo, minLeads, onLoaded }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const requestRef = useRef(0);

  const load = useCallback(async () => {
    if (!adAccountId) return;
    const requestId = ++requestRef.current;
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ ad_account_id: adAccountId, dimension: 'format', min_leads: String(minLeads) });
      if (datePreset === 'custom' && dateFrom && dateTo) {
        params.set('date_from', dateFrom);
        params.set('date_to', dateTo);
      } else {
        params.set('date_preset', datePreset || 'last_14d');
      }
      const response = await authFetch(`${API_BASE}/winners/variables?${params}`);
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.detail || 'Creative variables could not be loaded.');
      if (requestId !== requestRef.current) return;
      setData(body);
      onLoaded?.(body);
    } catch (loadError) {
      if (requestId === requestRef.current) setError(loadError.message || 'Creative variables could not be loaded.');
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, [adAccountId, dateFrom, dateTo, datePreset, minLeads, onLoaded]);

  useEffect(() => { load(); }, [load]);

  const rangeLabel = data?.date_from && data?.date_to ? `per ${data.date_from} to ${data.date_to}` : 'per period';

  return <div className="space-y-3">
    {data?.max_cpl_available === false && <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"><strong>Estimated profit is unavailable.</strong> {data.max_cpl_reason || 'Max CPL has no revenue-per-lead value for this account.'}</div>}

    <div className="rounded-xl border border-gray-200 bg-white p-3 shadow-sm">
      <div className="flex flex-wrap items-center gap-3">
        <div className="text-sm font-semibold text-gray-900">{data ? `Format known for ${percent(data.coverage)} of spend` : 'Format coverage'}</div>
        <div className="h-2 min-w-40 flex-1 overflow-hidden rounded-full bg-gray-100" aria-hidden="true"><div className="h-full bg-indigo-600" style={{ width: percent(data?.coverage) }} /></div>
        <button type="button" onClick={load} className="rounded-lg border border-gray-200 p-2 text-gray-500 hover:bg-gray-50" title="Refresh"><RefreshCw size={14} className={loading ? 'animate-spin' : ''} /></button>
      </div>
      {data && <div className="mt-1 text-xs text-gray-500">{money(data.known_spend)} of {money(data.total_spend)} sits on creatives whose name carries an image or video tag. Angle and sub-angle arrive with tagging; format is the only variable the launched-ad names carry today.</div>}
    </div>

    {data?.concentration && <ConcentrationNote concentration={data.concentration} rangeLabel={rangeLabel} />}

    <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white shadow-sm">
      {error ? <div role="alert" className="p-8 text-center text-sm text-red-700">{error} <button type="button" onClick={load} className="ml-1 font-semibold underline">Retry</button></div>
        : loading && !data ? <div className="flex items-center justify-center gap-2 p-10 text-sm text-gray-400"><RefreshCw size={15} className="animate-spin" />Loading formats…</div>
        : !data?.rows?.length && !data?.unknown?.creatives ? <div className="p-10 text-center text-sm text-gray-500">No delivery for this account and range.</div>
        : <table className="w-full min-w-[720px] text-left text-xs">
          <thead className="border-b border-gray-200 bg-gray-50 text-[10px] font-semibold text-gray-500"><tr><th className="px-3 py-3">Format</th><th className="px-3 py-3 text-right">Concepts</th><th className="px-3 py-3 text-right">Spend</th><th className="px-3 py-3">Share of known</th><th className="px-3 py-3 text-right">Leads</th><th className="px-3 py-3 text-right">CPL</th><th className="px-3 py-3 text-right" title="leads × this niche's revenue per lead − spend">Est. profit ⓘ</th></tr></thead>
          <tbody className="divide-y divide-gray-100">
            {data.rows.map(row => <tr key={row.value} className={row.enough_data ? '' : 'bg-gray-50 text-gray-500'}>
              <td className="px-3 py-3 font-semibold text-gray-900">{row.value}{!row.enough_data && <span className="ml-2 rounded-full border border-gray-200 bg-white px-2 py-0.5 text-[10px] font-medium text-gray-500">inconclusive ({row.leads} leads)</span>}{data.concentration?.value === row.value && <span className="ml-2 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800">&gt;50%</span>}</td>
              <td className="px-3 py-3 text-right tabular-nums">{row.concepts}</td>
              <td className="px-3 py-3 text-right tabular-nums">{money(row.spend)}</td>
              <td className="px-3 py-3"><span className="mr-2 inline-block h-2 w-24 overflow-hidden rounded bg-gray-100 align-middle"><span className="block h-full bg-indigo-600" style={{ width: percent(row.share) }} /></span>{percent(row.share)}</td>
              <td className="px-3 py-3 text-right font-semibold tabular-nums">{row.leads}</td>
              <td className="px-3 py-3 text-right tabular-nums">{preciseMoney(row.cpl)}</td>
              <td className={`px-3 py-3 text-right font-semibold tabular-nums ${row.est_profit == null || !row.enough_data ? 'text-gray-400' : row.est_profit >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>{row.enough_data ? money(row.est_profit) : '—'}{row.enough_data && row.est_partial && row.est_profit != null && <div className="text-[9px] font-medium text-amber-700">partial estimate</div>}</td>
            </tr>)}
            <tr className="bg-gray-50 text-gray-500"><td className="px-3 py-3">Format unknown</td><td className="px-3 py-3 text-right tabular-nums">—</td><td className="px-3 py-3 text-right tabular-nums">{money(data.unknown.spend)}</td><td className="px-3 py-3" colSpan="4">{data.unknown.creatives} creative{data.unknown.creatives === 1 ? '' : 's'} with no image/video tag in the name · {data.unknown.leads} leads · not spread across formats</td></tr>
          </tbody>
        </table>}
    </div>
  </div>;
}
