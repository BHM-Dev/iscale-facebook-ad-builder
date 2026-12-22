// Rows for the launcher's partial-failure summary (2026-12-22). Every ad in the batch lands in exactly one
// bucket, so nothing that reached Meta goes unnamed. Order: what exists on Meta first, then what didn't.
//   created     - created on Meta and saved here
//   unsaved     - created on Meta, but the record here failed to save (has the Meta ad id when known)
//   unknown     - Meta may have created part of it
//   failed      - not created, with Meta's reason
//   notAttempted / unlisted - counts only
// outcome.adsetIdByAdId: the Meta ad set each ad was actually sent to, recorded at launch time (not recomputed
// from the form, which can name the wrong set for Stories or per-media batches).
export function launchOutcomeRows(outcome, ads = []) {
    if (!outcome) return null;
    const adsetIds = outcome.adsetIdByAdId || {};
    const nameOf = id => ads.find(ad => ad.id === id)?.name || id;
    const created = (outcome.createdAdIds || []).map(id => ({ id, name: nameOf(id) }));
    const unsavedMeta = outcome.unmirroredMetaAdIds || {};
    const createdSet = new Set(outcome.createdAdIds || []);
    const unsaved = (outcome.createdButUnmirroredAdIds || [])
        .filter(id => !createdSet.has(id))
        .map(id => ({ id, name: nameOf(id), adsetId: adsetIds[id] || null, metaAdId: unsavedMeta[id] || null }));
    const unsavedSet = new Set(unsaved.map(r => r.id));
    const unknown = (outcome.uncertainAdIds || [])
        .filter(id => !createdSet.has(id) && !unsavedSet.has(id))
        .map(id => ({ id, name: nameOf(id), adsetId: adsetIds[id] || null }));
    const touched = new Set([...createdSet, ...unsavedSet, ...unknown.map(r => r.id)]);
    const failed = (outcome.failedRows || [])
        .filter((row, i, all) => !touched.has(row.id) && all.findIndex(r => r.id === row.id) === i)
        .map(row => ({ id: row.id, name: row.name || nameOf(row.id), error: row.error || '' }));
    const total = outcome.total ?? ads.length;
    const notAttempted = Math.max(0, total - (outcome.attemptedAdIds?.length ?? total));
    const unlisted = Math.max(0, total - touched.size - failed.length - notAttempted);
    return { created, unsaved, unknown, failed, notAttempted, unlisted, total };
}
