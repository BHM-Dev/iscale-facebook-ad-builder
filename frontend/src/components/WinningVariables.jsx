import React, { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { authFetch } from '../lib/facebookApi';
import AwarenessSelect from './AwarenessSelect';
import { AWARENESS_OPTIONS, saveAwareness } from '../lib/awarenessApi';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000/api/v1';

const money = value => value == null ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(value);
const preciseMoney = value => value == null ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
const percent = value => `${Math.round((value || 0) * 100)}%`;
const coveragePercent = value => { const pct = (value || 0) * 100; return pct > 0 && pct < 100 ? `${(Math.floor(pct * 10) / 10).toFixed(1)}%` : `${Math.round(pct)}%`; };
const perDollar = value => value == null ? '—' : `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`;

export function ConcentrationNote({ concentration, noun = 'a format' }) {
  if (!concentration) return null;
  return <div role="status" className="rounded-lg border border-indigo-100 bg-indigo-50 px-3 py-2 text-xs text-indigo-900">
    <strong>{concentration.value}</strong> is {percent(concentration.share)} of spend that has {noun} ({money(concentration.spend)}). If it dropped {percent(concentration.drop)}, about {money(concentration.exposure)} of spend would need replacing.
  </div>;
}

const DIMENSIONS = {
  format: { label: 'Format', column: 'Format', tagWord: 'a format tag', unknown: 'Format unknown', loading: 'Loading formats…' },
  awareness: { label: 'Awareness level', column: 'Awareness level', tagWord: 'an awareness tag', unknown: 'Untagged', loading: 'Loading awareness levels…' },
};

export default function WinningVariables({ adAccountId, datePreset, dateFrom, dateTo, minLeads }) {
  const [dimension, setDimension] = useState('format');
  const [saving, setSaving] = useState('');
  const [saveError, setSaveError] = useState('');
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
      const params = new URLSearchParams({ ad_account_id: adAccountId, dimension, min_leads: String(minLeads) });
      if (datePreset === 'custom' && !(dateFrom && dateTo)) {
        params.set('date_preset', 'last_14d');
      } else if (datePreset === 'custom') {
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
    } catch (loadError) {
      if (requestId === requestRef.current) setError(loadError.message || 'Creative variables could not be loaded.');
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, [adAccountId, dateFrom, dateTo, datePreset, minLeads, dimension]);

  useEffect(() => { setData(null); setSaveError(''); }, [adAccountId, dimension]);

  const tag = async (concept, level) => {
    setSaving(concept);
    setSaveError('');
    try {
      await saveAwareness(adAccountId, concept, level);
      authFetch(`${API_BASE}/daily-close/event`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ event: 'winners_awareness_tagged', props: { level: level || 'cleared', source: 'queue' } }) }).catch(() => {});
      await load();
    } catch (failure) {
      setSaveError(failure.message);
    } finally {
      setSaving('');
    }
  };
  const copy = DIMENSIONS[dimension];
  useEffect(() => { load(); }, [load]);

  const rangeText = data?.date_from && data?.date_to ? `${data.date_from} to ${data.date_to}` : 'this range';

  return <div className="space-y-3">
    <div className="inline-flex rounded-lg border border-gray-200 bg-gray-50 p-0.5" role="group" aria-label="Variable">{Object.entries(DIMENSIONS).map(([value, item]) => <button key={value} type="button" aria-pressed={dimension === value} onClick={() => setDimension(value)} className={`rounded-md px-3 py-1.5 text-xs font-semibold ${dimension === value ? 'bg-white text-gray-950 shadow-sm' : 'text-gray-500 hover:text-gray-800'}`}>{item.label}</button>)}</div>
    {data?.max_cpl_available === false && <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"><strong>Estimated profit is unavailable.</strong> {data.max_cpl_reason || 'Max CPL has no revenue-per-lead value for this account.'}</div>}

    <div className="rounded-xl border border-gray-200 bg-white p-3 shadow-sm">
      <div className="flex flex-wrap items-center gap-3">
        <div className="text-sm font-semibold text-gray-900">{data?.total_spend > 0 ? `${coveragePercent(data.coverage)} of spend has ${copy.tagWord}` : `${copy.column} coverage`}</div>
        <div className="h-2 min-w-40 flex-1 overflow-hidden rounded-full bg-gray-100" aria-hidden="true"><div className="h-full bg-indigo-600" style={{ width: percent(data?.coverage) }} /></div>
        <button type="button" onClick={load} className="rounded-lg border border-gray-200 p-2 text-gray-500 hover:bg-gray-50" title="Refresh"><RefreshCw size={14} className={loading ? 'animate-spin' : ''} /></button>
      </div>
      {data && dimension === 'awareness' && <div className="mt-1 text-xs text-gray-500">Every ad that delivered {rangeText}, including paused ones. {money(data.known_spend)} of {money(data.total_spend)} is on concepts someone has tagged; the rest is untagged and not counted in any level. Tags are set by people, never guessed.</div>}
      {data && dimension === 'format' && <div className="mt-1 text-xs text-gray-500">Every ad that delivered {rangeText}, including paused ones: {money(data.known_spend)} of {money(data.total_spend)} is on creatives whose name says image or video (-IMG- / -VID- tag or file type). The rest is listed as unknown.</div>}
    </div>

    {dimension === 'awareness' && <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-600">
      <div>{AWARENESS_OPTIONS.map(([value, label, hint]) => <span key={value} className="mr-3 inline-block"><strong className="text-gray-800">{label}</strong>: {hint}</span>)}</div>
      <div className="mt-1">Levels add up spend from every niche in this account, and each niche has its own audience and messaging. Use this to see what you have tagged, not to rank one level against another across niches.</div>
    </div>}
    {dimension === 'awareness' && data && data.total_spend > 0 && data.coverage < 0.6 && <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">Only {coveragePercent(data.coverage)} of spend is tagged. Tag more before reading the table below.</div>}
    {saveError && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">{saveError}</div>}
    {data?.concentration && <ConcentrationNote concentration={data.concentration} noun={dimension === 'awareness' ? 'an awareness tag' : 'a format'} />}
    {data?.profit_hidden && <div role="status" className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-600">Profit is hidden: your account doesn’t have P&amp;L access.</div>}

    <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white shadow-sm">
      {error ? <div role="alert" className="p-8 text-center text-sm text-red-700">{error} <button type="button" onClick={load} className="ml-1 font-semibold underline">Retry</button></div>
        : loading && !data ? <div className="flex items-center justify-center gap-2 p-10 text-sm text-gray-400"><RefreshCw size={15} className="animate-spin" />{copy.loading}</div>
        : !data?.rows?.length && !data?.unknown?.creatives ? <div className="p-10 text-center text-sm text-gray-500">No delivery for this account and range.</div>
        : <table className="w-full min-w-[720px] text-left text-xs">
          <thead className="border-b border-gray-200 bg-gray-50 text-[10px] font-semibold text-gray-500"><tr><th className="px-3 py-3">{copy.column}</th><th className="px-3 py-3 text-right" title="Distinct concepts; three sizes of one design count once">Concepts</th><th className="px-3 py-3 text-right">Spend</th><th className="px-3 py-3">{dimension === 'awareness' ? 'Share of tagged spend' : 'Share of spend'}</th><th className="px-3 py-3 text-right">Leads</th><th className="px-3 py-3 text-right">CPL</th><th className="px-3 py-3 text-right" title="leads × this niche's revenue per lead − spend. Not tracked revenue.">Est. profit (benchmark)</th><th className="px-3 py-3 text-right" title="Est. profit divided by spend">Profit per $1</th></tr></thead>
          <tbody className="divide-y divide-gray-100">
            {data.rows.map(row => <tr key={row.value} className={row.enough_data ? '' : 'bg-gray-50 text-gray-500'}>
              <td className="px-3 py-3 font-semibold text-gray-900">{row.value}{!row.enough_data && <span className="ml-2 rounded-full border border-gray-200 bg-white px-2 py-0.5 text-[10px] font-medium text-gray-500">under the {data.min_leads}-lead floor ({row.leads} leads)</span>}{data.concentration?.value === row.value && <span className="ml-2 rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-800">{percent(row.share)} of spend</span>}</td>
              <td className="px-3 py-3 text-right tabular-nums">{row.concepts}</td>
              <td className="px-3 py-3 text-right tabular-nums">{money(row.spend)}</td>
              <td className="px-3 py-3"><span className="mr-2 inline-block h-2 w-24 overflow-hidden rounded bg-gray-100 align-middle"><span className="block h-full bg-indigo-600" style={{ width: percent(row.share) }} /></span>{percent(row.share)}</td>
              <td className="px-3 py-3 text-right font-semibold tabular-nums">{row.leads}</td>
              <td className="px-3 py-3 text-right tabular-nums">{preciseMoney(row.cpl)}</td>
              <td className={`px-3 py-3 text-right font-semibold tabular-nums ${row.est_profit == null || !row.enough_data ? 'text-gray-400' : row.est_profit >= 0 ? 'text-emerald-700' : 'text-red-600'}`}>{row.enough_data ? money(row.est_profit) : '—'}{row.enough_data && row.est_partial && <div className="text-[11px] font-medium text-amber-700">partial estimate{row.unestimated_spend > 0 ? `: excludes ${money(row.unestimated_spend)} with no revenue-per-lead` : ''}</div>}</td>
              <td className={`px-3 py-3 text-right tabular-nums ${row.enough_data ? 'text-gray-700' : 'text-gray-400'}`}>{row.enough_data ? perDollar(row.profit_per_dollar) : '—'}</td>
            </tr>)}
            {data.unknown.creatives > 0 && <tr className="bg-gray-50 text-gray-500"><td className="px-3 py-3">{copy.unknown}</td><td className="px-3 py-3 text-right tabular-nums">—</td><td className="px-3 py-3 text-right tabular-nums">{money(data.unknown.spend)}</td><td className="px-3 py-3" colSpan="5">{data.unknown.creatives} creative{data.unknown.creatives === 1 ? '' : 's'} {dimension === 'awareness' ? 'on untagged concepts' : 'with no image/video tag or file type'} · {data.unknown.leads} leads · not counted in any {dimension === 'awareness' ? 'level' : 'format'}{data.unknown.names?.length ? <div className="mt-1 break-words text-[11px] text-gray-500">e.g. {data.unknown.names.join(', ')}</div> : null}</td></tr>}
          </tbody>
        </table>}
    </div>
    {dimension === 'awareness' && data?.untagged_concepts?.length > 0 && <div className="rounded-xl border border-gray-200 bg-white p-3 shadow-sm">
      <div className="text-sm font-semibold text-gray-900">Tag these concepts <span className="font-normal text-gray-500">({data.untagged_concepts.length} of {data.untagged_concept_count} untagged, biggest spend first)</span></div>
      <ul className="mt-2 divide-y divide-gray-100">{data.untagged_concepts.map(item => <li key={item.key} className="flex flex-wrap items-center gap-3 py-2 text-xs">
        <span className="min-w-40 flex-1 break-words font-semibold text-gray-900">{item.concept}</span>
        <span className="tabular-nums text-gray-500">{money(item.spend)} · {item.leads} leads</span>
        <AwarenessSelect label={`Awareness level for ${item.concept}`} value={null} disabled={saving === item.concept} onChange={level => level && tag(item.concept, level)} />
      </li>)}</ul>
    </div>}
    <p className="text-[11px] text-gray-500">Est. profit = leads × the niche’s revenue per lead − spend. It is a benchmark, not tracked revenue. The Creative view shows RedTrack revenue.</p>
  </div>;
}
