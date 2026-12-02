import React from 'react';
import { Link } from 'react-router-dom';
import { RELEASE_NOTES } from '../lib/releaseNotes';

const PAGE_NAMES = {
    '/campaign-performance': 'Campaign Performance',
    '/facebook-campaigns': 'Launch Ads',
    '/auto-pause-rules': 'Auto-Pause Rules',
    '/ad-remix': 'Build New Ad',
    '/research': 'Research',
    '/pnl': 'Profit/Loss',
};

const formatDate = iso =>
    new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

// Every release note, newest first. Pull, not push: people open it when they want to catch up.
export default function WhatsNew() {
    return (
        <div className="mx-auto max-w-3xl">
            <h1 className="text-2xl font-bold text-gray-900">What's new</h1>
            <p className="mt-1 text-sm text-gray-600">Changes to the Ad Builder, newest first.</p>
            <ul className="mt-6 divide-y divide-gray-200 rounded-lg border border-gray-200 bg-white">
                {RELEASE_NOTES.map(note => (
                    <li key={note.id} className="flex gap-4 px-4 py-3.5">
                        <div className="w-14 flex-shrink-0 pt-0.5 text-xs text-gray-500">{formatDate(note.date)}</div>
                        <div className="min-w-0 flex-1">
                            <h2 className="text-sm font-semibold text-gray-900">{note.title}</h2>
                            <p className="mt-0.5 text-sm leading-5 text-gray-700">{note.body}</p>
                            {note.path && PAGE_NAMES[note.path] && (
                                <Link to={note.path} className="mt-1 inline-block text-xs text-blue-700 hover:underline">
                                    Open {PAGE_NAMES[note.path]}
                                </Link>
                            )}
                        </div>
                    </li>
                ))}
            </ul>
        </div>
    );
}
