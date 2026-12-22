import { describe, expect, it } from 'vitest';
import { LATEST_RELEASE_ID, RELEASE_NOTES, hintForPath, notesToShow } from './releaseNotes';

describe('release notes', () => {
    it('ids are unique and the latest is the max', () => {
        const ids = RELEASE_NOTES.map(note => note.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(LATEST_RELEASE_ID).toBe(Math.max(...ids));
    });
    it('shows nothing when the user has seen the latest', () => {
        expect(notesToShow(LATEST_RELEASE_ID)).toEqual([]);
    });
    it('shows only notes newer than what was seen', () => {
        expect(notesToShow(LATEST_RELEASE_ID - 1).map(n => n.id)).toEqual([LATEST_RELEASE_ID]);
    });
    it('first visit shows only the last two weeks', () => {
        const ids = notesToShow(null, new Date('2026-11-20T12:00:00Z')).map(n => n.id);
        expect(ids).toEqual(RELEASE_NOTES.filter(n => n.date >= '2026-11-06').map(n => n.id));
    });
});

describe('page hints', () => {
    const local = iso => new Date(`${iso}T15:00:00`);
    it('every note with a hint names a page', () => {
        RELEASE_NOTES.filter(n => n.hint).forEach(n => expect(n.path).toMatch(/^\//));
    });
    it('shows the newest hint for the page inside the window', () => {
        expect(hintForPath('/auto-pause-rules', [], local('2026-12-02'))?.id).toBe(18);
        expect(hintForPath('/campaign-performance', [], local('2026-12-10'))?.id).toBe(14);
    });
    it('respects dismissals, the 21-day window and other pages', () => {
        expect(hintForPath('/auto-pause-rules', [18], local('2026-12-02'))).toBeNull();
        // 19 (same page, newer) takes precedence once it's out; dismiss it to see 18's own 21-day expiry.
        expect(hintForPath('/auto-pause-rules', [], local('2026-12-23'))?.id).toBe(19);
        expect(hintForPath('/auto-pause-rules', [19], local('2026-12-23'))?.id).toBe(18);
        expect(hintForPath('/auto-pause-rules', [19], local('2026-12-24'))).toBeNull();
        expect(hintForPath('/auto-pause-rules', [], local('2026-12-01'))).toBeNull();
        expect(hintForPath('/pnl', [], local('2026-12-02'))).toBeNull();
    });
});
