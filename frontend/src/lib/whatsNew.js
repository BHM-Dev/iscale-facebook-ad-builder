import { safeLocalStorageGet, safeLocalStorageSet } from './safeLocalStorage';

// Which page hints this browser has dismissed. Per browser only; an unreadable value means none dismissed.
const HINTS_KEY = 'whatsNewDismissedHints';

export function getDismissedHints() {
    try {
        const ids = JSON.parse(safeLocalStorageGet(HINTS_KEY) || '[]');
        return Array.isArray(ids) ? ids : [];
    } catch {
        return [];
    }
}

export function dismissHint(id) {
    const ids = new Set(getDismissedHints());
    ids.add(id);
    safeLocalStorageSet(HINTS_KEY, JSON.stringify([...ids]));
}
