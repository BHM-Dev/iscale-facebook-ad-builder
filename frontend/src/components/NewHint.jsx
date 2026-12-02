import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';
import { hintForPath } from '../lib/releaseNotes';
import { dismissHint, getDismissedHints } from '../lib/whatsNew';

// One-time note at the top of a page about a recent change to it (release notes with `hint: true`).
// Layout keys this by pathname, so it re-reads on every page change.
export default function NewHint({ pathname }) {
    const [hint, setHint] = useState(() => hintForPath(pathname, getDismissedHints()));
    if (!hint) return null;

    const close = () => { dismissHint(hint.id); setHint(null); };

    return (
        <div role="status" className="mb-4 flex items-start gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm">
            <span className="mt-0.5 rounded bg-blue-600 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-white">New</span>
            <div className="min-w-0 flex-1 text-gray-700">
                <span className="font-medium text-gray-900">{hint.title}.</span> {hint.body}{' '}
                <Link to="/whats-new" onClick={close} className="whitespace-nowrap text-blue-700 hover:underline">All changes</Link>
            </div>
            <button type="button" onClick={close} aria-label="Dismiss" className="rounded p-0.5 text-gray-500 hover:bg-blue-100 hover:text-gray-800">
                <X size={16} />
            </button>
        </div>
    );
}
