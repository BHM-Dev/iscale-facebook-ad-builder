import { describe, expect, it } from 'vitest';
import { buildReconciliationStorageKey, releaseReconciliationRecord } from './reconciliationScope';

function memoryStorage(initial = {}) {
    const data = { ...initial };
    return {
        data,
        getItem: key => (key in data ? data[key] : null),
        setItem: (key, value) => { data[key] = String(value); },
        removeItem: key => { delete data[key]; },
    };
}

const accountKey = 'bulk-creation-reconciliation-active:act_1';

describe('releaseReconciliationRecord', () => {
    it('removes only the named batch and keeps the others locked', () => {
        const storage = memoryStorage({
            [accountKey]: JSON.stringify([{ blocked: true, scope: 'a' }, { blocked: true, scope: 'b' }, { blocked: true, scope: 'c' }]),
            [buildReconciliationStorageKey('creation', 'act_1', 'b')]: '{"blocked":true,"scope":"b"}',
            [buildReconciliationStorageKey('creation', 'act_1', 'a')]: '{"blocked":true,"scope":"a"}',
        });
        const left = releaseReconciliationRecord(storage, { kind: 'creation', accountId: 'act_1', accountKey, scope: 'b' });
        expect(left).toBe(2);
        expect(JSON.parse(storage.data[accountKey]).map(r => r.scope)).toEqual(['a', 'c']);
        expect(storage.data[buildReconciliationStorageKey('creation', 'act_1', 'b')]).toBeUndefined();
        expect(storage.data[buildReconciliationStorageKey('creation', 'act_1', 'a')]).toBeDefined();
    });

    it('clears the account key when the last batch is released', () => {
        const storage = memoryStorage({ [accountKey]: JSON.stringify([{ blocked: true, scope: 'a' }]) });
        expect(releaseReconciliationRecord(storage, { kind: 'creation', accountId: 'act_1', accountKey, scope: 'a' })).toBe(0);
        expect(storage.data[accountKey]).toBeUndefined();
    });

    it('handles the legacy single-object account record', () => {
        const storage = memoryStorage({ [accountKey]: JSON.stringify({ blocked: true, scope: 'a' }) });
        expect(releaseReconciliationRecord(storage, { kind: 'creation', accountId: 'act_1', accountKey, scope: 'z' })).toBe(1);
        expect(JSON.parse(storage.data[accountKey])).toEqual([{ blocked: true, scope: 'a' }]);
    });
});
