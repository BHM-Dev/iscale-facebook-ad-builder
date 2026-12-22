import { describe, expect, it } from 'vitest';
import { launchOutcomeRows } from './launchOutcomeRows';

const ads = [1, 2, 3, 4, 5].map(n => ({ id: `a${n}`, name: `Ad ${n}` }));

describe('launchOutcomeRows', () => {
    it('returns null with no outcome', () => {
        expect(launchOutcomeRows(null, ads)).toBeNull();
    });

    it('names an ad created on Meta whose record failed to save, with its Meta ad id', () => {
        const r = launchOutcomeRows({
            total: 5, createdAdIds: ['a1'], createdButUnmirroredAdIds: ['a2'], unmirroredMetaAdIds: { a2: '120200000000002' },
            attemptedAdIds: ['a1', 'a2'], stoppedAtIndex: 1,
            failedRows: [{ id: 'a2', name: 'Ad 2', error: 'Meta ad 120200000000002 was created, but its local record failed to save' }],
        }, ads);
        expect(r.created).toEqual([{ id: 'a1', name: 'Ad 1' }]);
        expect(r.unsaved).toEqual([{ id: 'a2', name: 'Ad 2', adsetId: null, metaAdId: '120200000000002' }]);
        expect(r.failed).toEqual([]);                 // not double-listed as "not created"
        expect(r.notAttempted).toBe(3);
        expect(r.unlisted).toBe(0);
    });

    it('lists failed ads by name with the reason, once each', () => {
        const r = launchOutcomeRows({
            total: 3, createdAdIds: ['a1'], attemptedAdIds: ['a1', 'a2', 'a3'],
            failedRows: [{ id: 'a2', name: 'Ad 2', error: 'Invalid image' }, { id: 'a2', name: 'Ad 2', error: 'Invalid image' }, { id: 'a3', error: '' }],
        }, ads);
        expect(r.failed).toEqual([{ id: 'a2', name: 'Ad 2', error: 'Invalid image' }, { id: 'a3', name: 'Ad 3', error: '' }]);
        expect(r.notAttempted).toBe(0);
        expect(r.unlisted).toBe(0);
    });

    it('keeps uncertain ads separate and falls back to the id when the name is gone', () => {
        const r = launchOutcomeRows({ total: 2, uncertainAdIds: ['zz'], attemptedAdIds: ['zz'], stoppedAtIndex: 0 }, ads);
        expect(r.unknown).toEqual([{ id: 'zz', name: 'zz', adsetId: null }]);
        expect(r.notAttempted).toBe(1);
    });

    it('older outcomes without the Meta id map still name the unsaved ad', () => {
        const r = launchOutcomeRows({ total: 1, createdButUnmirroredAdIds: ['a1'], attemptedAdIds: ['a1'] }, ads);
        expect(r.unsaved).toEqual([{ id: 'a1', name: 'Ad 1', adsetId: null, metaAdId: null }]);
    });

    it('uses the ad set each ad was actually sent to', () => {
        const r = launchOutcomeRows({
            total: 2, createdButUnmirroredAdIds: ['a1'], uncertainAdIds: ['a2'], attemptedAdIds: ['a1', 'a2'],
            adsetIdByAdId: { a1: '120211111', a2: '120222222' },          // Feed and Stories & Reels sets
        }, ads);
        expect(r.unsaved[0].adsetId).toBe('120211111');
        expect(r.unknown[0].adsetId).toBe('120222222');
    });
});
