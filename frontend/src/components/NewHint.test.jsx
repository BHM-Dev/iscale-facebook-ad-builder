import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NewHint from './NewHint';
import WhatsNew from '../pages/WhatsNew';
import WhatsNewModal from './WhatsNewModal';
import { RELEASE_NOTES } from '../lib/releaseNotes';

// The shared setup mocks localStorage as no-ops; these tests need values to persist.
let store = {};
beforeEach(() => {
    store = {};
    localStorage.getItem.mockImplementation(key => (key in store ? store[key] : null));
    localStorage.setItem.mockImplementation((key, value) => { store[key] = String(value); });
});

describe('NewHint', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-12-02T15:00:00'));
    });
    afterEach(() => vi.useRealTimers());

    it('shows once on its page and stays dismissed', () => {
        const { unmount } = render(<MemoryRouter><NewHint pathname="/auto-pause-rules" /></MemoryRouter>);
        expect(screen.getByText(/Rules can run on a schedule/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
        expect(screen.queryByText(/Rules can run on a schedule/)).toBeNull();
        unmount();
        render(<MemoryRouter><NewHint pathname="/auto-pause-rules" /></MemoryRouter>);
        expect(screen.queryByText(/Rules can run on a schedule/)).toBeNull();
    });

    it('renders nothing on a page with no recent hint', () => {
        const { container } = render(<MemoryRouter><NewHint pathname="/pnl" /></MemoryRouter>);
        expect(container).toBeEmptyDOMElement();
    });

    it('survives an unreadable dismissed list', () => {
        store.whatsNewDismissedHints = '{not json';
        render(<MemoryRouter><NewHint pathname="/auto-pause-rules" /></MemoryRouter>);
        expect(screen.getByText(/Rules can run on a schedule/)).toBeInTheDocument();
    });
});

describe("What's new page and popup", () => {
    it('lists every note with a link to its page', () => {
        render(<MemoryRouter><WhatsNew /></MemoryRouter>);
        expect(screen.getAllByRole('listitem')).toHaveLength(RELEASE_NOTES.length);
        expect(screen.getAllByRole('link', { name: 'Open Auto-Pause Rules' })[0]).toHaveAttribute('href', '/auto-pause-rules');
    });

    it('popup shows at most 3 notes and links to the rest', () => {
        store.whatsNewSeen_u1 = '7';
        render(<MemoryRouter><WhatsNewModal user={{ id: 'u1' }} /></MemoryRouter>);
        expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(3);
        const more = screen.getByRole('link', { name: `${RELEASE_NOTES.filter(n => n.id > 7).length - 3} more on What's new` });
        fireEvent.click(more);
        expect(store.whatsNewSeen_u1).toBe(String(Math.max(...RELEASE_NOTES.map(n => n.id))));
    });
});
