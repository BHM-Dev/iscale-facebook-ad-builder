import React from 'react';
import { AWARENESS_OPTIONS } from '../lib/awarenessApi';

export default function AwarenessSelect({ value, onChange, disabled, label = 'Awareness level' }) {
  return <select
    aria-label={label}
    value={value || ''}
    disabled={disabled}
    onChange={event => onChange(event.target.value || null)}
    className={`rounded-md border px-1.5 py-1 text-[11px] font-medium ${value ? 'border-indigo-200 bg-indigo-50 text-indigo-800' : 'border-dashed border-gray-300 bg-white text-gray-500'}`}
  >
    <option value="">Untagged</option>
    {AWARENESS_OPTIONS.map(([optionValue, optionLabel, hint]) => <option key={optionValue} value={optionValue} title={hint}>{optionLabel}</option>)}
  </select>;
}
