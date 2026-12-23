import { useToast } from '../context/ToastContext';
import { useAuth } from '../context/AuthContext';
import React, { useEffect, useState } from 'react';
import { isMetaObjectGone, isHardBlockError, deliveryState, formatCheckedAge, scheduledStartDate, formatScheduledStart } from '../lib/liveStatus';
import { Check, ChevronLeft, ChevronRight, Loader, Film, Image, X, Pencil } from 'lucide-react';
import { useCampaign } from '../context/CampaignContext';
import { createCompleteAd, createFacebookCampaign, createFacebookAdSet, getAdsetStatus, getCampaignStatus, getRateLimitUsage } from '../lib/facebookApi';
import {
    BULK_LAUNCH_BATCH_COOLDOWN_MS,
    BULK_LAUNCH_BATCH_SIZE,
    INTER_REQUEST_DELAY_MS,
    USAGE_WARN_THRESHOLD,
    delay,
    isRateLimitError,
    peakUsagePercent,
    rateLimitStopMessage,
} from '../lib/metaRateLimit';
import { safeLocalStorageGet, safeLocalStorageSet } from '../lib/safeLocalStorage';
import { conceptFromFilename, conventionNameFromFilename, mediaToken, ratioToken, resolveNamingTemplate, seqFromFilename } from '../lib/namingTemplates';
import {
    buildReconciliationRecord,
    buildReconciliationScope,
    buildReconciliationStorageKey,
    getOrCreateReconciliationLaunchId,
    fingerprintReconciliationPackage,
    releaseReconciliationRecord,
} from '../lib/reconciliationScope';
import NamingTemplateField from './NamingTemplateField';
import NamingSettingsDrawer from './NamingSettingsDrawer';
import useNamingPreset from '../lib/useNamingPreset';
import { assessLaunchBudget, BUDGET_BASELINE_UNKNOWN, commercialPageWarning, useBudgetBaseline } from '../lib/budgetGuard';
import MetaFeedMock from './MetaFeedMock';
import { isValidDestinationUrl, normalizeDestinationUrl } from '../lib/destinationUrl';
import { launchOutcomeRows } from '../lib/launchOutcomeRows';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:8000/api/v1';
const ACTIVE_LAUNCH_STORAGE_KEY = 'adbuilder_active_launches_v1';

const readActiveLaunches = () => {
    try {
        const value = JSON.parse(safeLocalStorageGet(ACTIVE_LAUNCH_STORAGE_KEY) || '[]');
        return Array.isArray(value) ? value : [];
    } catch {
        return [];
    }
};

const writeActiveLaunches = (launches) => {
    try {
        safeLocalStorageSet(ACTIVE_LAUNCH_STORAGE_KEY, JSON.stringify(launches));
    } catch {
        // Cross-tab presence is helpful UX, but must never affect a Meta launch.
    }
};

const updateActiveLaunch = (launchId, patch) => {
    const current = readActiveLaunches();
    const next = current.some(item => item.id === launchId)
        ? current.map(item => item.id === launchId ? { ...item, ...patch, updatedAt: new Date().toISOString() } : item)
        : [...current, { id: launchId, startedAt: new Date().toISOString(), ...patch, updatedAt: new Date().toISOString() }];
    writeActiveLaunches(next);
};

const removeActiveLaunch = (launchId) => {
    writeActiveLaunches(readActiveLaunches().filter(item => item.id !== launchId));
};

// A review row is only meaningful if it can produce a Meta creative. A stale
// CampaignContext can retain a permutation after its selected Drive/library
// asset was removed while its copy still looks valid. A local File counts even
// before the browser has generated a preview URL because it is uploadable.
const hasUsableCreativeAsset = (creative) => {
    if (!creative) return false;
    const isVideo = creative.mediaType === 'video';
    const primaryAsset = isVideo
        ? (creative.file || creative.videoUrl || creative.previewUrl)
        : (creative.file || creative.imageUrl || creative.previewUrl);
    if (!primaryAsset) return false;
    // A paired Drive creative promises Meta a distinct Stories/Reels asset
    // through asset-feed-spec. A half-pair is not a usable launch asset.
    return !creative.dualPlacement || Boolean(
        creative.mediaType === 'video' ? creative.secondaryVideoUrl : creative.secondaryImageUrl
    );
};

// Best-effort domain for the preview card's link strip — falls back to the raw
// string rather than hiding the field entirely if the URL doesn't parse (e.g.
// still mid-edit in a prior step).
const displayDomain = (url) => {
    if (!url) return '';
    try {
        return new URL(url).hostname.replace(/^www\./, '');
    } catch {
        return url;
    }
};

// 'LEARN_MORE' -> 'Learn More' — same values BulkAdCreation already sends to Meta
// (AdCreativeStep.jsx's CTA_OPTIONS), just title-cased for a native-looking button.
const formatCtaLabel = (cta) => (cta || 'GET_QUOTE')
    .split('_')
    .map(word => word.charAt(0) + word.slice(1).toLowerCase())
    .join(' ');

// Keep the final review gate aligned with the Creative step. Drive metadata is
// external input, so a row cannot be "Ready" just because its body/headline/
// URL are present while its CTA would be rejected (or silently defaulted) by
// Meta at creation time.
const META_CTA_OPTIONS = new Set([
    'LEARN_MORE',
    'SHOP_NOW',
    'SIGN_UP',
    'CONTACT_US',
    'DOWNLOAD',
    'BOOK_NOW',
    'BUY_TICKETS',
    'GET_QUOTE',
    'GET_STARTED',
    'APPLY_NOW',
    'DONATE_NOW',
]);

const isValidMetaCta = (value) => META_CTA_OPTIONS.has(String(value || '').trim());

// A dual-placement creative has only two supplied image variants. When it is
// added to an existing ad set, Meta will retain that ad set's targeting; we
// cannot safely assume Stories/Reels are enabled or that unsupported placements
// are excluded. New ad sets are placement-locked at creation time below, while
// existing ad sets must prove the same contract before this launch proceeds.
const existingDualPlacementStatus = (targeting = {}, instagramUserId = null) => {
    const platforms = Array.isArray(targeting.publisher_platforms) ? targeting.publisher_platforms : [];
    const facebookPositions = Array.isArray(targeting.facebook_positions) ? targeting.facebook_positions : [];
    const instagramPositions = Array.isArray(targeting.instagram_positions) ? targeting.instagram_positions : [];
    const hasFacebook = platforms.includes('facebook');
    const hasInstagram = platforms.includes('instagram');
    const facebookOnly = hasFacebook && !hasInstagram && platforms.length === 1;
    const exactFacebook = facebookPositions.length === 2
        && facebookPositions.includes('feed')
        && facebookPositions.includes('story');
    const exactInstagram = instagramPositions.length === 3
        && instagramPositions.includes('stream')
        && instagramPositions.includes('story')
        && instagramPositions.includes('reels');
    if (facebookOnly && exactFacebook && instagramPositions.length === 0) return 'verified-facebook-only';
    if (hasFacebook && hasInstagram && platforms.length === 2 && exactFacebook && exactInstagram && instagramUserId) return 'verified';
    return 'unverified';
};

const existingStoriesPlacementStatus = (targeting = {}, instagramUserId = null) => {
    const platforms = Array.isArray(targeting.publisher_platforms) ? targeting.publisher_platforms : [];
    const facebookPositions = Array.isArray(targeting.facebook_positions) ? targeting.facebook_positions : [];
    const instagramPositions = Array.isArray(targeting.instagram_positions) ? targeting.instagram_positions : [];
    const exactFacebook = facebookPositions.length === 1 && facebookPositions[0] === 'story';
    const exactInstagram = instagramPositions.length === 2
        && instagramPositions.includes('story')
        && instagramPositions.includes('reels');
    if (platforms.length === 1 && platforms.includes('facebook') && exactFacebook && instagramPositions.length === 0) return 'verified-facebook-only';
    if (platforms.length === 2 && platforms.includes('facebook') && platforms.includes('instagram') && exactFacebook && exactInstagram && instagramUserId) return 'verified';
    return 'unverified';
};

// Matches the live commercial convention already in Ads Manager:
// `RHO v2 - BARBER SHOPS | FRESH CREATIVE - CAPI`. Keep an existing `- CAPI`
// trailer at the end, and insert the Drive category before the creative label
// so a 100-ad-set batch stays legible in Meta instead of becoming a filename
// dump with no business grouping.
const buildPerMediaAdsetName = (baseName, creative, index, naming = null) => {
    if (naming?.preset?.templates?.adset) {
        return resolveNamingTemplate(naming.preset.templates.adset, {
            ...naming.tokens,
            angle: [naming.tokens?.angle, conceptFromFilename(creative?.name) || `Creative ${index + 1}`].filter(Boolean).join(' '),
            seq: index + 1,
        }, { uppercase: naming.preset.uppercase, keepMissing: true });
    }
    const base = (baseName || 'Ad Set').trim();
    const capiMatch = base.match(/\s*-\s*CAPI\s*$/i);
    const stem = capiMatch ? base.slice(0, capiMatch.index).trim() : base;
    const suffix = capiMatch ? ' - CAPI' : '';
    const category = creative?.category?.trim();
    const mediaLabel = creative?.name ? `${creative.name} (${index + 1})` : `Creative ${index + 1}`;
    const categoryAlreadyNamed = category && stem.trim().toLowerCase().endsWith(category.toLowerCase());
    const namedStem = category && !categoryAlreadyNamed ? `${stem} - ${category}` : stem;
    return category ? `${namedStem} | ${mediaLabel}${suffix}` : `${namedStem} - ${mediaLabel}${suffix}`;
};

// Lock times show the viewer's timezone so they can be matched against Ads Manager.
const formatLockTime = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZoneName: 'short' }) : 'time unknown');

const BulkAdCreation = ({ onNext, onBack }) => {
    const { showWarning, showError, showSuccess } = useToast();
    const { authFetch } = useAuth();
    const { campaignData, setCampaignData, adsetData, setAdsetData, creativeData, setCreativeData, adsData, setAdsData, selectedAdAccount, setLaunchSummary, setLaunchReceipt } = useCampaign();
    const naming = useNamingPreset(selectedAdAccount);
    const budgetBaseline = useBudgetBaseline(selectedAdAccount);
    const [namingOpen, setNamingOpen] = useState(false);
    const [loading, setLoading] = useState(false);
    const launchInFlightRef = React.useRef(false);
    const [progress, setProgressState] = useState({ current: 0, total: 0, status: '' });
    const [errors, setErrors] = useState([]);
    // Gates the actual launch behind one extra confirm step when per-media mode
    // + ABO means N distinct budgets stack — the Review screen already shows this
    // math in a warning banner, but that's informational only. Flagged in
    // pre-push follow-up: no confirm gate existed before an ABO per-media launch
    // actually created N ad sets, each carrying the full configured budget.
    const [showLaunchConfirm, setShowLaunchConfirm] = useState(false);
    // Last Meta rate-limit reading, shown in the launch panel. null until
    // a launch is attempted; `available: false` means Meta told us nothing.
    const [rateLimitUsage, setRateLimitUsage] = useState(null);
    // Per-row outcome of the last launch: which indexes were created and where a
    // throttle stopped the batch. Without this the review list shows all N ads
    // with no indication of which ones actually made it, leaving the user to
    // reconcile against Ads Manager by hand.
    const [launchOutcome, setLaunchOutcome] = useState(null);
    const reconciliationDraftFingerprint = fingerprintReconciliationPackage({
        campaign: campaignData,
        adset: adsetData,
        package: (adsData || []).map(ad => ad.id).sort(),
    });
    const reconciliationLaunchId = React.useMemo(() => getOrCreateReconciliationLaunchId(
        selectedAdAccount?.accountId || selectedAdAccount?.id,
        reconciliationDraftFingerprint,
    ), [selectedAdAccount?.accountId, selectedAdAccount?.id, reconciliationDraftFingerprint]);
    const setProgress = React.useCallback((next) => {
        setProgressState(previous => {
            const resolved = typeof next === 'function' ? next(previous) : next;
            if (launchInFlightRef.current) {
                updateActiveLaunch(reconciliationLaunchId, {
                    accountId: selectedAdAccount?.accountId || selectedAdAccount?.id || null,
                    accountName: selectedAdAccount?.name || null,
                    campaignName: campaignData?.name || null,
                    adsetName: adsetData?.name || null,
                    current: resolved.current || 0,
                    total: resolved.total || 0,
                    status: resolved.status || 'Starting…',
                });
            }
            return resolved;
        });
    }, [adsetData?.name, campaignData?.name, reconciliationLaunchId, selectedAdAccount?.accountId, selectedAdAccount?.id, selectedAdAccount?.name]);
    useEffect(() => {
        if (!loading) return undefined;
        const heartbeat = () => updateActiveLaunch(reconciliationLaunchId, { lastHeartbeatAt: new Date().toISOString() });
        heartbeat();
        const timer = window.setInterval(heartbeat, 5000);
        return () => window.clearInterval(timer);
    }, [loading, reconciliationLaunchId]);
    const reconciliationPackageFingerprint = fingerprintReconciliationPackage({
        ads: (adsData || []).map(ad => ({
            id: ad.id,
            name: ad.name,
            adNumber: ad.adNumber,
            format: ad.format,
            dualPlacement: ad.dualPlacement,
            headline: ad.headline,
            body: ad.body,
            imageUrl: ad.imageUrl,
            secondaryImageUrl: ad.secondaryImageUrl,
        })),
        destination: creativeData.websiteUrl,
        pageId: creativeData.pageId,
        instagramId: creativeData.instagramId,
        enhancements: creativeData.creative_enhancements,
    });
    const reconciliationScope = buildReconciliationScope({
        campaignData,
        adsetData,
        launchId: reconciliationLaunchId,
    });
    const reconciliationStorageKey = buildReconciliationStorageKey('creation', selectedAdAccount?.accountId || selectedAdAccount?.id, reconciliationScope);
    const reconciliationAccountKey = `bulk-creation-reconciliation-active:${selectedAdAccount?.accountId || selectedAdAccount?.id || 'none'}`;
    const [requiresReconciliation, setRequiresReconciliation] = useState(false);
    const [showReconciliationConfirm, setShowReconciliationConfirm] = useState(false);
    const [reconciliationStorageUnavailable, setReconciliationStorageUnavailable] = useState(false);
    const [reconciliationProtectedIds, setReconciliationProtectedIds] = useState([]);
    const [reconciliationHasUntrackedMetaMutation, setReconciliationHasUntrackedMetaMutation] = useState(false);
    const [, setReconciliationConflictScope] = useState(null);
    const [reconciliationResolvedRecord, setReconciliationResolvedRecord] = useState(null);
    const [reconciliationAmbiguousRecords, setReconciliationAmbiguousRecords] = useState([]);
    const [reconciliationProtectedAdNumbers, setReconciliationProtectedAdNumbers] = useState([]);
    const [reconciliationPendingRecords, setReconciliationPendingRecords] = useState([]);
    // Several locked batches on one account: the buyer can unlock one they reconciled in Ads Manager
    // (its own tab may be closed). The nonce re-runs the restore effect so the screen re-reads the locks.
    const [reconciliationReleaseTarget, setReconciliationReleaseTarget] = useState(null);
    const [reconciliationRestoreNonce, setReconciliationRestoreNonce] = useState(0);
    const [releaseAcknowledged, setReleaseAcknowledged] = useState(false);
    // Rows kept out when another lock was released. The restore effect rebuilds reconciliationProtectedIds
    // from storage, so these live separately (sessionStorage, per account) and stay protected: they can't be
    // ticked back in, and survive a reload of this tab.
    const keptProtectedKey = `bulk-creation-kept-protected:${selectedAdAccount?.accountId || selectedAdAccount?.id || 'none'}`;
    const [keptProtectedIds, setKeptProtectedIds] = useState([]);
    useEffect(() => {
        try {
            const raw = sessionStorage.getItem(keptProtectedKey);
            const parsed = raw ? JSON.parse(raw) : [];
            setKeptProtectedIds(Array.isArray(parsed) ? parsed : []);
        } catch {
            setKeptProtectedIds([]);
        }
    }, [keptProtectedKey]);
    // True when another tab holds the global launch lock right now (navigator.locks.query); unlock waits.
    const [releaseLaunchLive, setReleaseLaunchLive] = useState(false);
    const [liveStatusRefresh, setLiveStatusRefresh] = useState({ loading: false, error: null, completedAt: null });
    const [liveStatusRetryNonce, setLiveStatusRetryNonce] = useState(0);
    const [liveStatusAcknowledged, setLiveStatusAcknowledged] = useState(false);
    // Review S2: launching into a LIVE campaign/ad set spends immediately. The buyer ticks once to
    // confirm; reset whenever the launch target changes.
    const [liveSpendAcknowledged, setLiveSpendAcknowledged] = useState(false);
    // The live check applies whenever the campaign already exists on Meta
    // (including a new ad set under it, which is created ACTIVE). Launch is held
    // until it succeeds; after a failure Joel must explicitly acknowledge he
    // checked Ads Manager himself.
    const liveCheckCampaignId = campaignData?.fbCampaignId || campaignData?.id;
    const liveCheckAdsetId = adsetData?.fbAdsetId || adsetData?.id;
    const liveCheckAccountId = selectedAdAccount?.id || selectedAdAccount?.accountId;
    const liveCheckApplicable = Boolean(campaignData?.isExisting && liveCheckCampaignId && liveCheckAccountId);
    const liveCheckPending = liveCheckApplicable && !liveStatusRefresh.error && !liveStatusRefresh.completedAt;
    const liveCheckNeedsAck = liveCheckApplicable && Boolean(liveStatusRefresh.error) && !liveStatusRefresh.hardBlock && !liveStatusAcknowledged;
    const liveLaunchHeld = liveCheckPending || liveCheckNeedsAck || Boolean(liveStatusRefresh.hardBlock);
    // After a failed check Joel may acknowledge and launch; cached statuses must not be shown as fact.
    const liveStatusUnverified = liveCheckApplicable && Boolean(liveStatusRefresh.error);
    // Only claim LIVE/PAUSED when every status involved is a plain ACTIVE or PAUSED (and nothing is
    // effectively blocked). Anything else (WITH_ISSUES, IN_PROCESS, empty...) must say "check Ads Manager".
    // A start time in the future means nothing spends until then (Abel schedules launches for midnight PT). For a new
    // ad set it is the start time set in the ad-set step; for an existing ad set it is what Meta reports.
    // A start time that has already passed is NOT scheduled — Meta starts those immediately.
    // For an existing ad set only trust Meta's start time once the live check has completed — a value left over
    // from a previously selected ad set must never be shown as "scheduled".
    const liveCheckVerified = Boolean(liveStatusRefresh.completedAt) && !liveStatusRefresh.error;
    const configuredStart = adsetData.isExisting ? (liveCheckVerified ? adsetData.liveStartTime : null) : adsetData.startTime;
    // Re-render every 15s while a start is pending (and every 15s while a status check is shown) so a screen left open
    // past the start time flips back to LIVE instead of claiming "nothing spends" for a start that has already passed.
    const [liveClock, setLiveClock] = useState(() => Date.now());
    const scheduledStartAt = scheduledStartDate(configuredStart, liveClock);
    const startTimeAlreadyPassed = Boolean(configuredStart) && !scheduledStartAt;
    const liveDeliveryState = deliveryState({
        unverified: liveStatusUnverified,
        campaign: { status: campaignData.status, effectiveStatus: campaignData.effectiveStatus },
        adset: adsetData.isExisting ? { status: adsetData.status, effectiveStatus: adsetData.effectiveStatus } : null,
        scheduledStart: scheduledStartAt,
    });
    const liveSpendNeedsAck = liveCheckApplicable && liveDeliveryState === 'LIVE' && !liveSpendAcknowledged;
    const liveSpendAckControl = !liveLaunchHeld && liveCheckApplicable && liveDeliveryState === 'LIVE' ? (
        <label className="mb-2 flex max-w-sm items-start justify-end gap-1.5 text-right text-xs font-medium text-red-800">
            <input type="checkbox" className="mt-0.5" checked={liveSpendAcknowledged} onChange={(e) => setLiveSpendAcknowledged(e.target.checked)} />
            {adsetData.isExisting
                ? 'Yes, deliver now: this campaign and ad set are Active, so these ads go Active and start spending as soon as they are created.'
                : 'Yes, deliver now: this campaign is Active and the new ad set is created Active, so these ads start spending as soon as they are created.'}
        </label>
    ) : null;
    // Re-render every 30s so the "checked N min ago" label can't make stale data look fresh.
    // (declared above, next to the scheduled-start logic) — ticks while a status check or a pending start needs it
    useEffect(() => {
        if (!liveCheckApplicable && !scheduledStartAt) return undefined;
        const id = setInterval(() => setLiveClock(Date.now()), 15000);
        return () => clearInterval(id);
    }, [liveCheckApplicable, scheduledStartAt]);
    const liveRefreshQuietRef = React.useRef(false);
    const liveLastCheckRef = React.useRef(0);
    const reconciliationProtectedIdsRef = React.useRef([]);

    // Campaign and ad-set selections are intentionally cached while Joel moves
    // through the wizard, but Meta status can change in another tab during that
    // time. Refresh the selected objects when Review opens so the launch summary
    // and button describe the state Meta will actually use.
    useEffect(() => {
        if (!liveCheckApplicable) return undefined;
        const campaignId = liveCheckCampaignId;
        const adsetId = liveCheckAdsetId;
        const checkAdset = Boolean(adsetData?.isExisting && adsetId);
        let cancelled = false;
        const controller = new AbortController();
        let timeoutId;
        // Focus-triggered refreshes are quiet: keep the last good status visible and keep any
        // acknowledgement. Only a real target change or a manual Retry resets them.
        const quiet = liveRefreshQuietRef.current;
        liveRefreshQuietRef.current = false;
        if (!quiet) {
            setLiveStatusAcknowledged(false);
            setLiveSpendAcknowledged(false);
            setLiveStatusRefresh({ loading: true, error: null, completedAt: null });
        }
        // authFetch has no request timeout of its own; without this a stalled Meta call would hold
        // Launch forever with no retry control.
        Promise.race([
            Promise.all([getCampaignStatus(campaignId, { signal: controller.signal }), checkAdset ? getAdsetStatus(adsetId, { signal: controller.signal }) : Promise.resolve(null)]),
            new Promise((_, reject) => { timeoutId = setTimeout(() => { controller.abort(); reject(Object.assign(new Error('Meta did not respond within 15 seconds.'), { httpStatus: 504 })); }, 15000); }),
        ])
            .then(([liveCampaign, liveAdset]) => {
                if (cancelled) return;
                // A refresh must never rewrite launch state while a launch is running.
                if (launchInFlightRef.current) return;
                                if (isMetaObjectGone(liveCampaign) || isMetaObjectGone(liveAdset)) {
                    // Meta returns archived/deleted objects as a normal 200, not an error.
                    const which = isMetaObjectGone(liveCampaign) ? 'campaign' : 'ad set';
                    setLiveStatusRefresh({ loading: false, error: `The selected ${which} is ARCHIVED or DELETED in Meta. Go back and select an available campaign or ad set.`, hardBlock: true, completedAt: null });
                    return;
                }
                liveLastCheckRef.current = Date.now();
                const liveDaily = liveCampaign.daily_budget ? Number(liveCampaign.daily_budget) / 100 : 0;
                const liveLifetime = liveCampaign.lifetime_budget ? Number(liveCampaign.lifetime_budget) / 100 : 0;
                setCampaignData(prev => ({
                    ...prev,
                    status: liveCampaign.status || prev.status,
                    effectiveStatus: liveCampaign.effective_status || prev.effectiveStatus,
                    // Budget fields follow Meta exactly (0 when absent) so a daily→lifetime or CBO
                    // switch made in Ads Manager can't leave the old number on Review.
                    budgetType: liveDaily > 0 || liveLifetime > 0 ? 'CBO' : 'ABO',
                    budgetScheduleType: liveLifetime > 0 && liveDaily === 0 ? 'LIFETIME' : 'DAILY',
                    dailyBudget: liveDaily,
                    lifetimeBudget: liveLifetime,
                }));
                if (liveAdset) {
                    setAdsetData(prev => ({
                        ...prev,
                        status: liveAdset.status || prev.status,
                        effectiveStatus: liveAdset.effective_status || prev.effectiveStatus,
                        dailyBudget: liveAdset.daily_budget ? Number(liveAdset.daily_budget) / 100 : 0,
                        lifetimeBudget: liveAdset.lifetime_budget ? Number(liveAdset.lifetime_budget) / 100 : 0,
                        budgetScheduleType: liveAdset.lifetime_budget > 0 && !liveAdset.daily_budget ? 'LIFETIME' : 'DAILY',
                        liveStartTime: liveAdset.start_time || null,
                    }));
                }
                setLiveStatusRefresh({ loading: false, error: null, hardBlock: false, completedAt: new Date().toISOString() });
            })
            .catch(error => {
                if (cancelled) return;
                console.error('Could not refresh selected Meta status:', error);
                const hardBlock = isHardBlockError(error);
                // A transient failure on a quiet (focus) refresh must not downgrade a good, verified state.
                if (quiet && !hardBlock) {
                    setLiveStatusRefresh(prev => prev.hardBlock ? prev : (prev.completedAt ? { ...prev, loading: false } : { loading: false, error: error.message || 'Could not reach Meta.', hardBlock: false, completedAt: null }));
                    return;
                }
                const message = hardBlock
                    ? `${error.message || 'The selected Meta object is unavailable.'} Go back and select an available campaign or ad set.`
                    : error.httpStatus === 429 || error.httpStatus === 504
                        ? `${error.message || 'Meta could not be reached right now.'} You may acknowledge after checking Ads Manager.`
                        : error.message || 'Could not reach Meta. You may acknowledge after checking Ads Manager.';
                setLiveStatusRefresh({ loading: false, error: message, hardBlock, completedAt: null });
            });
        return () => { cancelled = true; clearTimeout(timeoutId); controller.abort(); };
    }, [liveCheckApplicable, liveCheckCampaignId, liveCheckAdsetId, liveCheckAccountId, adsetData?.isExisting, liveStatusRetryNonce, setCampaignData, setAdsetData]);
    useEffect(() => {
        if (!liveCheckApplicable) return undefined;
        const refreshOnFocus = () => {
            // No refresh mid-launch, or when the last good check is under 30s old (alert dialogs and
            // file pickers also fire focus, and each refresh costs Meta calls on a throttled account).
            if (launchInFlightRef.current || Date.now() - liveLastCheckRef.current < 30000) return;
            liveRefreshQuietRef.current = true;
            setLiveStatusRetryNonce(nonce => nonce + 1);
        };
        window.addEventListener('focus', refreshOnFocus);
        return () => window.removeEventListener('focus', refreshOnFocus);
    }, [liveCheckApplicable]);
    const persistReconciliationBlock = (message, additionalProtectedIds = [], untrackedMetaMutation = false, additionalMetaIds = []) => {
        setRequiresReconciliation(true);
        setReconciliationHasUntrackedMetaMutation(prev => prev || untrackedMetaMutation);
        const protectedIds = [...new Set([...reconciliationProtectedIdsRef.current, ...additionalProtectedIds].filter(Boolean))];
        reconciliationProtectedIdsRef.current = protectedIds;
        setReconciliationProtectedIds(protectedIds);
        try {
            const record = buildReconciliationRecord({
                scope: reconciliationScope,
                packageFingerprint: reconciliationPackageFingerprint,
                readyAdNumbers: (adsData || []).map(ad => ad.adNumber || ad.name),
                createdMetaIds: [...new Set(additionalMetaIds.filter(Boolean))],
                message,
                campaignId: campaignData?.fbCampaignId || campaignData?.id || null,
                adsetId: adsetData?.fbAdsetId || adsetData?.id || null,
                campaignWasExisting: Boolean(campaignData?.isExisting),
                adsetWasExisting: Boolean(adsetData?.isExisting),
                protectedIds,
                untrackedMetaMutation: untrackedMetaMutation || reconciliationHasUntrackedMetaMutation,
            });
            setReconciliationResolvedRecord(record);
            setReconciliationPendingRecords([record]);
            localStorage.setItem(reconciliationStorageKey, JSON.stringify(record));
            const existingActiveRaw = localStorage.getItem(reconciliationAccountKey);
            const existingActive = existingActiveRaw ? JSON.parse(existingActiveRaw) : [];
            const activeRecords = Array.isArray(existingActive) ? existingActive : existingActive?.scope ? [existingActive] : [];
            localStorage.setItem(reconciliationAccountKey, JSON.stringify([
                ...activeRecords.filter(item => item.scope !== reconciliationScope && item.blocked !== false),
                record,
            ]));
        } catch (storageError) {
            console.warn('Could not persist reconciliation block:', storageError);
            setReconciliationStorageUnavailable(true);
        }
    };
    const persistLaunchIntent = (launchAds) => {
        const record = buildReconciliationRecord({
            scope: reconciliationScope,
            packageFingerprint: reconciliationPackageFingerprint,
            readyAdNumbers: launchAds.map(ad => ad.adNumber || ad.name),
            message: 'Launch interrupted before completion. Reconcile this batch before retrying.',
            campaignId: campaignData?.fbCampaignId || campaignData?.id || null,
            adsetId: adsetData?.fbAdsetId || adsetData?.id || null,
            campaignWasExisting: Boolean(campaignData?.isExisting),
            adsetWasExisting: Boolean(adsetData?.isExisting),
            phase: 'in_progress',
        });
        localStorage.setItem(reconciliationStorageKey, JSON.stringify(record));
        const activeRaw = localStorage.getItem(reconciliationAccountKey);
        const active = activeRaw ? JSON.parse(activeRaw) : [];
        const activeRecords = Array.isArray(active) ? active : active?.scope ? [active] : [];
        localStorage.setItem(reconciliationAccountKey, JSON.stringify([
            ...activeRecords.filter(item => item.scope !== reconciliationScope && item.blocked !== false),
            record,
        ]));
    };
    const clearSuccessfulLaunchIntent = () => {
        localStorage.removeItem(reconciliationStorageKey);
        const activeRaw = localStorage.getItem(reconciliationAccountKey);
        const active = activeRaw ? JSON.parse(activeRaw) : [];
        const activeRecords = Array.isArray(active) ? active : active?.scope ? [active] : [];
        const remaining = activeRecords.filter(item => item.blocked !== false && item.scope !== reconciliationScope);
        if (remaining.length > 0) localStorage.setItem(reconciliationAccountKey, JSON.stringify(remaining));
        else localStorage.removeItem(reconciliationAccountKey);
    };
    const clearReconciliationBlock = () => {
        if (reconciliationAmbiguousRecords.length > 0 || !reconciliationResolvedRecord) {
            showError('Multiple unresolved batches are locked for this ad account. Resolve each batch from the tab that created it; this screen will not guess which one to clear.');
            setShowReconciliationConfirm(false);
            return;
        }
        const targetScope = reconciliationResolvedRecord.scope;
        const protectedIds = [...new Set([
            ...(launchOutcome?.createdAdIds || []),
            ...(launchOutcome?.createdButUnmirroredAdIds || []),
            ...(launchOutcome?.uncertainAdIds || []),
            ...(reconciliationResolvedRecord.protectedIds || []),
            ...reconciliationProtectedIds,
            ...keptProtectedIds,
        ])];
        const targetCampaignIsExisting = reconciliationResolvedRecord.campaignWasExisting ?? campaignData?.isExisting;
        const targetAdsetIsExisting = reconciliationResolvedRecord.adsetWasExisting ?? adsetData?.isExisting;
        if (!targetCampaignIsExisting || !targetAdsetIsExisting) {
            showError('This partial launch created a new campaign or ad set. Start a fresh batch after reconciling it in Ads Manager; this screen cannot safely retry the remaining rows without risking duplicates.');
            setShowReconciliationConfirm(false);
            return;
        }
        if (reconciliationHasUntrackedMetaMutation) {
            showError('This partial launch created an ad set without a row-level ad record. Reconcile that ad set in Ads Manager, then discard this batch and start fresh.');
            setShowReconciliationConfirm(false);
            return;
        }
        if (protectedIds.length === 0) {
            showError('No created rows are available to exclude safely. Start a fresh batch after reconciling this launch in Ads Manager.');
            setShowReconciliationConfirm(false);
            return;
        }
        let clearedRecord;
        try {
            const activeAccountRecord = localStorage.getItem(reconciliationAccountKey);
            const parsedActive = activeAccountRecord ? JSON.parse(activeAccountRecord) : [];
            const activeRecords = Array.isArray(parsedActive) ? parsedActive : parsedActive?.scope ? [parsedActive] : [];
            const cleared = { blocked: false, scope: targetScope, protectedIds, protectedAdNumbers: reconciliationResolvedRecord.readyAdNumbers || [], clearedAt: new Date().toISOString() };
            clearedRecord = cleared;
            const targetStorageKey = buildReconciliationStorageKey('creation', selectedAdAccount?.accountId || selectedAdAccount?.id, targetScope);
            localStorage.setItem(targetStorageKey, JSON.stringify(cleared));
            const remainingRecords = activeRecords.filter(item => item.blocked !== false && item.scope !== targetScope);
            if (remainingRecords.length > 0) localStorage.setItem(reconciliationAccountKey, JSON.stringify(remainingRecords));
            else localStorage.removeItem(reconciliationAccountKey);
        } catch (storageError) {
            console.warn('Could not clear reconciliation block:', storageError);
            setReconciliationStorageUnavailable(true);
            showError('The reconciliation lock could not be cleared because browser storage is unavailable.');
            setShowReconciliationConfirm(false);
            return;
        }
        setManifestExcludedAdIds(prev => new Set([...prev, ...protectedIds]));
        setAdsData(prev => prev.map(ad => protectedIds.includes(ad.id) ? { ...ad, excludedFromLaunch: true } : ad));
        setErrors([]);
        setRequiresReconciliation(false);
        setReconciliationConflictScope(null);
        setReconciliationPendingRecords([]);
        setReconciliationResolvedRecord(clearedRecord);
        setReconciliationProtectedAdNumbers(clearedRecord.protectedAdNumbers || []);
        setReconciliationHasUntrackedMetaMutation(false);
        setShowReconciliationConfirm(false);
        showSuccess(`${protectedIds.length} already-created row${protectedIds.length !== 1 ? 's were' : ' was'} excluded. You can launch the remaining ads.`);
    };
    const openReleaseConfirm = (record) => {
        setReleaseAcknowledged(false);
        setReleaseLaunchLive(false);
        setReconciliationReleaseTarget(record);
        if (typeof navigator !== 'undefined' && navigator.locks?.query) {
            navigator.locks.query()
                .then(state => setReleaseLaunchLive((state?.held || []).some(lock => lock.name === 'adbuilder-meta-launch-global')))
                .catch(() => {});
        }
    };
    const releaseOtherLockedBatch = () => {
        const target = reconciliationReleaseTarget;
        if (!releaseAcknowledged || releaseLaunchLive) return;
        setReconciliationReleaseTarget(null);
        // This tab's own batch keeps its lock: releasing it here would drop the protected-row list
        // that stops a relaunch from duplicating ads already in Meta.
        if (!target || target.scope === reconciliationScope) return;
        // The scope can drift in this tab (live status refresh rewrites campaign/ad set data), so this tab's
        // own created rows may sit in the record being released. Keep every known created/uncertain row
        // excluded before the lock goes, whatever its scope.
        const keepExcluded = [...new Set([
            ...(target.protectedIds || []),
            ...reconciliationProtectedIdsRef.current,
            ...(launchOutcome?.createdAdIds || []),
            ...(launchOutcome?.createdButUnmirroredAdIds || []),
            ...(launchOutcome?.uncertainAdIds || []),
        ].filter(Boolean))];
        if (keepExcluded.length > 0) {
            const kept = [...new Set([...keptProtectedIds, ...keepExcluded])];
            setKeptProtectedIds(kept);
            try { sessionStorage.setItem(keptProtectedKey, JSON.stringify(kept)); } catch { /* in-memory protection still holds for this tab */ }
            setManifestExcludedAdIds(prev => new Set([...prev, ...keepExcluded]));
            setAdsData(prev => prev.map(ad => keepExcluded.includes(ad.id) ? { ...ad, excludedFromLaunch: true } : ad));
        }
        try {
            const left = releaseReconciliationRecord(localStorage, {
                kind: 'creation',
                accountId: selectedAdAccount?.accountId || selectedAdAccount?.id,
                accountKey: reconciliationAccountKey,
                scope: target.scope,
            });
            setReconciliationRestoreNonce(n => n + 1);
            showSuccess(left > 0 ? `Batch unlocked. ${left} locked batch${left !== 1 ? 'es' : ''} left on this ad account.` : 'Batch unlocked. Nothing else is locked on this ad account.');
        } catch (storageError) {
            console.warn('Could not release locked batch:', storageError);
            setReconciliationStorageUnavailable(true);
            showError('The batch could not be unlocked because browser storage is unavailable.');
        }
    };
    const abandonReconciledFreshBatch = () => {
        try {
            if (reconciliationAmbiguousRecords.length > 0 || !reconciliationResolvedRecord) {
                showError('Multiple unresolved batches are locked for this ad account. Resolve each batch from the tab that created it; this screen will not guess which one to clear.');
                return;
            }
            const targetScope = reconciliationResolvedRecord.scope;
            const targetStorageKey = buildReconciliationStorageKey('creation', selectedAdAccount?.accountId || selectedAdAccount?.id, targetScope);
            localStorage.removeItem(targetStorageKey);
            const activeRaw = localStorage.getItem(reconciliationAccountKey);
            const parsedActive = activeRaw ? JSON.parse(activeRaw) : [];
            const activeRecords = Array.isArray(parsedActive) ? parsedActive : parsedActive?.scope ? [parsedActive] : [];
            const remainingRecords = activeRecords.filter(item => item.blocked !== false && item.scope !== targetScope);
            if (remainingRecords.length > 0) localStorage.setItem(reconciliationAccountKey, JSON.stringify(remainingRecords));
            else localStorage.removeItem(reconciliationAccountKey);
            setRequiresReconciliation(false);
            setReconciliationConflictScope(null);
            setReconciliationPendingRecords([]);
            setReconciliationResolvedRecord(null);
            setReconciliationHasUntrackedMetaMutation(false);
            setErrors([]);
            // Review restores adsData (and its row IDs) on remount when inputs are
            // unchanged. Reusing IDs already saved with a Meta ad makes the first
            // relaunched row 409 on /ads/save and duplicates every created ad.
            setAdsData([]);
            showSuccess('Batch reset: renames, exclusions and edits were cleared. Ads already created in Meta were NOT removed, so exclude or delete them before relaunching the same creatives.');
            onBack();
        } catch (storageError) {
            console.warn('Could not clear fresh-batch reconciliation lock:', storageError);
            showError('The reconciliation lock could not be cleared because browser storage is unavailable.');
        }
    };
    React.useEffect(() => {
        try {
            const stored = localStorage.getItem(reconciliationStorageKey);
            const activeAccountRecord = localStorage.getItem(reconciliationAccountKey);
            setReconciliationStorageUnavailable(false);
            if (!stored && !activeAccountRecord) {
                setRequiresReconciliation(false);
                setReconciliationConflictScope(null);
                setReconciliationProtectedIds([]);
                setReconciliationProtectedAdNumbers([]);
                setReconciliationResolvedRecord(null);
                setReconciliationAmbiguousRecords([]);
                setReconciliationPendingRecords([]);
                reconciliationProtectedIdsRef.current = [];
                return;
            }
            const parsedCurrent = stored ? JSON.parse(stored) : null;
            const parsedActive = activeAccountRecord ? JSON.parse(activeAccountRecord) : [];
            const activeRecords = Array.isArray(parsedActive) ? parsedActive : parsedActive?.scope ? [parsedActive] : [];
            const candidates = [
                ...activeRecords,
                ...(parsedCurrent ? [parsedCurrent] : []),
            ].filter(item => item && item.blocked !== false);
            const pendingRecords = [...new Map(candidates.map(item => [item.scope, item])).values()];
            const resolvedRecord = pendingRecords.length === 1 ? pendingRecords[0] : null;
            const ambiguousRecords = pendingRecords.length > 1 ? pendingRecords : [];
            const parsed = resolvedRecord;
            const protectedIds = Array.isArray(parsed?.protectedIds) ? parsed.protectedIds : [];
            setRequiresReconciliation(pendingRecords.length > 0);
            setReconciliationPendingRecords(pendingRecords);
            setReconciliationAmbiguousRecords(ambiguousRecords);
            setReconciliationResolvedRecord(resolvedRecord);
            setReconciliationConflictScope(resolvedRecord && resolvedRecord.scope !== reconciliationScope ? resolvedRecord.scope : null);
            setReconciliationHasUntrackedMetaMutation(Boolean(parsed?.untrackedMetaMutation));
            setReconciliationProtectedIds(protectedIds);
            setReconciliationProtectedAdNumbers(Array.isArray(parsed?.readyAdNumbers) ? parsed.readyAdNumbers : []);
            reconciliationProtectedIdsRef.current = protectedIds;
            if (protectedIds.length > 0) {
                setManifestExcludedAdIds(prev => new Set([...prev, ...protectedIds]));
            }
        } catch (storageError) {
            console.warn('Could not restore reconciliation block:', storageError);
            setReconciliationStorageUnavailable(true);
            setRequiresReconciliation(true);
            setReconciliationConflictScope(null);
            setReconciliationPendingRecords([]);
            setReconciliationAmbiguousRecords([]);
            setReconciliationResolvedRecord(null);
            setReconciliationHasUntrackedMetaMutation(false);
        }
    }, [reconciliationAccountKey, reconciliationScope, reconciliationStorageKey, reconciliationRestoreNonce]);
    // Standard and manifest exclusions share one Set so bulk selection,
    // reconciliation protection, launch counts, and retry filtering cannot drift.
    // The normal preview grid is useful for a handful of hand-built variants.
    // A Drive launch of 50–100 Feed + Stories pairs needs a manifest instead:
    // one compact row per pair, category filters, and a single focused detail
    // rail. `manifestExcludedAdIds` is deliberately separate from adsData so
    // a buyer can temporarily omit a whole category without destroying its
    // copy assignment or needing to rebuild the Drive selection.
    const [manifestSearch, setManifestSearch] = useState('');
    const [manifestCategory, setManifestCategory] = useState('all');
    const [campaignWideUrl, setCampaignWideUrl] = useState('');
    const [manifestExcludedAdIds, setManifestExcludedAdIds] = useState(() => new Set(
        (adsData || []).filter(ad => ad.excludedFromLaunch).map(ad => ad.id)
    ));
    const [selectedManifestAdId, setSelectedManifestAdId] = useState(null);
    React.useEffect(() => {
        // Keep the exclusion Set authoritative during the mounted review, while
        // mirroring it onto adsData so Back/Next remounts restore the same state.
        setAdsData(prev => {
            let changed = false;
            const next = prev.map(ad => {
                const excluded = manifestExcludedAdIds.has(ad.id);
                if (Boolean(ad.excludedFromLaunch) === excluded) return ad;
                changed = true;
                return { ...ad, excludedFromLaunch: excluded };
            });
            return changed ? next : prev;
        });
    }, [manifestExcludedAdIds, setAdsData]);
    // Gates the shared edit drawer's visibility only — selectedManifestAdId/
    // selectedManifestRow keep their existing fallback-to-first-row semantics
    // for the manifest table's own highlighting, untouched by this. The drawer
    // itself is new UI surface over the existing updateManifestField/override
    // fields (already wired end-to-end into the launch payload for every ad,
    // not just Drive-manifest ones) — no new capability, just a way to reach it
    // from the standard preview grid too, and without permanently occupying a
    // column the way the old always-open rail did.
    const [editDrawerOpen, setEditDrawerOpen] = useState(false);
    const editDrawerCloseButtonRef = React.useRef(null);
    const editDrawerPanelRef = React.useRef(null);
    React.useEffect(() => {
        if (!editDrawerOpen) return undefined;
        const returnFocusTarget = document.activeElement;
        const handleDrawerKeyDown = (event) => {
            if (event.key === 'Escape') setEditDrawerOpen(false);
        };
        document.addEventListener('keydown', handleDrawerKeyDown);
        const focusFrame = requestAnimationFrame(() => editDrawerCloseButtonRef.current?.focus());
        return () => {
            document.removeEventListener('keydown', handleDrawerKeyDown);
            cancelAnimationFrame(focusFrame);
            if (returnFocusTarget instanceof HTMLElement && returnFocusTarget.isConnected) returnFocusTarget.focus();
        };
    }, [editDrawerOpen]);
    const [adNamingPattern, setAdNamingPattern] = useState(naming.preset.templates.ad);
    const [lastAppliedNamingPattern, setLastAppliedNamingPattern] = useState(naming.preset.templates.ad);
    const namingPatternEditedRef = React.useRef(false);
    useEffect(() => {
        if (!naming.loading && !namingPatternEditedRef.current) {
            setAdNamingPattern(naming.preset.templates.ad);
            setLastAppliedNamingPattern(naming.preset.templates.ad);
        }
    }, [naming.loading, naming.preset.templates.ad]);
    const handleAdNamingPatternChange = (value) => {
        namingPatternEditedRef.current = true;
        setAdNamingPattern(value);
    };
    const waveRow = naming.preset.waves.find(row => row.wave === campaignData.namingWave);
    const nicheRow = naming.preset.niche_codes.find(row => row.niche === campaignData.namingNiche);
    // Adding ads to an existing ad set: its own `WAVE-NICHE | ...` prefix is the source of truth.
    // Otherwise leftover wave/niche picks from the Campaign step would mislabel every ad.
    const existingPrefix = adsetData.isExisting ? /^\s*([A-Z0-9]{1,8})-([A-Z0-9]{2,8})\s*\|/i.exec(adsetData.name || '') : null;
    const adNamingTokens = {
        brand_code: naming.preset.brand_code,
        wave: adsetData.isExisting ? '' : (campaignData.namingWave || ''),
        wave_code: existingPrefix ? existingPrefix[1].toUpperCase() : adsetData.isExisting ? '' : (waveRow?.code || ''),
        niche: adsetData.isExisting ? '' : (campaignData.namingNiche || ''),
        niche_code: existingPrefix ? existingPrefix[2].toUpperCase() : adsetData.isExisting ? '' : (nicheRow?.code || ''),
        angle: adsetData.namingAngle || '',
        tracking: naming.preset.tracking_tag,
        campaign_name: campaignData.name || '',
        ad_set_name: adsetData.name || '',
        seq: 1,
        concept: conceptFromFilename(creativeData.creatives?.[0]?.name) || 'Creative',
        media: mediaToken(creativeData.creatives?.[0]),
        ratio: ratioToken(creativeData.creatives?.[0]),
        headline_num: 1,
        body_num: 1,
        media_name: creativeData.creatives?.[0]?.name || 'Image 1',
        date: new Date(),
    };
    const perMediaNaming = { preset: naming.preset, tokens: adNamingTokens };

    // Tracks whichever pattern is actually baked into the CURRENT adsData —
    // vs. adNamingPattern, which tracks whatever's live in the field right now.
    // The two can diverge the instant Joel edits the field without clicking
    // "Rename current ads," and that divergence needs to be visible (pre-push
    // review, joel-perspective: P1 — a silent field with no bound-looking grid
    // reads as either broken or already-applied; either way he could launch on
    // stale names without realizing it).
    const namingPresetReady = !naming.loading
        && (namingPatternEditedRef.current || adNamingPattern === naming.preset.templates.ad);

    // Shared by initial generation, the explicit re-apply action, and undo —
    // one place computing a pattern-derived ad name so all three can never
    // drift out of sync with each other.
    const computeAdName = (pattern, { headlineIndex, bodyIndex, creativeId, mediaType }) => {
        const creativeIndex = creativeData.creatives.findIndex(c => c.id === creativeId);
        const creative = creativeIndex >= 0 ? creativeData.creatives[creativeIndex] : null;
        const mediaLabel = mediaType === 'video' ? 'Video' : 'Image';
        const headlineCount = creative?.source === 'drive' || creative?.headline
            ? 1 : creativeData.headlines.filter(value => value?.trim()).length;
        const bodyCount = creative?.source === 'drive' || creative?.body
            ? 1 : creativeData.bodies.filter(value => value?.trim()).length;
        const hasMultipleCopyVariants = headlineCount * bodyCount > 1;
        const fileName = conventionNameFromFilename(creative?.name);
        const base = fileName || resolveNamingTemplate(pattern, {
            ...adNamingTokens,
            campaign_name: campaignData.name || '',
            ad_set_name: adsetData.name || '',
            seq: seqFromFilename(creative?.name) ?? creativeIndex + 1,
            concept: conceptFromFilename(creative?.name) || `Creative${creativeIndex + 1}`,
            media: mediaToken(creative || { mediaType }),
            ratio: ratioToken(creative || {}),
            headline_num: (headlineIndex ?? 0) + 1,
            body_num: (bodyIndex ?? 0) + 1,
            media_name: creative?.name || `${mediaLabel} ${creativeIndex + 1}`,
            date: new Date(),
        }, { keepMissing: true });
        return hasMultipleCopyVariants ? `${base}-H${(headlineIndex ?? 0) + 1}B${(bodyIndex ?? 0) + 1}` : base;
    };

    const ensureUniqueAdNames = (ads) => {
        const reserved = new Map();
        ads.filter(ad => ad.nameManuallyEdited).forEach(ad => {
            const group = adsetData.creationMode === 'per_media' ? ad.creativeId : 'shared';
            if (!reserved.has(group)) reserved.set(group, new Set());
            reserved.get(group).add(ad.name);
        });
        return ads.map(ad => {
            const group = adsetData.creationMode === 'per_media' ? ad.creativeId : 'shared';
            if (!reserved.has(group)) reserved.set(group, new Set());
            const used = reserved.get(group);
            if (ad.nameManuallyEdited) return ad;
            let candidate = ad.name;
            let duplicate = 1;
            while (used.has(candidate)) {
                candidate = `${ad.name}-${String.fromCharCode(97 + duplicate)}`;
                duplicate += 1;
            }
            used.add(candidate);
            return candidate === ad.name ? ad : { ...ad, name: candidate };
        });
    };

    // Changing a campaign/ad-set name should refresh only generated names, not
    // regenerate the whole manifest. A full regeneration replaces row ids and
    // would silently erase per-pair edits and category exclusions right before
    // a bulk launch. Media/copy inputs still intentionally regenerate the
    // permutations because their actual payloads have changed.
    const permutationInputsRef = React.useRef(null);
    // Invariant: this key must include every field whose change should force a
    // fresh permutation set (and therefore fresh row ids, discarding
    // exclusions/edits on purpose). If a future per-ad payload field is added
    // that isn't sourced from one of these creativeData fields, add it here
    // too — otherwise a real input change could be missed and a stale batch
    // preserved across Back/Next instead of regenerating. Flagged in
    // retroactive review as an implicit contract worth documenting explicitly.
    const permutationInputKey = JSON.stringify({
        // Drive copy refreshes must update the current rows without rebuilding
        // the whole manifest. Structural changes still regenerate; per-Drive
        // copy changes are synchronized by driveCopySyncKey below.
        creatives: (creativeData.creatives || []).map(creative => {
            if (creative.source !== 'drive') return creative;
            const structure = { ...creative };
            [
                'headline',
                'body',
                'description',
                'cta',
                'ctaSource',
                'websiteUrl',
                'category',
                'manualCopyFields',
                'driveCopyIntegrityIssue',
                'driveCopyRefusedForOtherFile',
                'driveCopyIntegrityReason',
            ].forEach(field => delete structure[field]);
            return structure;
        }),
        headlines: creativeData.headlines,
        bodies: creativeData.bodies,
        description: creativeData.description,
    });

    const driveCopySyncKey = JSON.stringify((creativeData.creatives || [])
        .filter(creative => creative.source === 'drive')
        .map(creative => ({
            id: creative.id,
            headline: creative.headline || '',
            body: creative.body || '',
            description: creative.description || '',
            cta: creative.cta || '',
            ctaSource: creative.ctaSource || '',
            websiteUrl: creative.websiteUrl || '',
        })));

    // Initialize ads based on creatives - generate all permutations
    React.useEffect(() => {
        if (!namingPresetReady) return;
        // Review is mounted/unmounted as Joel moves Back and Next through the
        // wizard. If the campaign context already has a batch, preserve its
        // stable row IDs, edits, and excludedFromLaunch flags instead of
        // regenerating permutations from scratch on every return to Review.
        // A non-null ref means this is a real input change within the mounted
        // step, where regeneration is still intentional.
        const batchMatchesCurrentInputs = adsData.length > 0
            && adsData.every(ad => ad.permutationInputKey === permutationInputKey)
            // Never restore a review batch whose media was subsequently removed
            // or failed to hydrate after a refresh. Regenerating below removes
            // those rows instead of displaying a launch-looking ad with no asset.
            && adsData.every(ad => hasUsableCreativeAsset(
                creativeData.creatives?.find(creative => creative.id === ad.creativeId)
            ));
        if (permutationInputsRef.current === null && batchMatchesCurrentInputs) {
            permutationInputsRef.current = permutationInputKey;
            // Silent when there's nothing to restore (a fresh, untouched batch) —
            // only worth a toast when it actually saved him real work, otherwise
            // this fires on every ordinary Back/Next and becomes noise. Added
            // because the restore itself is otherwise invisible (joel-perspective
            // review: he doesn't trust it happened, so he re-checks everything
            // by hand anyway, undercutting the point of preserving it).
            const preservedCount = adsData.filter(ad => ad.excludedFromLaunch || ad.nameManuallyEdited).length;
            if (preservedCount > 0) {
                showSuccess(`Restored your previous review — ${preservedCount} excluded or renamed ad${preservedCount !== 1 ? 's' : ''} kept as you left ${preservedCount !== 1 ? 'them' : 'it'}.`);
            }
            setAdsData(prev => ensureUniqueAdNames(prev.map(ad => ad.nameManuallyEdited
                ? ad
                : { ...ad, name: computeAdName(lastAppliedNamingPattern, ad) }
            )));
            return;
        }
        const inputsChanged = permutationInputsRef.current !== permutationInputKey;
        if (!inputsChanged && adsData.length > 0) {
            setAdsData(prev => ensureUniqueAdNames(prev.map(ad => (
                ad.nameManuallyEdited ? ad : { ...ad, name: computeAdName(lastAppliedNamingPattern, ad) }
            ))));
            return;
        }
        permutationInputsRef.current = permutationInputKey;
        if (creativeData.creatives && creativeData.creatives.length > 0) {
            // Filter out empty headlines and bodies — keep each one paired with its
            // ORIGINAL position in creativeData.headlines/bodies (not its position in
            // this filtered list). Every consumer of headlineIndex/bodyIndex — the real
            // Meta payload below and the Review screen's preview card — indexes back
            // into the raw, unfiltered creativeData.headlines/bodies. Storing a
            // filtered-list position here silently pulls the wrong headline/body the
            // moment a blank slot sits anywhere but the tail of the list (e.g. slot 2
            // cleared, slots 1 and 3 still filled) — found via pre-push review while
            // building the preview card, real bug independent of that card.
            const validHeadlines = creativeData.headlines
                .map((text, index) => ({ text, index }))
                .filter(h => h.text && h.text.trim() !== '');
            const validBodies = creativeData.bodies
                .map((text, index) => ({ text, index }))
                .filter(b => b.text && b.text.trim() !== '');

            // Generate all permutations: media × headlines × bodies
                        const permutations = [];
            const missingAssetCreatives = creativeData.creatives.filter(creative => !hasUsableCreativeAsset(creative));
            creativeData.creatives.forEach((creative, creativeIndex) => {
                if (!hasUsableCreativeAsset(creative)) return;
                const creativeHeadlines = creative.source === 'drive' || creative.headline
                    ? [{ index: null, override: creative.headline }]
                    : validHeadlines.map(({ index }) => ({ index }));
                const creativeBodies = creative.source === 'drive' || creative.body
                    ? [{ index: null, override: creative.body }]
                    : validBodies.map(({ index }) => ({ index }));
                creativeHeadlines.forEach(({ index: hIndex, override: headlineOverride }) => {
                    creativeBodies.forEach(({ index: bIndex, override: bodyOverride }) => {
                        permutations.push({
                            id: `ad_${Date.now()}_${creativeIndex}_${hIndex}_${bIndex}`,
                            name: computeAdName(adNamingPattern, {
                                headlineIndex: hIndex,
                                bodyIndex: bIndex,
                                creativeId: creative.id,
                                mediaType: creative.mediaType,
                            }),
                            nameManuallyEdited: false,
                            creativeId: creative.id,
                            headlineIndex: hIndex,
                            bodyIndex: bIndex,
                            // Store the resolved value on every row. In the
                            // Drive manifest this turns formerly shared form
                            // fields into designated per-ad copy, so a mixed
                            // category launch has no fallback path at submit.
                            headlineOverride: creative.source === 'drive'
                                ? headlineOverride || ''
                                : headlineOverride || creativeData.headlines?.[hIndex] || '',
                            bodyOverride: creative.source === 'drive'
                                ? bodyOverride || ''
                                : bodyOverride || creativeData.bodies?.[bIndex] || '',
                            descriptionOverride: creative.source === 'drive'
                                ? creative.description || ''
                                : creative.description || creativeData.description || '',
                            // Destination is intentionally batch-global. Drive can
                            // provide per-row copy, but never a hidden landing-page
                            // override that differs from the URL Joel sees here.
                            websiteUrlOverride: creativeData.websiteUrl || '',
                            ctaOverride: creative.cta || '',
                            ctaSource: creative.ctaSource || '',
                            mediaType: creative.mediaType || 'image',
                            format: creative.format || 'feed',
                            dualPlacement: creative.dualPlacement || false,
                            useDefaultCreative: true,
                            permutationInputKey
                        });
                    });
                });
            });

            // A creative with no own headline/body AND no manually-typed
            // headlines/bodies anywhere resolves to zero permutations here —
            // it silently vanishes from adsData with no error, no toast, no
            // trace in the Review grid. This is a realistic outcome for the
            // Drive-copy-autofill path specifically: a strategy-doc block
            // missing its `**Meta headline:**` line leaves creative.headline
            // as '' (falsy, correctly falls through to validHeadlines above),
            // and if Joel is relying entirely on Drive copy with nothing
            // manually typed, validHeadlines is also empty — that creative
            // just disappears from the batch with nothing telling him why
            // (code-auditor pre-push review, MEDIUM — flagged as a real risk
            // for the #1 priority Drive-copy feature specifically).
            const coveredCreativeIds = new Set(permutations.map(p => p.creativeId));
            const droppedCreatives = creativeData.creatives.filter(c => !coveredCreativeIds.has(c.id));
            if (droppedCreatives.length > 0) {
                showWarning(
                    `${droppedCreatives.length} creative${droppedCreatives.length !== 1 ? 's' : ''} `
                    + `(${droppedCreatives.map(c => c.name || c.id).join(', ')}) produced no ads — `
                    + `missing headline/body and no manual headline/body typed as a fallback.`
                );
            }
            if (missingAssetCreatives.length > 0) {
                showWarning(
                    `${missingAssetCreatives.length} creative${missingAssetCreatives.length !== 1 ? 's were' : ' was'} removed from this review because ${missingAssetCreatives.length !== 1 ? 'they have' : 'it has'} no uploadable image or video asset.`
                );
            }

            setAdsData(ensureUniqueAdNames(permutations));
            setLastAppliedNamingPattern(adNamingPattern);
        } else {
            // Fallback if no creatives (shouldn't happen due to validation)
            setAdsData([]);
        }
    // `adNamingPattern` remains deliberately absent: changing it needs the
    // explicit "Rename current ads" action so manual names are never wiped.
    }, [permutationInputKey, campaignData.name, adsetData.name, namingPresetReady]);

    // A Drive refresh changes copy, not the media/permutation structure. Sync
    // those values into the existing review rows so exclusions, names, and
    // row-level edits survive the refresh.
    React.useEffect(() => {
        if (!adsData.length) return;
        const creativesById = new Map((creativeData.creatives || []).map(creative => [creative.id, creative]));
        setAdsData(prev => prev.map(ad => {
            const creative = creativesById.get(ad.creativeId);
            if (creative?.source !== 'drive') return ad;
            // Only a row-level edit (Joel typing directly into this Review row,
            // via updateManifestField) should keep the row's own override and
            // skip the sync. creative.manualCopyFields means "protect this
            // creative's field from being clobbered by a Drive *refresh*" — it
            // says nothing about whether this row already reflects that edit,
            // so it must not block the row from picking up creative.<field>
            // here. Treating it as a skip condition too silently dropped a
            // Creative-step edit made after ads were already generated: the
            // row kept its old pre-edit override and that stale copy shipped
            // to Meta with no error shown.
            const manual = ad.manualCopyFields || {};
            return {
                ...ad,
                headlineOverride: manual.headline ? ad.headlineOverride : creative.headline || '',
                bodyOverride: manual.body ? ad.bodyOverride : creative.body || '',
                descriptionOverride: manual.description ? ad.descriptionOverride : creative.description || '',
                ctaOverride: manual.cta ? ad.ctaOverride : creative.cta || '',
                ctaSource: manual.cta ? ad.ctaSource : creative.ctaSource || '',
                websiteUrlOverride: creativeData.websiteUrl || '',
            };
        }));
    }, [driveCopySyncKey]);

    // Format detection — drives multi-adset launch logic
    const feedAds    = adsData.filter(ad => (ad.format || 'feed') !== 'stories');
    const storiesAds = adsData.filter(ad => ad.format === 'stories');
    const isMixedFormat  = feedAds.length > 0 && storiesAds.length > 0;
    const allStoriesFormat = feedAds.length === 0 && storiesAds.length > 0;
    // Render-time mirror of handleSubmit's own perMediaMode check — used to gate the
    // feed/stories summary banners below, which describe an ad-set model per-media
    // mode doesn't actually use (and whose ABO ×2 math would be wrong once the real
    // multiplier is however many distinct media files there are).
    const perMediaModeActive = adsetData.creationMode === 'per_media' && !adsetData.isExisting;
    // Drive selections use the compact row/rail review regardless of whether the
    // destination ad set is new or existing. The Drive Launch shortcut deliberately
    // forces "Use Existing" so it never sets perMediaModeActive, which previously
    // made the row view impossible to reach in the exact multi-pair flow it was
    // built for. Review layout and Meta ad-set creation mode are separate concerns.
    const isDriveManifest = creativeData.creatives?.some(creative => creative.source === 'drive');
    const protectedReconciliationIdSet = new Set([...reconciliationProtectedIds, ...keptProtectedIds]);
    const protectedReconciliationNumberSet = new Set(reconciliationProtectedAdNumbers.map(String));
    // The persisted record falls back to ad.name when adNumber is missing
    // (see readyAdNumbers: ad.adNumber || ad.name at persist time) — match
    // that fallback here too, or an ad without an adNumber would be recorded
    // as protected but never actually excluded from relaunch.
    const activeAds = adsData.filter(ad => !manifestExcludedAdIds.has(ad.id)
        && !protectedReconciliationIdSet.has(ad.id)
        && !protectedReconciliationNumberSet.has(String(ad.adNumber || ad.name)));
    const excludedAdIds = new Set([...manifestExcludedAdIds, ...protectedReconciliationIdSet]);
    const drawerExistingTargetStatus = adsetData.isExisting
        ? allStoriesFormat
            ? existingStoriesPlacementStatus(adsetData.targeting, creativeData.instagramId)
            : existingDualPlacementStatus(adsetData.targeting, creativeData.instagramId)
        : null;
    const driveManifestUsesExistingAdset = Boolean(isDriveManifest && adsetData.isExisting);
    const driveManifestCreatesSeparateAdsets = Boolean(isDriveManifest && perMediaModeActive);
    const driveManifestHasDualPlacement = Boolean(isDriveManifest && activeAds.some(ad => ad.dualPlacement));
    const drivePairCount = activeAds.filter(ad => ad.dualPlacement).length;
    const driveSinglePlacementCount = activeAds.length - drivePairCount;
    const driveReviewDestination = driveManifestCreatesSeparateAdsets
        ? 'its own new ad set'
        : driveManifestUsesExistingAdset
            ? 'the selected existing ad set'
            : 'the new shared ad set';
    const driveReviewInventory = [
        drivePairCount > 0 && `${drivePairCount} Feed + Stories pair${drivePairCount === 1 ? '' : 's'}`,
        driveSinglePlacementCount > 0 && `${driveSinglePlacementCount} single-placement creative${driveSinglePlacementCount === 1 ? '' : 's'}`,
    ].filter(Boolean).join(' and ');
    // handleSubmit's own safety gate (below, in the submit handler) has no
    // isDriveManifest condition — it blocks ANY existing-ad-set batch with a
    // dual-placement or all-stories creative, Drive-sourced or not. The
    // visible gate must match that exactly, or a manual batch can look
    // launchable while still being refused (silently, from Joel's POV) the
    // moment he clicks.
    const batchHasDualPlacement = activeAds.some(ad => ad.dualPlacement);
    const existingPlacementStatus = adsetData.isExisting && batchHasDualPlacement
        ? existingDualPlacementStatus(adsetData.targeting, creativeData.instagramId)
        : null;
    const existingStoriesStatus = adsetData.isExisting && allStoriesFormat
        ? existingStoriesPlacementStatus(adsetData.targeting, creativeData.instagramId)
        : null;
    // Keep the visible launch control aligned with handleSubmit's safety gate.
    // The submit handler already refuses an unverified existing placement
    // contract, but leaving the button enabled makes a blocked batch look
    // launchable and forces Joel to discover the block by clicking it.
    const placementLaunchStatus = adsetData.isExisting
        ? batchHasDualPlacement
            ? existingPlacementStatus
            : allStoriesFormat
                ? existingStoriesStatus
                : null
        : null;
    const placementLaunchBlocked = placementLaunchStatus === 'unverified';
    const manifestPlacementSummary = batchHasDualPlacement
        ? existingPlacementStatus === 'unverified'
            ? 'Placement contract not verified'
            : existingPlacementStatus === 'verified-facebook-only'
                ? 'Facebook Feed + Facebook Stories'
                : 'Facebook Feed + Instagram Stream/Stories/Reels'
        : allStoriesFormat
            ? existingStoriesStatus === 'unverified' ? 'Stories/Reels placement not verified' : 'Stories + Reels only'
        : isMixedFormat
            ? 'Feed + Stories/Reels'
                : adsetData.isExisting
                    ? 'Existing ad-set targeting'
                    : 'Facebook Feed targeting';
    const manifestLaunchOutcome = (ad) => {
        if (!launchOutcome) return null;
        if (launchOutcome.createdAdIds?.includes(ad.id)) return { label: 'Created', cls: 'bg-emerald-100 text-emerald-700' };
        if (launchOutcome.createdButUnmirroredAdIds?.includes(ad.id)) return { label: 'Created in Meta — reconcile', cls: 'bg-amber-100 text-amber-900' };
        if (launchOutcome.uncertainAdIds?.includes(ad.id)) return { label: 'Needs reconciliation', cls: 'bg-amber-100 text-amber-900' };
        if (launchOutcome.attemptedAdIds && !launchOutcome.attemptedAdIds.includes(ad.id)) return { label: 'Not attempted', cls: 'bg-amber-100 text-amber-800' };
        return { label: 'Failed', cls: 'bg-red-100 text-red-700' };
    };
    const manifestRows = adsData.map((ad, index) => {
        const creative = creativeData.creatives?.find(item => item.id === ad.creativeId);
        const creativeIndex = creativeData.creatives?.findIndex(item => item.id === ad.creativeId) ?? index;
        const isDriveCreative = creative?.source === 'drive';
        const headline = isDriveCreative
            ? ad.headlineOverride || ''
            : ad.headlineOverride || creativeData.headlines?.[ad.headlineIndex] || '';
        const body = isDriveCreative
            ? ad.bodyOverride || ''
            : ad.bodyOverride || creativeData.bodies?.[ad.bodyIndex] || '';
        const description = Object.prototype.hasOwnProperty.call(ad, 'descriptionOverride')
            ? ad.descriptionOverride || ''
            : creative?.description ?? creativeData.description ?? '';
        const websiteUrl = ad.websiteUrlOverride || creativeData.websiteUrl || '';
        const ctaOverrideIsAuthoritative = Object.prototype.hasOwnProperty.call(ad, 'ctaOverride')
            && (isDriveCreative || Boolean(ad.ctaOverride));
        const cta = ctaOverrideIsAuthoritative
            ? ad.ctaOverride || ''
            : creative?.source === 'drive'
                ? creative.cta || ''
                : creative?.cta || creativeData.cta || '';
        const category = creative?.category || creative?.brandName || 'Uncategorized';
        const assetReady = hasUsableCreativeAsset(creative);
        const copyReady = Boolean(
            headline.trim() && body.trim() && isValidDestinationUrl(websiteUrl) && isValidMetaCta(cta)
        );
        const adsetName = driveManifestCreatesSeparateAdsets
            ? buildPerMediaAdsetName(adsetData.name, creative, creativeIndex >= 0 ? creativeIndex : index, perMediaNaming)
            : adsetData.name;
        const destinationLabel = driveManifestCreatesSeparateAdsets
            ? '1 new ad set'
            : driveManifestUsesExistingAdset
                ? 'selected existing ad set'
                : '1 shared new ad set';
        const driveCopyIntegrityIssue = isDriveCreative && Boolean(creative?.driveCopyIntegrityIssue);
        const driveCopyIntegrityReason = driveCopyIntegrityIssue
            ? (creative?.driveCopyIntegrityReason
                || 'This row’s Drive copy source needs repair or a fresh refresh — go back to Ad Creative and re-run "Refresh Drive copy" after fixing it. Editing the fields here will not clear this.')
            : null;
        return { ad, index, creative, headline, body, description, websiteUrl, cta, ctaSource: ad.ctaSource || creative?.ctaSource || 'Creative card', category, assetReady, copyReady: copyReady && assetReady && !driveCopyIntegrityIssue, driveCopyIntegrityIssue, driveCopyIntegrityReason, adsetName, destinationLabel, outcome: manifestLaunchOutcome(ad) };
    });
    const manifestCategories = [...new Set(manifestRows.map(row => row.category))].sort((a, b) => a.localeCompare(b));
    const visibleManifestRows = manifestRows.filter(row => {
        if (manifestCategory !== 'all' && row.category !== manifestCategory) return false;
        const searchText = `${row.ad.name} ${row.creative?.name || ''} ${row.category} ${row.headline} ${row.body} ${row.description}`.toLowerCase();
        return !manifestSearch.trim() || searchText.includes(manifestSearch.trim().toLowerCase());
    });
    const visibleStandardRows = visibleManifestRows;
    // The rail must honor the active filter. Leaving a previously selected
    // Retail row editable while the table is filtered to Restaurant is exactly
    // how copy gets changed on the wrong pair in a 100-row batch.
    const selectedManifestRow = (editDrawerOpen
        ? manifestRows.find(row => row.ad.id === selectedManifestAdId)
        : visibleManifestRows.find(row => row.ad.id === selectedManifestAdId))
        || visibleManifestRows.find(row => !manifestExcludedAdIds.has(row.ad.id))
        || visibleManifestRows[0]
        || null;
    const includedDrawerRows = visibleManifestRows.filter(row => !manifestExcludedAdIds.has(row.ad.id));
    const drawerRows = selectedManifestRow && (
        manifestExcludedAdIds.has(selectedManifestRow.ad.id)
        || !includedDrawerRows.some(row => row.ad.id === selectedManifestRow.ad.id)
    )
        ? [selectedManifestRow, ...includedDrawerRows]
        : includedDrawerRows;
    const selectedManifestIndex = selectedManifestRow
        ? drawerRows.findIndex(row => row.ad.id === selectedManifestRow.ad.id)
        : -1;
    React.useEffect(() => {
        if (!editDrawerOpen || !selectedManifestAdId) return;
        if (!visibleManifestRows.some(row => row.ad.id === selectedManifestAdId)) {
            setEditDrawerOpen(false);
            setSelectedManifestAdId(null);
        }
    }, [editDrawerOpen, selectedManifestAdId, visibleManifestRows]);
    React.useEffect(() => {
        if (!editDrawerOpen || !selectedManifestAdId) return undefined;
        const focusFrame = requestAnimationFrame(() => {
            editDrawerPanelRef.current?.querySelector('input, textarea, select')?.focus();
        });
        return () => cancelAnimationFrame(focusFrame);
    }, [editDrawerOpen, selectedManifestAdId]);
    const manifestReadyCount = activeAds.filter(ad => manifestRows.find(row => row.ad.id === ad.id)?.copyReady).length;
    const metaTouchedCount = launchOutcome ? new Set([
        ...(launchOutcome.createdAdIds || []),
        ...(launchOutcome.createdButUnmirroredAdIds || []),
        ...(launchOutcome.uncertainAdIds || []),
    ]).size : 0;
    const retryRemainingCount = Math.max(0, (launchOutcome?.total ?? activeAds.length) - metaTouchedCount);
    const resetProtectedCount = new Set([...(launchOutcome?.createdAdIds || []), ...(launchOutcome?.createdButUnmirroredAdIds || []), ...(launchOutcome?.uncertainAdIds || []), ...reconciliationProtectedIds, ...keptProtectedIds, ...(reconciliationResolvedRecord?.protectedIds || [])]).size;
    const canResetReconciliation = Boolean(
        resetProtectedCount > 0
        && reconciliationAmbiguousRecords.length === 0
        && reconciliationResolvedRecord
        && !reconciliationHasUntrackedMetaMutation
        && (reconciliationResolvedRecord.campaignWasExisting ?? campaignData?.isExisting)
        && (reconciliationResolvedRecord.adsetWasExisting ?? adsetData?.isExisting)
    );
    const reconciliationPendingSummary = reconciliationPendingRecords.map(record => {
        const ads = (record.readyAdNumbers || []).join(', ') || 'unknown ADs';
        const meta = (record.createdMetaIds || []).join(', ') || 'Meta ID pending';
        const scope = `${record.campaignId || 'campaign unknown'} / ${record.adsetId || 'ad set unknown'}`;
        const when = record.recordedAt ? new Date(record.recordedAt).toLocaleString() : 'time unknown';
        return `${ads} (Meta: ${meta}; ${scope}; ${when})`;
    }).join(' • ');

    // Feeds the launcher shell's Launch Plan rail — same ready/excluded math this
    // step's own review header already renders, pushed up so the shell never
    // computes a second, potentially-drifting copy of it.
    React.useEffect(() => {
        setLaunchSummary(prev => ({
            ...prev,
            totalAds: activeAds.length,
            readyCount: manifestReadyCount,
            warningCount: Math.max(activeAds.length - manifestReadyCount, 0),
            excludedCount: excludedAdIds.size,
        }));
    }, [activeAds.length, manifestReadyCount, excludedAdIds.size, setLaunchSummary]);

    React.useEffect(() => {
        // Drop exclusions for ads that were permanently removed through the
        // existing exclude/undo flow. This keeps selection state from leaking
        // into a regenerated batch after going Back and changing media.
        const adIds = new Set(adsData.map(ad => ad.id));
        setManifestExcludedAdIds(prev => {
            const next = new Set([...prev].filter(id => adIds.has(id)));
            return next.size === prev.size ? prev : next;
        });
        setSelectedManifestAdId(prev => prev && adIds.has(prev) ? prev : adsData[0]?.id || null);
    }, [adsData]);

    const toggleManifestAd = (adId) => {
        if (protectedReconciliationIdSet.has(adId)) return;
        setManifestExcludedAdIds(prev => {
            const next = new Set(prev);
            next.has(adId) ? next.delete(adId) : next.add(adId);
            return next;
        });
    };

    // The open drawer sits above the manifest and its backdrop intentionally
    // intercepts row clicks. Keep switching explicit and safe with in-drawer
    // navigation rather than making Joel close and reopen for every ad. Edits
    // are already persisted on change, so moving between rows cannot discard a
    // draft or silently replace unsaved content.
    const moveManifestDrawer = (offset) => {
        if (selectedManifestIndex < 0) return;
        const nextRow = drawerRows[selectedManifestIndex + offset];
        if (!nextRow) return;
        setSelectedManifestAdId(nextRow.ad.id);
    };

    const setVisibleManifestSelection = (selected) => {
        const actionableRows = visibleManifestRows.filter(row => !protectedReconciliationIdSet.has(row.ad.id));
        setManifestExcludedAdIds(prev => {
            const next = new Set(prev);
            visibleManifestRows.forEach(row => {
                if (selected && !protectedReconciliationIdSet.has(row.ad.id)) next.delete(row.ad.id);
                else next.add(row.ad.id);
            });
            return next;
        });
        showSuccess(`${actionableRows.length} matching ad${actionableRows.length !== 1 ? 's' : ''} ${selected ? 'included in' : 'excluded from'} this launch${actionableRows.length < visibleManifestRows.length ? `; ${visibleManifestRows.length - actionableRows.length} protected row${visibleManifestRows.length - actionableRows.length !== 1 ? 's' : ''} unchanged` : ''}.`);
    };

    const setVisibleStandardSelection = (selected) => {
        const actionableRows = visibleStandardRows.filter(row => !protectedReconciliationIdSet.has(row.ad.id));
        setManifestExcludedAdIds(prev => {
            const next = new Set(prev);
            visibleStandardRows.forEach(row => {
                if (selected && !protectedReconciliationIdSet.has(row.ad.id)) next.delete(row.ad.id);
                else next.add(row.ad.id);
            });
            return next;
        });
        showSuccess(`${actionableRows.length} matching ad${actionableRows.length !== 1 ? 's' : ''} ${selected ? 'included in' : 'excluded from'} this launch${actionableRows.length < visibleStandardRows.length ? `; ${visibleStandardRows.length - actionableRows.length} protected row${visibleStandardRows.length - actionableRows.length !== 1 ? 's' : ''} unchanged` : ''}.`);
    };

    const updateManifestField = (row, field, value) => {
        if (!row) return;
        if (field === 'name') {
            if (!row.ad.nameManuallyEdited) naming.trackEvent('naming_name_overridden', { level: 'ad' });
            setAdsData(prev => ensureUniqueAdNames(prev.map(ad => ad.id === row.ad.id
                ? { ...ad, name: value, nameManuallyEdited: true }
                : ad
            )));
            return;
        }
        setAdsData(prev => prev.map(ad => {
            if (ad.id !== row.ad.id) return ad;
            if (field === 'headline') return { ...ad, headlineOverride: value, manualCopyFields: { ...(ad.manualCopyFields || {}), headline: true } };
            if (field === 'body') return { ...ad, bodyOverride: value, manualCopyFields: { ...(ad.manualCopyFields || {}), body: true } };
            if (field === 'description') return { ...ad, descriptionOverride: value, manualCopyFields: { ...(ad.manualCopyFields || {}), description: true } };
            if (field === 'websiteUrl') return { ...ad, websiteUrlOverride: normalizeDestinationUrl(value), manualCopyFields: { ...(ad.manualCopyFields || {}), websiteUrl: true } };
            if (field === 'cta') return { ...ad, ctaOverride: value, ctaSource: 'Manual row edit', manualCopyFields: { ...(ad.manualCopyFields || {}), cta: true } };
            return ad;
        }));
    };

    const applyCampaignWideUrl = () => {
        const normalized = normalizeDestinationUrl(campaignWideUrl);
        if (!isValidDestinationUrl(normalized)) {
            showWarning('Enter a complete destination URL starting with http:// or https:// before applying it.');
            return;
        }
        setCreativeData(prev => ({ ...prev, websiteUrl: normalized }));
        setCampaignWideUrl(normalized);
        showSuccess('Updated the single destination URL for every ad in this launch.');
    };

    const updateAdName = (index, name) => {
        if (!adsData[index]?.nameManuallyEdited) naming.trackEvent('naming_name_overridden', { level: 'ad' });
        setAdsData(prev => ensureUniqueAdNames(prev.map((ad, i) => i === index ? { ...ad, name, nameManuallyEdited: true } : ad)));
    };

    // Explicit, opt-in re-name of the CURRENT batch against whatever pattern is
    // in the field right now — every other field (exclusions already reflected
    // in adsData's length, media, headline/body index) is left untouched, only
    // `name` is recomputed. Deliberately a button click, not a side effect of
    // typing in the field (see the naming-pattern effect-deps comment above).
    // Overwrites even manually-renamed ads — Joel clicked an action explicitly
    // labeled "using this pattern," covering every ad currently in the grid, so
    // this is the one place a manual rename is expected to be replaced; the
    // nameManuallyEdited flag resets since the name is pattern-derived again.
    const applyNamingPatternToCurrentAds = () => {
        setAdsData(prev => ensureUniqueAdNames(prev.map(ad => {
            return {
                ...ad,
                name: computeAdName(adNamingPattern, ad),
                nameManuallyEdited: false,
            };
        })));
        setLastAppliedNamingPattern(adNamingPattern);
        showSuccess(`Renamed ${adsData.length} ad${adsData.length !== 1 ? 's' : ''} using the new pattern.`);
    };

    // Fire-and-forget: alerting must never block or break a launch.
    const launchReportedRef = React.useRef(false);
    const postLaunchOutcome = (payload) => {
        if (launchReportedRef.current) return;
        launchReportedRef.current = true;
        try {
            authFetch(`${API_URL}/launch-outcomes`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ad_account_id: selectedAdAccount?.accountId || selectedAdAccount?.id || null,
                    campaign_name: campaignData?.name || null,
                    adset_name: adsetData?.name || null,
                    ...payload,
                }),
            }).catch(() => {});
        } catch { /* ignore */ }
    };

    const executeLaunch = async () => {
        if (loading || launchInFlightRef.current) return;
        if (liveLaunchHeld) {
            showWarning(liveCheckPending
                ? 'Still checking the latest campaign and ad set status in Meta. Try again in a moment.'
                : liveStatusRefresh.hardBlock
                    ? 'The selected campaign or ad set is unavailable in Meta. Go back and select an available one.'
                    : 'The live Meta status check failed. Retry the check, or confirm you verified status in Ads Manager.');
            return;
        }
        if (liveSpendNeedsAck) {
            showWarning('These ads go into a live campaign and will start spending right away. Tick "Yes, deliver now" above the Launch button to continue.');
            return;
        }
        // The Review screen may still be saying "scheduled" for a start time that passed since it last rendered.
        // Never launch on that stale claim: Meta would start these ads immediately.
        if (scheduledStartAt && scheduledStartAt.getTime() <= Date.now()) {
            setLiveClock(Date.now());
            showWarning('The scheduled start time has just passed, so Meta would start these ads right away. Check the updated delivery notice, then click Launch again.');
            return;
        }
        try {
            const storedReconciliation = localStorage.getItem(reconciliationStorageKey);
            const activeAccountRecord = localStorage.getItem(reconciliationAccountKey);
            const parsedReconciliation = storedReconciliation ? JSON.parse(storedReconciliation) : null;
            const parsedActive = activeAccountRecord ? JSON.parse(activeAccountRecord) : [];
            // The exact scope is useful when the wizard state is intact. The
            // active-account record is also checked because a refresh can wipe
            // CampaignContext and regenerate the ad IDs used by that scope.
            const activeRecords = Array.isArray(parsedActive) ? parsedActive : parsedActive?.scope ? [parsedActive] : [];
            // The exact scope is the normal path. The account record is the
            // refresh/crash fallback: CampaignContext and generated ad IDs are
            // not durable across a browser reload, so any unresolved record in
            // this account must fail closed until its owner is reconciled.
            const hasActiveAccountLock = activeRecords.some(item => item.blocked !== false);
            if ((parsedReconciliation?.blocked !== false && storedReconciliation)
                || hasActiveAccountLock) {
                setRequiresReconciliation(true);
                showError('This ad account has an unresolved Meta write. Reconcile that account-wide lock in Ads Manager before creating anything else.');
                return;
            }
        } catch (storageError) {
            console.warn('Could not read reconciliation block:', storageError);
            setReconciliationStorageUnavailable(true);
            setRequiresReconciliation(true);
            showError('Browser storage is unavailable, so this launch is locked for safety. Re-enable storage before continuing.');
            return;
        }
        if (reconciliationStorageUnavailable) {
            showError('Browser storage is unavailable, so this launch is locked for safety. Re-enable storage before continuing.');
            return;
        }
        setErrors([]);
        setLaunchOutcome(null);
        launchReportedRef.current = false;
        const launchAds = adsData.filter(ad => !manifestExcludedAdIds.has(ad.id) && !protectedReconciliationIdSet.has(ad.id));
        if (launchAds.length === 0) {
            showWarning('Select at least one ad pair to launch');
            return;
        }

        // Final fail-closed guard. The review normally removes these rows when
        // it builds permutations, but state can change between Review mounting
        // and this click (asset deletion, failed hydration, or a stale tab).
        // Do not make any Meta writes when even one selected row lacks media.
        const assetlessRows = launchAds.filter(ad => !hasUsableCreativeAsset(
            creativeData.creatives?.find(creative => creative.id === ad.creativeId)
        ));
        if (assetlessRows.length > 0) {
            const labels = assetlessRows.map(ad => ad.name).filter(Boolean).slice(0, 3).join(', ');
            showWarning(`${assetlessRows.length} selected ad${assetlessRows.length !== 1 ? 's are' : ' is'} missing an uploadable image or video asset${labels ? `: ${labels}${assetlessRows.length > 3 ? '…' : ''}` : ''}. Go back to Ad Creative, remove or replace the media, then review again.`);
            return;
        }

        // Drive copy is intentionally not allowed to inherit a neighboring
        // pair's shared fields. A category selection can contain Retail and
        // Restaurant in the same launch, so every Drive row must carry its own
        // primary text, headline, and destination at the exact moment we send
        // it to Meta. Meta descriptions are optional for link creatives.
        const incompleteManifestRows = isDriveManifest ? launchAds.filter(ad => {
            const creative = creativeData.creatives?.find(item => item.id === ad.creativeId);
            if (creative?.source !== 'drive') return false;
            const headline = (ad.headlineOverride || '').trim();
            const body = (ad.bodyOverride || '').trim();
            const websiteUrl = ad.websiteUrlOverride || creativeData.websiteUrl || '';
            const cta = Object.prototype.hasOwnProperty.call(ad, 'ctaOverride') && (isDriveManifest || Boolean(ad.ctaOverride))
                ? ad.ctaOverride
                : creative?.cta || '';
            return Boolean(creative.driveCopyIntegrityIssue)
                || !headline || !body || !isValidDestinationUrl(websiteUrl) || !isValidMetaCta(cta);
        }) : [];
        if (incompleteManifestRows.length > 0) {
            showWarning(`${incompleteManifestRows.length} selected ad pair${incompleteManifestRows.length !== 1 ? 's are' : ' is'} missing a valid Primary Text, Headline, Meta CTA, or http(s) destination URL. Open the affected row and complete it before launch.`);
            return;
        }
        const incompleteStandardRows = launchAds.filter(ad => {
            const creative = creativeData.creatives?.find(item => item.id === ad.creativeId);
            if (creative?.source === 'drive') return false;
            const row = manifestRows.find(item => item.ad.id === ad.id);
            return !row
                || !row.headline.trim()
                || !row.body.trim()
                || !isValidDestinationUrl(row.websiteUrl)
                || !isValidMetaCta(row.cta);
        });
        if (incompleteStandardRows.length > 0) {
            const affectedNames = incompleteStandardRows.map(ad => ad.name).filter(Boolean).slice(0, 3).join(', ');
            showWarning(`${incompleteStandardRows.length} selected ad${incompleteStandardRows.length !== 1 ? 's are' : ' is'} missing a valid Primary Text, Headline, Meta CTA, or http(s) destination URL${affectedNames ? `: ${affectedNames}${incompleteStandardRows.length > 3 ? '…' : ''}` : ''}. Open the affected row${incompleteStandardRows.length !== 1 ? 's' : ''} and complete it before launch.`);
            return;
        }

        // The existing ad set keeps its own targeting. A post-submit toast is
        // too late: it would warn Joel only after ads had begun creating with
        // unverified Feed/Stories delivery. Require the exact placement contract
        // before any Meta mutation, or have him use a placement-compatible ad set.
        const launchIsAllStories = launchAds.length > 0 && launchAds.every(ad => ad.format === 'stories');
        const existingTargetStatus = adsetData.isExisting && launchAds.some(ad => ad.dualPlacement)
            ? existingDualPlacementStatus(adsetData.targeting, creativeData.instagramId)
            : adsetData.isExisting && launchIsAllStories
                ? existingStoriesPlacementStatus(adsetData.targeting, creativeData.instagramId)
                : null;
        if (existingTargetStatus === 'unverified') {
            showWarning(launchIsAllStories
                ? 'This existing ad set is not verified for exactly Stories and Reels placements. Go back and choose a Stories/Reels-compatible ad set before launching these 9:16 creatives.'
                : 'This existing ad set is not verified for exactly Facebook Feed + Stories (and Instagram Stream, Stories, and Reels when Instagram is enabled). Go back and choose a placement-compatible ad set before launching these paired creatives.');
            return;
        }

        // New paired rows are explicitly targeted to Instagram as well as
        // Facebook below. Do not let Meta create a Facebook-only creative and
        // silently omit the supplied Stories/Reels image when the selected
        // Page has no linked Instagram identity.
        const verifiedFacebookOnlyStories = adsetData.isExisting
            && launchIsAllStories
            && existingTargetStatus === 'verified-facebook-only';
        const requiresInstagramIdentity = (!verifiedFacebookOnlyStories && launchAds.some(ad => ad.format === 'stories'))
            || (!adsetData.isExisting && launchAds.some(ad => ad.dualPlacement));
        if (requiresInstagramIdentity && !creativeData.instagramId) {
            showWarning('The selected Facebook Page has no linked Instagram identity available. Choose a Page connected to Instagram before launching Stories/Reels placements, or remove the Stories/Reels rows from this batch.');
            return;
        }

        try {
            naming.trackEvent('naming_launch', { level: 'bulk', matched: String(launchAds.every(ad => !ad.nameManuallyEdited)) });
            // Persist before the first Meta mutation. The account record is the
            // reload/crash fallback when generated ad IDs and wizard state are
            // gone after a browser refresh.
            persistLaunchIntent(launchAds);
        } catch (storageError) {
            console.warn('Could not persist launch intent:', storageError);
            setReconciliationStorageUnavailable(true);
            showError('Browser storage is unavailable, so this launch is locked for safety. Re-enable storage before continuing.');
            return;
        }
        setLoading(true);
        launchInFlightRef.current = true;
        setErrors([]);
        setLaunchOutcome(null);
        setLaunchReceipt(null);

        // Determine format strategy at submission time (not stale closure)
        const feedAdsToCreate    = launchAds.filter(ad => (ad.format || 'feed') !== 'stories');
        const storiesAdsToCreate = launchAds.filter(ad => ad.format === 'stories');
        const isMixed      = feedAdsToCreate.length > 0 && storiesAdsToCreate.length > 0;
        const isAllStories = feedAdsToCreate.length === 0 && storiesAdsToCreate.length > 0;
        const perMediaMode = adsetData.creationMode === 'per_media' && !adsetData.isExisting;
        const hasLinkedPlacement = launchAds.some(ad => ad.dualPlacement);
        const hasIndependentPlacement = launchAds.some(ad => !ad.dualPlacement);
        if (!perMediaMode && hasLinkedPlacement && hasIndependentPlacement) {
            clearSuccessfulLaunchIntent();
            setLoading(false);
            launchInFlightRef.current = false;
            showWarning('This batch mixes linked Feed + Stories pairs with independent placement ads. Separate them into their own launches until placement routing is configured for this combination.');
            return;
        }

        updateActiveLaunch(reconciliationLaunchId, {
            accountId: selectedAdAccount?.accountId || selectedAdAccount?.id || null,
            accountName: selectedAdAccount?.name || null,
            campaignName: campaignData?.name || null,
            adsetName: adsetData?.name || null,
            current: 0,
            total: launchAds.length,
            status: 'Starting…',
        });

        setProgress({ current: 0, total: launchAds.length, status: 'Checking Meta rate limits...' });

        // Pre-flight: read how much of this account's Meta budget is already
        // spent. Purely informational — a high reading does NOT block the
        // launch, because Meta's percentages are advisory and a buyer may have
        // a good reason to push on. It exists so a batch that is likely to be
        // throttled halfway is a known risk rather than a surprise.
        //
        // `available: false` means Meta sent no usage headers. That is reported
        // as unknown and never as 0% — a fabricated zero would be worse than
        // saying nothing at all.
        try {
            const usage = await getRateLimitUsage(selectedAdAccount?.accountId);
            setRateLimitUsage(usage);
            if (usage?.available) {
                const peak = peakUsagePercent(usage.usage);
                if (peak !== null && peak >= USAGE_WARN_THRESHOLD) {
                    // A warning with no recommended action just trains people
                    // to click past it. Say what to do instead.
                    showWarning(
                        `This account is at ${Math.round(peak)}% of its Meta rate limit. `
                        + `Launching ${launchAds.length} ad${launchAds.length === 1 ? '' : 's'} now may get throttled partway. `
                        + `This launcher will pace the queue and cool down every ${BULK_LAUNCH_BATCH_SIZE} items, but waiting ~15 minutes is safer when usage is already this high. `
                        + `If it does throttle, the batch stops and marks which ads were created.`
                    );
                }
            }
        } catch (err) {
            // Telemetry must never block a launch.
            console.warn('Rate-limit pre-flight skipped:', err);
        }

        setProgress({ current: 0, total: launchAds.length, status: 'Starting...' });

        let auxiliaryMetaMutationStarted = false;
        try {
            // ── Step 1: Campaign ──────────────────────────────────────────────────
            let fbCampaignId = campaignData.fbCampaignId;
            if (!campaignData.isExisting) {
                setProgress(prev => ({ ...prev, status: 'Creating campaign on Facebook...' }));
                fbCampaignId = await createFacebookCampaign(campaignData, selectedAdAccount.accountId);
            }

            try {
                const saveCampRes = await authFetch(`${API_URL}/facebook/campaigns/save`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        ...campaignData,
                        fbCampaignId,
                        dailyBudget: Number(campaignData.dailyBudget),
                        lifetimeBudget: campaignData.lifetimeBudget ? Number(campaignData.lifetimeBudget) : null,
                        budgetScheduleType: campaignData.budgetScheduleType || 'DAILY',
                        endTime: campaignData.endTime || null
                    })
                });
                if (!saveCampRes.ok) {
                    const err = await saveCampRes.json().catch(() => ({}));
                    // The campaign already exists on Meta at this point — only the
                    // local record failed. Naming the id keeps a retry from quietly
                    // creating a second campaign nothing in the app is tracking.
                    throw new Error(
                        `Campaign ${fbCampaignId} was created on Meta but could not be saved locally: `
                        + `${err.detail || err.message || saveCampRes.status}. `
                        + `Do not re-launch — it already exists on the account.`
                    );
                }
            } catch (err) {
                console.error('Error saving campaign locally:', err);
                err.metaMutationStarted = !campaignData.isExisting;
                throw err;
            }
            // ── Step 2: Ad Set(s) ─────────────────────────────────────────────────
            // Base payload shared between all ad sets
            const newAdsetStatus = adsetData.isExisting ? adsetData.status : 'ACTIVE';
            // New child objects should be ready under a new paused campaign.
            // When Joel adds to an existing ad set, inherit that ad set's
            // requested status so an already-paused target cannot unexpectedly
            // begin delivery.
            const launchAdStatus = adsetData.isExisting ? (adsetData.status || 'PAUSED') : 'ACTIVE';
            const baseAdsetPayload = {
                ...adsetData,
                // A new campaign is intentionally held at the campaign level;
                // its child ad sets should be ready to deliver once the buyer
                // activates the campaign.
                status: newAdsetStatus,
                ...(campaignData.budgetType === 'CBO' && {
                    bidStrategy: campaignData.bidStrategy,
                    bidAmount: campaignData.bidAmount
                }),
                specialAdCategories: campaignData.specialAdCategories || []
            };

            // Stories placement targeting overlay — locks to Stories & Reels only
            const storiesTargeting = {
                ...adsetData.targeting,
                publisher_platforms: ['facebook', 'instagram'],
                facebook_positions: ['story'],
                instagram_positions: ['story', 'reels']
            };

            // Feed placement targeting overlay — explicitly excludes Stories/Reels so Meta
            // doesn't default to Advantage+ Placements and serve 1:1 images in Stories
            const feedTargeting = {
                ...adsetData.targeting,
                publisher_platforms: creativeData.instagramId ? ['facebook', 'instagram'] : ['facebook'],
                facebook_positions: ['feed'],
                instagram_positions: creativeData.instagramId ? ['stream'] : undefined
            };

            // Dual-placement targeting overlay — for an ad set made up entirely of
            // dual-placement creatives (Drive Feed+Stories pairs, each already
            // carrying its own per-placement image via create_creative's
            // asset_customization_rules). Locks to exactly the two placements every
            // creative here customizes for; leaving targeting at its default
            // (broad/Advantage+) would let Meta serve into placements the creative
            // doesn't cover (Marketplace, Explore, Right Hand Column, etc.) — the
            // same "wrong image in wrong placement" failure feedTargeting/
            // storiesTargeting above already exist to prevent, just for a creative
            // that spans both placements instead of only one. Mirrors
            // BulkMatchImport.jsx's dualPlacementTargeting exactly.
            const dualPlacementTargeting = {
                ...adsetData.targeting,
                publisher_platforms: ['facebook', 'instagram'],
                facebook_positions: ['feed', 'story'],
                instagram_positions: ['stream', 'story', 'reels']
            };

            // Only apply when EVERY feed-bucket ad is dual-placement — if a plain
            // single-image feed creative shares this ad set, opening it to Stories
            // too would let Meta serve that creative's square image into Stories,
            // reintroducing the exact bug feedTargeting exists to prevent for it.
            // A genuinely mixed batch (some plain feed, some dual-placement, in the
            // same non-"isMixed" bucket) falls through to today's default behavior
            // unchanged rather than guessing — Abel's actual test case (a single
            // Drive-picked pair, or several pairs together) is the clean case this
            // covers.
            const hasDualPlacementAds = feedAdsToCreate.length > 0 && feedAdsToCreate.every(ad => ad.dualPlacement);

            let fbFeedAdsetId    = adsetData.fbAdsetId; // used for feed ads (or all ads if single-format)
            let fbStoriesAdsetId = null;                // used for stories ads (mixed only)
            let feedAdsetLocalId = adsetData.id;
            let storiesAdsetLocalId = null;
            // creativeId -> { fbAdsetId, localAdsetId } — only populated in per-media mode
            // (Birch Stage's "Duplicate ad set for each media"). Each distinct creative
            // gets its own ad set, so there's no feed/stories "mixed ad set" concern here
            // the way there is for the single-ad-set mode below — a per-media ad set only
            // ever holds ads for one creative, which has exactly one format already.
            const perMediaAdsetMap = new Map();
            if (perMediaMode) {
                const distinctCreativeIds = [...new Set(launchAds.map(ad => ad.creativeId))];
                for (let m = 0; m < distinctCreativeIds.length; m++) {
                    // One browser click may create 50–100 ad sets, but it must not
                    // become a burst of writes to one Meta ad account. Serialize the
                    // queue, then pause at bounded checkpoints. Ads Manager-like
                    // tools can look instantaneous because they accept a queue first;
                    // the safe part happens while it drains.
                    if (m > 0) {
                        if (m % BULK_LAUNCH_BATCH_SIZE === 0) {
                            setProgress(prev => ({
                                ...prev,
                                status: `Cooling down after ${m} of ${distinctCreativeIds.length} ad sets to stay within Meta write limits...`,
                            }));
                            await delay(BULK_LAUNCH_BATCH_COOLDOWN_MS);
                        } else {
                            await delay(INTER_REQUEST_DELAY_MS);
                        }
                    }

                    const creativeId = distinctCreativeIds[m];
                    const creative = creativeData.creatives?.find(c => c.id === creativeId);
                    const creativeIndex = creativeData.creatives?.findIndex(c => c.id === creativeId);
                    const sampleAd = launchAds.find(ad => ad.creativeId === creativeId);
                    // Always number the label, even when the file has a real name —
                    // two separately-uploaded files can share the exact same filename
                    // (e.g. two phone exports both called "image.png"), which would
                    // otherwise produce two identically-named, hard-to-tell-apart ad
                    // sets in Ads Manager with no way to distinguish them after launch.
                    const mediaLabel = creative?.name ? `${creative.name} (${m + 1})` : `Media ${m + 1}`;
                    const targeting = sampleAd?.dualPlacement
                        ? dualPlacementTargeting
                        : sampleAd?.format === 'stories' ? storiesTargeting : feedTargeting;
                    const payload = {
                        ...baseAdsetPayload,
                        name: buildPerMediaAdsetName(adsetData.name, creative, creativeIndex >= 0 ? creativeIndex : m, perMediaNaming),
                        targeting,
                    };

                    setProgress(prev => ({ ...prev, status: `Creating ad set ${m + 1} of ${distinctCreativeIds.length} (${mediaLabel})...` }));

                    let newFbAdsetId;
                    try {
                        newFbAdsetId = await createFacebookAdSet(payload, fbCampaignId, selectedAdAccount.accountId, campaignData.budgetType);
                    } catch (err) {
                        // No ads have been created yet (Step 3 hasn't started) — the only
                        // state to reconcile is whichever ad sets already succeeded before
                        // this one failed. Abort rather than silently continuing with a
                        // media file that has nowhere for its ads to go.
                        //
                        // Name a rate-limit throttle specifically — this loop can make up
                        // to one Meta call per distinct media file (more than the existing
                        // single/mixed path's max of 2), so it's more likely than before to
                        // actually hit one. Step 3's ad loop gets a richer treatment
                        // (wait-time estimate, launchOutcome state); this is the cheaper
                        // version — naming the cause so the fix ("wait, don't retry
                        // immediately") is obvious from the message alone, since building
                        // the same rich UI for a failure this early (before any ad exists)
                        // is a bigger lift than this fix warrants right now.
                        const rateLimitNote = isRateLimitError(err)
                            ? ' This looks like a Meta rate-limit throttle — wait ~15 minutes before retrying, don\'t immediately re-launch.'
                            : '';
                        const wrapped = new Error(
                            `Failed to create ad set for "${mediaLabel}" (${m + 1} of ${distinctCreativeIds.length}): ${err.message}.`
                            + `${rateLimitNote} `
                            + `${perMediaAdsetMap.size} ad set(s) were already created on Meta before this failure — `
                            + `do not re-launch from scratch, they already exist on the account.`
                        );
                        wrapped.metaErrorCode = err.metaErrorCode;
                        wrapped.metaErrorSubcode = err.metaErrorSubcode;
                        wrapped.metaMutationStarted = Boolean(err.metaMutationStarted || perMediaAdsetMap.size > 0);
                        throw wrapped;
                    }

                    // The local mirror is part of a resumable launch's integrity,
                    // not best-effort. If Meta created the set but this fails,
                    // stop and reconcile rather than treating it as safely
                    // retryable and silently losing app-side management data.
                    const saveAdsetRes = await authFetch(`${API_URL}/facebook/adsets/save`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            ...adsetData,
                            status: newAdsetStatus,
                            // A per-media launch creates a distinct local row
                            // for each newly-created Meta ad set. Do not carry
                            // the wizard's selected/local id into every save,
                            // or the backend will return the first mirror and
                            // attach all later ads to the wrong ad set.
                            id: undefined,
                            campaignId: campaignData.id,
                            name: payload.name,
                            fbAdsetId: newFbAdsetId,
                            dailyBudget: adsetData.dailyBudget ? Number(adsetData.dailyBudget) : null,
                            lifetimeBudget: adsetData.lifetimeBudget ? Number(adsetData.lifetimeBudget) : null,
                            budgetScheduleType: adsetData.budgetScheduleType || 'DAILY',
                            endTime: adsetData.endTime || null,
                            bidAmount: adsetData.bidAmount ? Number(adsetData.bidAmount) : null
                        })
                    });
                    if (!saveAdsetRes.ok) {
                        const err = await saveAdsetRes.json().catch(() => ({}));
                        const saveError = new Error(`Meta created ad set "${payload.name}" (${newFbAdsetId}) but the local mirror failed: ${err.detail || err.message || saveAdsetRes.status}. Reconcile this ad set in Ads Manager before retrying.`);
                        saveError.metaMutationStarted = true;
                        throw saveError;
                    }
                    const savedAdset = await saveAdsetRes.json().catch(() => ({}));
                    if (!savedAdset.id) {
                        const saveError = new Error(`Meta created ad set "${payload.name}" (${newFbAdsetId}) but the local mirror returned no UUID. Reconcile this ad set in Ads Manager before retrying.`);
                        saveError.metaMutationStarted = true;
                        throw saveError;
                    }
                    perMediaAdsetMap.set(creativeId, { fbAdsetId: newFbAdsetId, localAdsetId: savedAdset.id });
                }
            } else if (!adsetData.isExisting) {
                setProgress(prev => ({ ...prev, status: 'Creating ad set on Facebook...' }));

                if (isMixed) {
                    // Feed ad set — explicit feed placements to prevent Advantage+ bleed into Stories
                    const feedPayload = { ...baseAdsetPayload, name: `${adsetData.name} - Feed`, targeting: feedTargeting };
                    fbFeedAdsetId = await createFacebookAdSet(feedPayload, fbCampaignId, selectedAdAccount.accountId, campaignData.budgetType);
                    // Stories ad set
                    setProgress(prev => ({ ...prev, status: 'Creating Stories & Reels ad set...' }));
                    const storiesPayload = {
                        ...baseAdsetPayload,
                        name: `${adsetData.name} - Stories & Reels`,
                        targeting: storiesTargeting
                    };
                    fbStoriesAdsetId = await createFacebookAdSet(storiesPayload, fbCampaignId, selectedAdAccount.accountId, campaignData.budgetType);
                    storiesAdsetLocalId = `adset_stories_${Date.now()}`;
                } else if (isAllStories) {
                    // Single ad set — stories placements only
                    const storiesPayload = { ...baseAdsetPayload, targeting: storiesTargeting };
                    fbFeedAdsetId = await createFacebookAdSet(storiesPayload, fbCampaignId, selectedAdAccount.accountId, campaignData.budgetType);
                } else if (hasDualPlacementAds) {
                    // Single ad set — placement-locked to Feed + Story so Meta's
                    // asset_customization_rules actually get exercised (see comment
                    // on dualPlacementTargeting above).
                    const dualPayload = { ...baseAdsetPayload, targeting: dualPlacementTargeting };
                    fbFeedAdsetId = await createFacebookAdSet(dualPayload, fbCampaignId, selectedAdAccount.accountId, campaignData.budgetType);
                } else {
                    // Single ad set — feed (default)
                    fbFeedAdsetId = await createFacebookAdSet(baseAdsetPayload, fbCampaignId, selectedAdAccount.accountId, campaignData.budgetType);
                }
            } else if (isMixed) {
                // Existing ad set for feed + new stories ad set
                setProgress(prev => ({ ...prev, status: 'Creating Stories & Reels ad set...' }));
                const storiesPayload = {
                    ...baseAdsetPayload,
                    name: `${adsetData.name} - Stories & Reels`,
                    targeting: storiesTargeting,
                    isExisting: false
                };
                fbStoriesAdsetId = await createFacebookAdSet(storiesPayload, fbCampaignId, selectedAdAccount.accountId, campaignData.budgetType);
                // A successful response proves the auxiliary ad set exists. A
                // timeout/5xx is marked by createFacebookAdSet itself; a normal
                // 4xx rejection must not strand this batch in reconciliation.
                auxiliaryMetaMutationStarted = true;
                storiesAdsetLocalId = `adset_stories_${Date.now()}`;
            }

            // Save feed (or sole) ad set locally — per-media mode already saved each of
            // its ad sets individually inside the loop above, nothing left to do here.
            if (!perMediaMode) {
                const adsetSaveBody = {
                    ...adsetData,
                    status: newAdsetStatus,
                    campaignId: campaignData.id,
                    fbAdsetId: fbFeedAdsetId,
                    dailyBudget: adsetData.dailyBudget ? Number(adsetData.dailyBudget) : null,
                    lifetimeBudget: adsetData.lifetimeBudget ? Number(adsetData.lifetimeBudget) : null,
                    budgetScheduleType: adsetData.budgetScheduleType || 'DAILY',
                    endTime: adsetData.endTime || null,
                    bidAmount: adsetData.bidAmount ? Number(adsetData.bidAmount) : null
                };
                try {
                    const saveAdSetRes = await authFetch(`${API_URL}/facebook/adsets/save`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(adsetSaveBody)
                    });
                    if (!saveAdSetRes.ok) {
                        const err = await saveAdSetRes.json().catch(() => ({}));
                        // Same as the campaign save above: the ad set is live on Meta,
                        // only the local row is missing.
                        throw new Error(
                            `Ad set ${fbFeedAdsetId} was created on Meta but could not be saved locally: `
                            + `${err.detail || err.message || saveAdSetRes.status}. `
                            + `Do not re-launch — it already exists on the account.`
                        );
                    }
                    const savedAdset = await saveAdSetRes.json().catch(() => ({}));
                    // Existing selections carry Meta's ID in `adsetData.id`,
                    // but `/ads/save` needs the local FacebookAdSet UUID FK.
                    // The save endpoint resolves/returns that UUID for both
                    // existing and new ad sets; retain it for every ad below.
                    feedAdsetLocalId = savedAdset.id || feedAdsetLocalId;
                } catch (err) {
                    console.error('Error saving ad set locally:', err);
                    err.metaMutationStarted = !adsetData.isExisting || auxiliaryMetaMutationStarted;
                    throw err;
                }

                // Save the Stories ad set locally before creating any Stories ads.
                // A live Meta ad set without a local row cannot be used as a valid
                // FacebookAd foreign key, so continuing here would create an
                // unreconcilable partial launch.
                if (fbStoriesAdsetId && storiesAdsetLocalId) {
                    try {
                        const saveStoriesAdSetRes = await authFetch(`${API_URL}/facebook/adsets/save`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                ...adsetSaveBody,
                                status: newAdsetStatus,
                                id: storiesAdsetLocalId,
                                name: `${adsetData.name} - Stories & Reels`,
                                fbAdsetId: fbStoriesAdsetId
                            })
                        });
                        if (!saveStoriesAdSetRes.ok) {
                            const err = await saveStoriesAdSetRes.json().catch(() => ({}));
                            throw new Error(
                                `Stories ad set ${fbStoriesAdsetId} was created on Meta but could not be saved locally: `
                                + `${err.detail || err.message || saveStoriesAdSetRes.status}. `
                                + `Do not re-launch — it already exists on the account.`
                            );
                        }
                        const savedStoriesAdset = await saveStoriesAdSetRes.json().catch(() => ({}));
                        storiesAdsetLocalId = savedStoriesAdset.id || storiesAdsetLocalId;
                    } catch (err) {
                        console.error('Could not save Stories ad set locally:', err);
                        err.metaMutationStarted = true;
                        throw err;
                    }
                }
            }

            // ── Step 3: Ads ───────────────────────────────────────────────────────
            let failedCount = 0;
            let rateLimited = false;
            let ambiguousStop = false;
            let attempted = 0;
            const outcomeErrors = [];
            const failedRows = [];   // { id, name, error } — listed by name on the summary panel
            const adsetIdByAdId = {}; // Meta ad set each ad was sent to, recorded at launch time for the summary panel
            const reportOutcome = (outcome) => postLaunchOutcome({
                outcome,
                attempted,
                created: createdIndexes.length,
                failed: failedCount,
                errors: outcomeErrors,
            });
            const createdIndexes = [];
            const createdAdIds = [];
            const createdMetaAdIds = [];
            for (let i = 0; i < launchAds.length; i++) {
                // Space out the per-ad Meta calls. Each iteration below is
                // several writes (image upload + creative + ad), so a large
                // launch must be a queue rather than a burst. The checkpoint is
                // visible in the progress label so the short wait does not read
                // like a frozen launch screen.
                if (i > 0) {
                    if (i % BULK_LAUNCH_BATCH_SIZE === 0) {
                        setProgress(prev => ({
                            ...prev,
                            status: `Cooling down after ${i} of ${launchAds.length} ads to stay within Meta write limits...`,
                        }));
                        await delay(BULK_LAUNCH_BATCH_COOLDOWN_MS);
                    } else {
                        await delay(INTER_REQUEST_DELAY_MS);
                    }
                }

                attempted = i + 1;
                const ad = launchAds[i];
                const isStoriesAd   = ad.format === 'stories';
                let adFbAdsetId, adLocalAdsetId;
                if (perMediaMode) {
                    const entry = perMediaAdsetMap.get(ad.creativeId);
                    adFbAdsetId = entry?.fbAdsetId;
                    adLocalAdsetId = entry?.localAdsetId;
                } else {
                    adFbAdsetId = isStoriesAd && fbStoriesAdsetId ? fbStoriesAdsetId : fbFeedAdsetId;
                    adLocalAdsetId = isStoriesAd && storiesAdsetLocalId ? storiesAdsetLocalId : feedAdsetLocalId;
                }
                if (adFbAdsetId) adsetIdByAdId[ad.id] = adFbAdsetId;

                if (perMediaMode && !adFbAdsetId) {
                    // Defensive only — every creativeId in adsData should have an entry
                    // from the loop above, which aborts the whole launch on any ad-set
                    // creation failure. If this still happens, fail this ad loudly
                    // rather than silently dropping it into an undefined ad set.
                    setErrors(prev => [...prev, `Skipped ${ad.name}: no ad set was created for its media.`]);
                    failedRows.push({ id: ad.id, name: ad.name, error: 'no ad set was created for its media' });
                    failedCount++;
                    continue;
                }

                setProgress({
                    current: i + 1,
                    total: launchAds.length,
                    status: `Creating ${isStoriesAd ? 'Stories' : 'Feed'} ad ${i + 1} of ${launchAds.length}...`
                });

                let metaCreatedAdId = null;
                try {
                    const specificCreative = creativeData.creatives?.find(c => c.id === ad.creativeId);
                    const isVideo = specificCreative?.mediaType === 'video';

                    const adSpecificCreativeData = {
                        ...creativeData,
                        mediaType: isVideo ? 'video' : 'image',
                        imageUrl: !isVideo ? (specificCreative?.imageUrl || specificCreative?.previewUrl) : undefined,
                        videoUrl: isVideo ? (specificCreative?.videoUrl || specificCreative?.previewUrl) : undefined,
                        imageFile: !isVideo && specificCreative ? specificCreative.file : null,
                        videoFile: isVideo && specificCreative ? specificCreative.file : null,
                        // Feed+Stories Drive pairs carry a secondary image/video URL —
                        // createCompleteAd uploads both and passes the matching
                        // asset-feed spec variant through to Meta.
                        secondaryImageUrl: !isVideo ? specificCreative?.secondaryImageUrl : undefined,
                        secondaryVideoUrl: isVideo ? specificCreative?.secondaryVideoUrl : undefined,
                        creativeName: specificCreative?.source === 'drive'
                            ? specificCreative.name
                            : creativeData.creativeName,
                        // Gated on THIS ad's own creative source, never the batch-wide
                        // isDriveManifest flag — a mixed batch (some drive, some not)
                        // would otherwise strip a non-drive ad's creativeData.* fallback
                        // just because some OTHER creative in the same batch is Drive-
                        // sourced, sending Meta a blank field the review card (which
                        // already only gates per-ad, see manifestRows above) showed as
                        // filled in. Caught in retroactive review of c254cee.
                        headlines: [specificCreative?.source === 'drive'
                            ? ad.headlineOverride
                            : (ad.headlineOverride || creativeData.headlines[ad.headlineIndex])],
                        bodies: [specificCreative?.source === 'drive'
                            ? ad.bodyOverride
                            : (ad.bodyOverride || creativeData.bodies[ad.bodyIndex])],
                        description: Object.prototype.hasOwnProperty.call(ad, 'descriptionOverride')
                            ? ad.descriptionOverride
                            : specificCreative && Object.prototype.hasOwnProperty.call(specificCreative, 'description')
                                ? specificCreative.description
                            : creativeData.description,
                        cta: Object.prototype.hasOwnProperty.call(ad, 'ctaOverride') && (specificCreative?.source === 'drive' || Boolean(ad.ctaOverride))
                            ? ad.ctaOverride
                            : (specificCreative?.cta || creativeData.cta),
                        websiteUrl: ad.websiteUrlOverride || creativeData.websiteUrl
                    };

                    if (!creativeData.pageId) {
                        throw new Error('Page ID is missing. Please go back to the Creative step and select a Facebook Page.');
                    }

                    if (isVideo) {
                        setProgress(prev => ({
                            ...prev,
                            status: `Uploading video ${i + 1} of ${launchAds.length}... (this may take a while)`
                        }));
                    }

                    const launchAdData = { ...ad, status: launchAdStatus };
                    const result = await createCompleteAd(
                        fbCampaignId,
                        { ...adsetData, fbAdsetId: adFbAdsetId },
                        adSpecificCreativeData,
                        launchAdData,
                        creativeData.pageId,
                        selectedAdAccount.accountId,
                        campaignData.budgetType,
                        // One Drive pair can produce up to four writes: 1:1 image,
                        // 9:16 image, creative, then paused ad. Pace this inner
                        // chain too — outer row pacing alone would still make a
                        // short burst at every ad boundary.
                        { betweenRequestMs: INTER_REQUEST_DELAY_MS }
                    );
                    metaCreatedAdId = result.adId;
                    if (result.adId) createdMetaAdIds.push(result.adId);

                    const saveAdRes = await authFetch(`${API_URL}/facebook/ads/save`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            id: ad.id,
                            adsetId: adLocalAdsetId,
                            name: ad.name,
                            creativeName: adSpecificCreativeData.creativeName || ad.name,
                            mediaType: isVideo ? 'video' : 'image',
                            imageUrl: adSpecificCreativeData.imageUrl,
                            secondaryImageUrl: adSpecificCreativeData.secondaryImageUrl,
                            secondaryVideoUrl: adSpecificCreativeData.secondaryVideoUrl,
                            videoUrl: adSpecificCreativeData.videoUrl,
                            videoId: result.videoId,
                            secondaryVideoId: result.secondaryVideoId,
                            thumbnailUrl: result.thumbnailUrl,
                            // Persist the exact per-ad copy used for this creative.
                            // Drive selections can carry different matched copy per
                            // image/pair; saving the global arrays here made later
                            // reads and Iterate show the first category's copy.
                            bodies: adSpecificCreativeData.bodies.filter(b => b && b.trim() !== ''),
                            headlines: adSpecificCreativeData.headlines.filter(h => h && h.trim() !== ''),
                            description: adSpecificCreativeData.description,
                            cta: adSpecificCreativeData.cta,
                            websiteUrl: adSpecificCreativeData.websiteUrl,
                            sourceType: specificCreative?.source === 'drive' ? 'drive' : null,
                            sourceCategory: specificCreative?.source === 'drive'
                                ? (specificCreative.sourcePackage || null)
                                : null,
                            status: launchAdStatus,
                            fbAdId: result.adId,
                            fbCreativeId: result.creativeId
                        })
                    });
                    if (!saveAdRes.ok) {
                        const err = await saveAdRes.json().catch(() => ({}));
                        throw new Error(
                            `Meta ad ${metaCreatedAdId} was created, but its local record failed to save: `
                            + `${err.detail || err.message || saveAdRes.status}. Do not re-launch this batch.`
                        );
                    }

                    // Only count the ad as fully created after both Meta and the
                    // local mirror have succeeded. This prevents a local-save
                    // failure from looking like a completed row and discourages
                    // blind relaunches that would duplicate the live Meta ad.
                    createdIndexes.push(i);
                    createdAdIds.push(ad.id);

                } catch (error) {
                    console.error(`Error creating ad ${ad.name}:`, error);
                    setErrors(prev => [...prev, `Failed to create ${ad.name}: ${error.message}`]);
                    outcomeErrors.push(`${ad.name}: ${error.message}`);
                    failedRows.push({ id: ad.id, name: ad.name, error: error.message });
                    failedCount++;

                    // A Meta ad exists but the local mirror failed. Stop the
                    // queue and label the row as created-but-unreconciled;
                    // continuing would create more live objects while the first
                    // one is not reconciled, and a blind retry could duplicate it.
                    if (metaCreatedAdId) {
                        persistReconciliationBlock(error.message, [...createdAdIds, ad.id], auxiliaryMetaMutationStarted, [...createdMetaAdIds, metaCreatedAdId]);
                        setLaunchOutcome({ total: launchAds.length, createdIndexes: [...createdIndexes], createdAdIds: [...createdAdIds], createdButUnmirroredAdIds: [ad.id], unmirroredMetaAdIds: { [ad.id]: metaCreatedAdId }, adsetIdByAdId: { ...adsetIdByAdId }, attemptedAdIds: launchAds.slice(0, i + 1).map(item => item.id), stoppedAtIndex: i, failedRows: [...failedRows] });
                        break;
                    }

                    // Meta throttled the account. Stop now rather than grinding
                    // the remaining ads into a wall of identical errors — every
                    // further attempt is guaranteed to fail and only pushes the
                    // account deeper into the limit.
                    const adMetaMutationStarted = Boolean(error.metaMutationStarted);
                    if (isRateLimitError(error) && !adMetaMutationStarted) {
                        rateLimited = true;
                        setLaunchOutcome({ total: launchAds.length, createdIndexes: [...createdIndexes], createdAdIds: [...createdAdIds], attemptedAdIds: launchAds.slice(0, i + 1).map(item => item.id), stoppedAtIndex: i, failedRows: [...failedRows] });

                        // Read the wait estimate NOW, not from the pre-flight
                        // check. That reading was taken before the batch started
                        // and describes a different moment — presenting it as the
                        // estimate for the throttle that just happened would be a
                        // number the user plans a retry around. If this read
                        // fails (likely, the account is throttled), it resolves
                        // to unavailable and the message falls back to generic
                        // wording rather than inventing a figure.
                        let regainSeconds = null;
                        try {
                            const fresh = await getRateLimitUsage(selectedAdAccount?.accountId);
                            setRateLimitUsage(fresh);
                            regainSeconds = fresh?.usage?.estimated_time_to_regain_access ?? null;
                        } catch (usageErr) {
                            console.warn('Post-throttle usage read failed:', usageErr);
                        }

                        setErrors(prev => [...prev, rateLimitStopMessage({
                            created: createdIndexes.length,
                            total: launchAds.length,
                            attempted,
                            regainSeconds,
                            notAttemptedNames: launchAds.slice(i + 1).map(a => a.name).filter(Boolean),
                        })]);
                        break;
                    }
                    if (adMetaMutationStarted) {
                        ambiguousStop = true;
                        if (isRateLimitError(error)) rateLimited = true;
                        persistReconciliationBlock(error.message, [...createdAdIds, ad.id], auxiliaryMetaMutationStarted, [...createdMetaAdIds, metaCreatedAdId]);
                        setLaunchOutcome({ total: launchAds.length, createdIndexes: [...createdIndexes], createdAdIds: [...createdAdIds], uncertainAdIds: [ad.id], adsetIdByAdId: { ...adsetIdByAdId }, attemptedAdIds: launchAds.slice(0, i + 1).map(item => item.id), stoppedAtIndex: i, failedRows: [...failedRows] });
                        setErrors(prev => [...prev, `Meta may have created part of this ad. Reconcile ad ${ad.name} in Ads Manager before retrying.`]);
                        break;
                    }
                }
            }

            if (rateLimited || ambiguousStop) {
                reportOutcome(rateLimited ? 'rate_limited' : 'ambiguous');
                if (createdAdIds.length > 0 || auxiliaryMetaMutationStarted || !campaignData.isExisting || !adsetData.isExisting) {
                    persistReconciliationBlock('This batch stopped after one or more Meta objects were created. Reconcile the created rows and ad sets before starting another batch.', createdAdIds, auxiliaryMetaMutationStarted, createdMetaAdIds);
                }
                // Don't advance — the batch is incomplete by definition and Joel
                // needs to see how far it got before deciding what to re-run.
                setProgress({ current: attempted, total: launchAds.length, status: `Stopped — ${createdIndexes.length} of ${launchAds.length} ads created` });
                setLoading(false);
                launchInFlightRef.current = false;
                removeActiveLaunch(reconciliationLaunchId);
            } else if (failedCount === 0) {
                // All ads created — auto-advance after brief success display
                reportOutcome('success');
                clearSuccessfulLaunchIntent();
                const adSetTargets = perMediaMode
                    ? [...perMediaAdsetMap.entries()].map(([creativeId, value], index) => {
                        const creative = creativeData.creatives?.find(item => item.id === creativeId);
                        const creativeIndex = creativeData.creatives?.findIndex(item => item.id === creativeId);
                        return {
                            id: value.fbAdsetId,
                            name: buildPerMediaAdsetName(adsetData.name, creative, creativeIndex >= 0 ? creativeIndex : index, perMediaNaming),
                        };
                    })
                    : isMixed
                        ? [
                            { id: fbFeedAdsetId, name: adsetData.isExisting ? adsetData.name : `${adsetData.name} - Feed` },
                            { id: fbStoriesAdsetId, name: `${adsetData.name} - Stories & Reels` },
                        ]
                        : [{ id: fbFeedAdsetId, name: adsetData.name }];
                setLaunchReceipt({
                    createdAdCount: launchAds.length,
                    createdAds: launchAds.map((ad, index) => ({
                        id: createdMetaAdIds[index] || null,
                        name: ad.name || `Ad ${index + 1}`,
                        placement: ad.dualPlacement
                            ? 'Feed + Stories creative pair'
                            : ad.format === 'stories'
                                ? 'Stories & Reels creative'
                                : 'Feed creative',
                    })),
                    createdAdSetCount: adSetTargets.length,
                    accountId: selectedAdAccount?.accountId || selectedAdAccount?.id || null,
                    accountName: selectedAdAccount?.name || null,
                    campaignName: campaignData?.name || null,
                    campaignId: fbCampaignId || null,
                    pageName: creativeData?.pageName || null,
                    pageId: creativeData?.pageId || null,
                    destinationUrl: creativeData?.websiteUrl || null,
                    adsetName: adsetData?.name || null,
                    adSetTargets,
                    usedExistingCampaign: Boolean(campaignData?.isExisting),
                    usedExistingAdSet: Boolean(adsetData?.isExisting),
                    createdAt: new Date().toISOString(),
                });
                setProgress({ current: launchAds.length, total: launchAds.length, status: 'Complete!' });
                launchInFlightRef.current = false;
                removeActiveLaunch(reconciliationLaunchId);
                setTimeout(() => { onNext(); }, 1500);
            } else {
                reportOutcome(createdIndexes.length > 0 ? 'partial' : 'failed');
                // The loop ran to the end with some rows failing cleanly: show the same created/failed summary the
                // stop paths show, so the failed ads are listed by name instead of only as raw error lines.
                setLaunchOutcome({ total: launchAds.length, createdIndexes: [...createdIndexes], createdAdIds: [...createdAdIds], attemptedAdIds: launchAds.map(item => item.id), failedRows: [...failedRows] });
                if (createdAdIds.length > 0 || auxiliaryMetaMutationStarted || !campaignData.isExisting || !adsetData.isExisting) {
                    persistReconciliationBlock('This batch partially completed. Reconcile the created rows and ad sets before starting another batch.', createdAdIds, auxiliaryMetaMutationStarted, createdMetaAdIds);
                }
                // Partial failure — stay on screen so Joel can see what failed
                setProgress({ current: createdIndexes.length, total: launchAds.length, status: `${createdIndexes.length} of ${launchAds.length} ads created` });
                setLoading(false);
                launchInFlightRef.current = false;
                removeActiveLaunch(reconciliationLaunchId);
            }

        } catch (error) {
            console.error('Error in bulk ad creation:', error);
            // A toast alone auto-dismisses after a few seconds. For campaign/ad-set
            // creation failures — which can mean "N ad sets already exist on Meta,
            // don't re-launch from scratch" (the per-media loop above especially) —
            // that's the weakest treatment in this file for the message most likely
            // to cause real damage if missed: a buyer multitasking through an 8-20
            // ad batch clicks Create again and duplicates ad sets/spend. Route into
            // the same persistent red panel every other partial-failure path here
            // already uses, not just a toast. Caught in pre-push review.
            showError(`Error: ${error.message}`);
            postLaunchOutcome({ outcome: 'failed', attempted: 0, created: 0, failed: 0, errors: [String(error.message || error)] });
            if (error.metaMutationStarted || auxiliaryMetaMutationStarted || !campaignData.isExisting || !adsetData.isExisting) {
                const untrackedAuxiliaryMutation = Boolean(error.metaMutationStarted && adsetData.isExisting && isMixed);
                persistReconciliationBlock(error.message, [], auxiliaryMetaMutationStarted || untrackedAuxiliaryMutation);
            }
            setErrors(prev => [...prev, error.message]);
            setLoading(false);
            launchInFlightRef.current = false;
            removeActiveLaunch(reconciliationLaunchId);
        }
    };

    // Browser tabs share Meta credentials and Meta rate limits are not isolated
    // enough to safely burst separate launches from different accounts at once.
    // Use one global native cross-tab lock while this tab owns the sequential
    // Meta write chain; Abel can prepare another launch, but its final submit
    // waits until the current launch releases the lock.
    const handleSubmit = async () => {
        if (typeof navigator !== 'undefined' && navigator.locks?.request) {
            return navigator.locks.request('adbuilder-meta-launch-global', { ifAvailable: true }, async (lock) => {
                if (!lock) {
                    showWarning('Another launch is already sending ads to Meta. This launch is ready, but wait for the current launch to finish before submitting it.');
                    return null;
                }
                return executeLaunch();
            });
        }
        return executeLaunch();
    };

    return (
        <div>
            <h2 className="text-2xl font-bold mb-2">{isDriveManifest ? (driveManifestCreatesSeparateAdsets ? 'Review bulk ad sets' : 'Review bulk ads') : 'Review & Launch Ads'}</h2>
            {isDriveManifest && (
                <div className="mb-5 rounded-xl border border-blue-200 bg-blue-50 p-4">
                    <div className="mb-2 text-sm font-semibold text-blue-900">Campaign-wide destination URL</div>
                    <p className="mb-3 text-xs text-blue-800">One RedTrack or landing-page URL applies to every ad. RedTrack sub-tracking macros (like {'{{ad.id}}'}) still differentiate each ad without creating row-level URL overrides.</p>
                    <div className="flex flex-col gap-2 sm:flex-row">
                        <input type="url" value={campaignWideUrl || creativeData.websiteUrl || ''} onChange={(event) => setCampaignWideUrl(normalizeDestinationUrl(event.target.value))} placeholder="https://tracking.example.com/..." className="min-w-0 flex-1 rounded-lg border border-blue-300 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:ring-2 focus:ring-blue-200" />
                        <button type="button" onClick={applyCampaignWideUrl} className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-800">Update launch URL</button>
                    </div>
                    <p className="mt-2 text-[11px] text-blue-700">Applies to all {adsData.length} ad{adsData.length === 1 ? '' : 's'} in this launch.</p>
                </div>
            )}
            {reconciliationPendingRecords.length > 0 && (
                <div className="mb-5 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                    <strong>This ad account has an unresolved launch.</strong> Reconcile it before creating new ads.
                    <div className="mt-1 text-xs">Affected rows: {reconciliationPendingSummary}</div>
                    {reconciliationAmbiguousRecords.length > 1 && (
                        <div className="mt-2 text-xs">
                            <div className="font-semibold">{reconciliationAmbiguousRecords.length} launches are locked on this ad account. Check each one in Ads Manager, then unlock the ones you've reconciled. Once only one is left, this screen shows how to finish it.</div>
                            <ul className="mt-2 space-y-1.5">
                                {reconciliationAmbiguousRecords.map(record => (
                                    <li key={record.scope} className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-200 bg-white/60 px-2 py-1.5">
                                        <span>{(record.readyAdNumbers || []).map(num => `AD ${num}`).join(', ') || 'Unknown ads'} · campaign {record.campaignId || 'new or unknown'} · ad set {record.adsetId || 'new or unknown'} · {formatLockTime(record.recordedAt)}{record.createdMetaIds?.length ? ` · Meta ad IDs ${record.createdMetaIds.join(', ')}` : ''}
                                            {/^\d+$/.test(String(record.campaignId || '')) && liveCheckAccountId && <> · <a className="font-semibold underline" target="_blank" rel="noreferrer" href={`https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${String(liveCheckAccountId).replace(/^act_/, '')}&selected_campaign_ids=${record.campaignId}`}>Open in Ads Manager</a></>}
                                        </span>
                                        {record.scope === reconciliationScope
                                            ? <span className="font-semibold">This tab's launch: unlock the others first, then finish it from the bottom of this screen</span>
                                            : <button type="button" onClick={() => openReleaseConfirm(record)} className="rounded border border-amber-400 bg-white px-2 py-1 font-semibold text-amber-900 hover:bg-amber-100">Reconciled — unlock</button>}
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}
                </div>
            )}
            {reconciliationStorageUnavailable && (
                <div role="alert" className="mb-5 rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-900">
                    <strong>Browser storage is unavailable.</strong> This launch is locked for safety because the app cannot record reconciliation state. Re-enable site storage, then reload before trying again.
                </div>
            )}
            <p className="text-gray-600 mb-6">
                {isDriveManifest
                    ? `Review the selected creatives below. Each row becomes one ${adsetData.isExisting ? '' : 'active '}ad beneath the ${campaignData.isExisting ? 'selected existing' : 'new paused'} campaign in ${driveReviewDestination}. Use the compact creative table to inspect and organize the launch without reviewing a wall of full-size ad previews.`
                    : 'The app has automatically generated one ad for every combination of your images, headlines, and body copy. Each row below is one ad that will be created on Facebook.'}
            </p>
            {liveCheckApplicable && (
                <div className={`mb-5 rounded-lg border px-4 py-3 text-sm ${liveStatusRefresh.error ? 'border-red-300 bg-red-50 text-red-900' : 'border-amber-300 bg-amber-50 text-amber-900'}`}>
                    {liveStatusRefresh.error ? (
                        <div>
                            <strong>Live status check failed.</strong> {liveStatusRefresh.error} {liveStatusRefresh.hardBlock ? 'Go back and choose an available object.' : 'Launch is on hold until you retry or confirm you checked Ads Manager.'}
                            <div className="mt-2 flex flex-wrap items-center gap-3">
                                <button type="button" onClick={() => setLiveStatusRetryNonce(n => n + 1)} className="rounded border border-red-400 bg-white px-2 py-1 text-xs font-semibold text-red-800 hover:bg-red-100">Retry check</button>
                                {!liveStatusRefresh.hardBlock && (
                                    <label className="flex items-center gap-1.5 text-xs font-medium">
                                        <input type="checkbox" checked={liveStatusAcknowledged} onChange={(e) => setLiveStatusAcknowledged(e.target.checked)} />
                                        I checked the campaign and ad set status in Ads Manager
                                    </label>
                                )}
                                <a className="font-semibold underline" target="_blank" rel="noreferrer" href={`https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${String(liveCheckAccountId).replace(/^act_/, '')}&selected_campaign_ids=${liveCheckCampaignId}`}>Open Ads Manager</a>
                            </div>
                        </div>
                    ) : liveStatusRefresh.completedAt ? (
                        <span className="flex flex-wrap items-center gap-x-3 gap-y-1"><strong>Latest Meta status</strong> (checked {formatCheckedAge(liveStatusRefresh.completedAt, liveClock)}): campaign {campaignData.status || 'unknown'}{campaignData.effectiveStatus && campaignData.effectiveStatus !== campaignData.status ? ` (effective ${campaignData.effectiveStatus})` : ''}{adsetData.isExisting ? ` · ad set ${adsetData.status || 'unknown'}${adsetData.effectiveStatus && adsetData.effectiveStatus !== adsetData.status ? ` (effective ${adsetData.effectiveStatus})` : ''}` : ' · new ad sets will be created ACTIVE'} <button type="button" className="font-semibold underline" onClick={() => setLiveStatusRetryNonce(n => n + 1)}>Refresh</button><a className="font-semibold underline" target="_blank" rel="noreferrer" href={`https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${String(liveCheckAccountId).replace(/^act_/, '')}&selected_campaign_ids=${liveCheckCampaignId}`}>Open Ads Manager</a></span>
                    ) : (
                        <span className="inline-flex items-center gap-2"><Loader size={14} className="animate-spin" /> Checking the latest campaign{adsetData.isExisting ? ' and ad set' : ''} status in Meta… Launch is on hold until this finishes.</span>
                    )}
                </div>
            )}
            {/* Summary */}
            <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 mb-6">
                <h3 className="font-semibold text-blue-900 mb-2">Summary</h3>
                <div className="text-sm text-blue-800 space-y-1">
                    <div className="rounded-md border border-blue-200 bg-white/70 px-3 py-2 text-blue-950">
                        <strong>Meta will create {activeAds.length} {adsetData.isExisting ? '' : 'active '}ad{activeAds.length !== 1 ? 's' : ''} beneath the {campaignData.isExisting ? 'selected existing' : 'new paused'} campaign</strong>
                        {perMediaModeActive
                            ? ` across ${new Set(activeAds.map(ad => ad.creativeId)).size} new ad set${new Set(activeAds.map(ad => ad.creativeId)).size !== 1 ? 's' : ''}.`
                            : adsetData.isExisting
                                ? ' in the selected existing ad set.'
                                : isMixedFormat && !driveManifestHasDualPlacement
                                    ? ' across 2 new ad sets (Feed and Stories/Reels).'
                                    : ' in 1 new ad set.'}
                        {campaignData.isExisting
                            ? <span className="ml-1 text-blue-800">Existing campaign — {adsetData.isExisting ? `ads take the ad set's status (${adsetData.status || 'PAUSED'}) and deliver only if the campaign is also active.` : (scheduledStartAt ? `new ad sets and ads are created ACTIVE but scheduled to start ${formatScheduledStart(scheduledStartAt)}, so they will not deliver before then.` : 'new ad sets and ads are created ACTIVE and will deliver as soon as the campaign is active. Check the campaign status in Ads Manager.')}</span>
                            : <span className="ml-1 text-blue-800">The new campaign is created paused, so delivery will not begin until you activate it.{scheduledStartAt ? ` The ad sets are scheduled to start ${formatScheduledStart(scheduledStartAt)}, so after you activate the campaign they still will not spend before then.` : ''}</span>}
                    </div>
                    <div><strong>Campaign:</strong> {campaignData.name}</div>
                    {campaignData.budgetType === 'CBO' && (
                        <div><strong>Campaign Budget:</strong> {campaignData.budgetScheduleType === 'LIFETIME'
                            ? `$${Number(campaignData.lifetimeBudget).toFixed(2)} total (lifetime)`
                            : `$${Number(campaignData.dailyBudget).toFixed(2)} / day`}
                        </div>
                    )}
                    <div><strong>Ad Set:</strong> {adsetData.name}</div>
                    {adsetData.isExisting && (
                        <div><strong>Ad Set Budget:</strong> {Number(adsetData.dailyBudget) > 0
                            ? `$${Number(adsetData.dailyBudget).toFixed(2)} / day`
                            : Number(adsetData.lifetimeBudget) > 0
                                ? `$${Number(adsetData.lifetimeBudget).toFixed(2)} total (lifetime)`
                                : (campaignData.budgetType === 'CBO' ? 'Using campaign budget (CBO) — set in Ads Manager' : 'Unavailable — verify in Ads Manager')}</div>
                    )}
                    {campaignData.isExisting && (
                        <div className={`mt-2 rounded border px-3 py-2 text-xs font-medium ${liveStatusUnverified ? 'border-amber-300 bg-amber-50 text-amber-900' : liveDeliveryState === 'SCHEDULED' ? 'border-blue-300 bg-blue-50 text-blue-900' : liveDeliveryState === 'LIVE' ? 'border-red-300 bg-red-50 text-red-900' : 'border-gray-300 bg-gray-50 text-gray-700'}`}>
                            <strong>Delivery:</strong> campaign {liveStatusUnverified ? 'unverified' : (campaignData.status || 'unknown')}{campaignData.effectiveStatus && campaignData.effectiveStatus !== campaignData.status ? ` (effective ${campaignData.effectiveStatus})` : ''}{adsetData.isExisting ? ` · ad set ${liveStatusUnverified ? 'unverified' : (adsetData.status || 'unknown')}${adsetData.effectiveStatus && adsetData.effectiveStatus !== adsetData.status ? ` (effective ${adsetData.effectiveStatus})` : ''}` : ''} · ads will be {liveDeliveryState === 'unverified' ? 'status unverified' : liveDeliveryState === 'unknown' ? 'status unclear — check Ads Manager' : liveDeliveryState}.
                            {liveDeliveryState === 'unverified' || liveDeliveryState === 'unknown' ? ' Verify in Ads Manager before launching.' : liveDeliveryState === 'SCHEDULED' ? ` Ads are ACTIVE but scheduled: nothing spends before ${formatScheduledStart(scheduledStartAt)}, then they start delivering.` : liveDeliveryState === 'LIVE' ? `${startTimeAlreadyPassed ? ' The start time that was set has already passed, so Meta will start these right away.' : ''} These ads may start spending immediately.` : ` These ads will not spend until ${campaignData.status === 'PAUSED' && adsetData.isExisting && adsetData.status === 'PAUSED' ? 'the campaign and ad set are' : campaignData.status === 'PAUSED' ? 'the campaign is' : 'the ad set is'} turned on.`}
                        </div>
                    )}
                    {campaignData.budgetType === 'ABO' && !adsetData.isExisting && (
                        <div><strong>Ad Set Budget:</strong> {adsetData.budgetScheduleType === 'LIFETIME'
                            ? `$${Number(adsetData.lifetimeBudget).toFixed(2)} total (lifetime)`
                            : `$${Number(adsetData.dailyBudget).toFixed(2)} / day`}
                        </div>
                    )}
                    <div><strong>Creative Name:</strong> {creativeData.creativeName}</div>
                    <div>
                        <strong>Media:</strong>{' '}
                        {(() => {
                            if (isDriveManifest) return driveReviewInventory || '0 creatives';
                            const images = creativeData.creatives?.filter(c => c.mediaType !== 'video').length || 0;
                            const videos = creativeData.creatives?.filter(c => c.mediaType === 'video').length || 0;
                            const parts = [];
                            if (images > 0) parts.push(`${images} image${images !== 1 ? 's' : ''}`);
                            if (videos > 0) parts.push(`${videos} video${videos !== 1 ? 's' : ''}`);
                            return parts.join(', ') || '0 files';
                        })()}
                    </div>
                    <div><strong>{isDriveManifest ? (driveManifestCreatesSeparateAdsets ? 'Selected creatives / new ad sets' : 'Selected creatives / ads') : 'Total Ads to Create'}:</strong> {`${activeAds.length} / ${adsData.length}`} ({(() => {
                        const hasPerCreativeCopy = creativeData.creatives?.some(c => c.headline || c.body);
                        if (hasPerCreativeCopy) return 'per-ad copy assignments';
                        const images = creativeData.creatives?.filter(c => c.mediaType !== 'video').length || 0;
                        const videos = creativeData.creatives?.filter(c => c.mediaType === 'video').length || 0;
                        const media = images + videos;
                        const headlines = creativeData.headlines?.filter(h => h && h.trim()).length || 0;
                        const bodies = creativeData.bodies?.filter(b => b && b.trim()).length || 0;
                        return `${media} media × ${headlines} headline${headlines !== 1 ? 's' : ''} × ${bodies} body`;
                    })()})</div>
                    {excludedAdIds.size > 0 && (
                        <div><strong>Excluded:</strong> {excludedAdIds.size} ad{excludedAdIds.size !== 1 ? 's' : ''} removed from this batch</div>
                    )}
                    {adsetData.isExisting && batchHasDualPlacement && (
                        <div className={`mt-2 rounded px-2 py-1.5 text-xs font-medium ${existingPlacementStatus === 'unverified' ? 'bg-amber-100 text-amber-900' : 'bg-emerald-100 text-emerald-800'}`}>
                            {existingPlacementStatus === 'unverified'
                                ? 'Placement contract not verified — launch is blocked. Go back and choose a different, placement-compatible existing ad set (or create a new one) for these paired creatives.'
                                : existingPlacementStatus === 'verified-facebook-only'
                                    ? 'Placement verified: Facebook Feed + Stories only. Instagram is not enabled on this existing ad set.'
                                    : 'Placement verified: Facebook Feed + Stories and Instagram Stream, Stories, and Reels.'}
                        </div>
                    )}
                    {/* Per-media mode creates its OWN ad-set breakdown below — the
                        feed/stories "2 ad sets" banner describes a model that isn't
                        actually in use here (per-media can create many more than 2,
                        each already correctly feed/stories/dual-targeted per its own
                        creative), and its ABO "×2" math would be flatly wrong once
                        the real multiplier is N media files, not 2. Gating these away
                        instead of just leaving them to render alongside the per-media
                        banner avoids showing two contradictory ad-set-count stories on
                        the same screen. Caught in pre-push review. */}
                    {isMixedFormat && !perMediaModeActive && (
                        <div className="mt-2 pt-2 border-t border-blue-200 space-y-0.5">
                            <div className="font-semibold text-blue-800">🗂 2 ad sets will be used:</div>
                            {adsetData.isExisting ? (
                                <>
                                    <div className="ml-2">• <strong>{feedAds.length} Feed ad{feedAds.length !== 1 ? 's' : ''}</strong> (1:1) → <em>{adsetData.name}</em> <span className="text-blue-600">(existing)</span></div>
                                    <div className="ml-2">• <strong>{storiesAds.length} Stories & Reels ad{storiesAds.length !== 1 ? 's' : ''}</strong> (9:16) → <em>{adsetData.name} - Stories & Reels</em> <span className="text-blue-600">(new)</span></div>
                                </>
                            ) : (
                                <>
                                    <div className="ml-2">• <strong>{feedAds.length} Feed ad{feedAds.length !== 1 ? 's' : ''}</strong> (1:1) → <em>{adsetData.name} - Feed</em></div>
                                    <div className="ml-2">• <strong>{storiesAds.length} Stories & Reels ad{storiesAds.length !== 1 ? 's' : ''}</strong> (9:16) → <em>{adsetData.name} - Stories & Reels</em></div>
                                </>
                            )}
                        </div>
                    )}
                    {isMixedFormat && !perMediaModeActive && campaignData.budgetType === 'ABO' && (
                        <div className="mt-2 pt-2 border-t border-blue-200 text-sm font-medium text-amber-700">
                            ⚠️ ABO: each ad set gets its own budget —{' '}
                            {adsetData.budgetScheduleType === 'LIFETIME'
                                ? `total lifetime spend will be $${(Number(adsetData.lifetimeBudget || 0) * 2).toFixed(2)}`
                                : `total daily spend will be $${(Number(adsetData.dailyBudget || 0) * 2).toFixed(2)}/day`
                            }.
                        </div>
                    )}
                    {allStoriesFormat && !perMediaModeActive && (
                        <div className={`mt-1 font-medium ${existingStoriesStatus === 'unverified' ? 'text-amber-700' : 'text-blue-700'}`}>📱 All creatives are 9:16 — {existingStoriesStatus === 'unverified' ? 'placement contract not verified — launch is blocked. Go back and choose a Stories/Reels-compatible existing ad set (or create a new one).' : existingStoriesStatus === 'verified-facebook-only' ? 'existing ad set targets Facebook Stories only' : 'ad set will target Stories & Reels only'}</div>
                    )}
                    {perMediaModeActive && (() => {
                        // Same "state the literal computed outcome in one sentence" pattern
                        // as Birch's Stage build card ("Creates N ads in M ad sets") — the
                        // most portable single detail from that competitor capture.
                        const distinctMediaCount = new Set(activeAds.map(ad => ad.creativeId)).size;
                        return (
                            <div className="mt-2 pt-2 border-t border-blue-200 text-sm space-y-1">
                                <div className="font-semibold text-blue-800">
                                    🗂 Creates {activeAds.length} active ad{activeAds.length !== 1 ? 's' : ''} in {distinctMediaCount} new ad set{distinctMediaCount !== 1 ? 's' : ''} — one ad set per media file
                                </div>
                                {isMixedFormat && (
                                    <div className="text-blue-700">Each ad set targets Feed (1:1) or Stories & Reels (9:16) based on that file's own format.</div>
                                )}
                                {campaignData.budgetType === 'ABO' && (
                                    <div className="font-medium text-amber-700">
                                        ⚠️ ABO: EVERY one of these {distinctMediaCount} ad sets gets its own full budget —{' '}
                                        {adsetData.budgetScheduleType === 'LIFETIME'
                                            ? `total lifetime spend will be $${(Number(adsetData.lifetimeBudget || 0) * distinctMediaCount).toFixed(2)}`
                                            : `total daily spend will be $${(Number(adsetData.dailyBudget || 0) * distinctMediaCount).toFixed(2)}/day`
                                        } — not $
                                        {adsetData.budgetScheduleType === 'LIFETIME'
                                            ? Number(adsetData.lifetimeBudget || 0).toFixed(2)
                                            : Number(adsetData.dailyBudget || 0).toFixed(2)
                                        }.
                                    </div>
                                )}
                            </div>
                        );
                    })()}
                </div>
            </div>

            {/* Ad naming pattern — previously only settable by hand-editing the
                adNamingPattern localStorage key, no in-app control at all. Changing
                it here does NOT retroactively touch the ads already listed below
                (that would silently wipe manual renames/exclusions) — the button
                applies it to the current batch on purpose. The banner below is what
                makes that two-step model visible instead of silent: without it,
                Joel could edit the field, see no change in the grid, and assume
                either "broken" or "already applied" — and launch on stale names
                either way (pre-push review, joel-perspective: P1). */}
            <div className="bg-gray-50 border border-gray-200 rounded-lg p-4 mb-6">
                <label className="block text-sm font-semibold text-gray-700 mb-2">
                    Ad Naming Pattern
                </label>
                <NamingTemplateField
                    value={adNamingPattern}
                    onManualChange={handleAdNamingPatternChange}
                    placeholder="{wave_code}-{niche_code}-{seq:02}-{concept}-{media}-{ratio}"
                    tokens={adNamingTokens}
                    scope="ad"
                    preset={naming.preset}
                    template={adNamingPattern}
                    patternMode
                    onOpenNaming={() => setNamingOpen(true)}
                />
                {adNamingPattern !== lastAppliedNamingPattern && adsData.length > 0 ? (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2">
                        <span className="text-xs font-medium text-amber-800">
                            Pattern changed — the {adsData.length} ad{adsData.length !== 1 ? 's' : ''} below still use the previous one.
                        </span>
                        <button
                            type="button"
                            onClick={applyNamingPatternToCurrentAds}
                            className="px-3 py-1.5 bg-gray-900 text-white rounded-lg text-xs font-semibold hover:bg-black"
                        >
                            Rename {adsData.length} ad{adsData.length !== 1 ? 's' : ''} now
                        </button>
                    </div>
                ) : (
                    <div className="mt-2 flex items-center gap-3">
                        <button
                            type="button"
                            onClick={applyNamingPatternToCurrentAds}
                            disabled={adsData.length === 0}
                            className="text-xs font-semibold text-amber-700 hover:text-amber-900 disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                            Re-apply this pattern to the current {adsData.length} ad{adsData.length !== 1 ? 's' : ''}
                        </button>
                        <span className="text-xs text-gray-500">New ads generated after a Back/Next use it automatically.</span>
                    </div>
                )}
            </div>
            <NamingSettingsDrawer open={namingOpen} onClose={() => setNamingOpen(false)} accountName={selectedAdAccount?.name} preset={naming.preset} setPreset={naming.setPreset} onSave={naming.savePreset} saving={naming.saving} loading={naming.loading} legacySuggestions={naming.legacySuggestions} />

            {!loading ? (
                <>
                    {isDriveManifest ? (
                        <div className="mb-5">
                            <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                                <div className="rounded-lg border border-gray-200 bg-white px-3 py-2.5">
                                    <div className="text-[11px] font-semibold   text-gray-500">{driveManifestCreatesSeparateAdsets ? 'Selected new ad sets' : 'Selected ads'}</div>
                                    <div className="mt-0.5 text-xl font-bold text-gray-900">{driveManifestCreatesSeparateAdsets ? new Set(activeAds.map(ad => ad.creativeId)).size : activeAds.length} <span className="text-sm font-medium text-gray-500">/ {driveManifestCreatesSeparateAdsets ? new Set(adsData.map(ad => ad.creativeId)).size : adsData.length}</span></div>
                                </div>
                                <div className="rounded-lg border border-gray-200 bg-white px-3 py-2.5">
                                    <div className="text-[11px] font-semibold   text-gray-500">Placement inventory</div>
                                    <div className="mt-0.5 text-xl font-bold text-gray-900">{driveReviewInventory || '—'}</div>
                                </div>
                                <div className="rounded-lg border border-gray-200 bg-white px-3 py-2.5">
                                    <div className="text-[11px] font-semibold   text-gray-500">Copy ready</div>
                                    <div className={`mt-0.5 text-xl font-bold ${manifestReadyCount === activeAds.length ? 'text-emerald-700' : 'text-amber-700'}`}>{manifestReadyCount} / {activeAds.length}</div>
                                </div>
                                <div className="rounded-lg border border-gray-200 bg-white px-3 py-2.5">
                                    <div className="text-[11px] font-semibold   text-gray-500">Facebook page</div>
                                    <div className="mt-1 truncate text-sm font-semibold text-gray-900">{creativeData.pageName || 'Page not confirmed'}</div>
                                    <div className={`mt-0.5 truncate text-[11px] ${creativeData.instagramId ? 'text-emerald-700' : 'text-amber-700'}`}>
                                        Instagram: {creativeData.instagramId ? `linked (${creativeData.instagramId})` : 'not linked'}
                                    </div>
                                    <div className="text-[11px] text-gray-500">{manifestPlacementSummary}</div>
                                </div>
                            </div>

                                <section className="overflow-hidden rounded-xl border border-gray-200 bg-white">
                                    <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 p-3">
                                        <input
                                            value={manifestSearch}
                                            onChange={(event) => setManifestSearch(event.target.value)}
                                            placeholder="Search category, creative, ad set, or copy"
                                            className="min-w-[210px] flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-gray-900 focus:ring-2 focus:ring-gray-200"
                                        />
                                        <select
                                            value={manifestCategory}
                                            onChange={(event) => setManifestCategory(event.target.value)}
                                            className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:border-gray-900 focus:ring-2 focus:ring-gray-200"
                                        >
                                            <option value="all">All categories</option>
                                            {manifestCategories.map(category => <option key={category} value={category}>{category}</option>)}
                                        </select>
                                        <button type="button" onClick={() => setVisibleManifestSelection(true)} className="rounded-lg border border-gray-300 px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50">
                                            Include {visibleManifestRows.length} visible
                                        </button>
                                        <button type="button" onClick={() => setVisibleManifestSelection(false)} className="rounded-lg border border-gray-300 px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50">
                                            Exclude {visibleManifestRows.length} visible
                                        </button>
                                    </div>
                                    <div className="hidden grid-cols-[28px_minmax(220px,1.7fr)_minmax(100px,.8fr)_96px_80px] gap-3 bg-gray-50 px-4 py-2.5 text-[10px] font-semibold   text-gray-500 md:grid">
                                        <span />
                                        <span>Ad set / creative</span>
                                        <span>Category</span>
                                        <span>Copy</span>
                                        <span className="text-right">Details</span>
                                    </div>
                                    <div className="max-h-[680px] overflow-y-auto">
                                        {visibleManifestRows.length === 0 ? (
                                            <p className="px-4 py-10 text-center text-sm text-gray-500">No ad pairs match those filters.</p>
                                        ) : visibleManifestRows.map(row => {
                                            const selected = row.ad.id === selectedManifestRow?.ad.id;
                                            const included = !manifestExcludedAdIds.has(row.ad.id) && !protectedReconciliationIdSet.has(row.ad.id);
                                            const protectedRow = protectedReconciliationIdSet.has(row.ad.id);
                                            const excludedRow = manifestExcludedAdIds.has(row.ad.id) && !protectedRow;
                                            return (
                                                <div
                                                    key={row.ad.id}
                                                    role="button"
                                                    tabIndex={0}
                                                    onClick={() => { setSelectedManifestAdId(row.ad.id); setEditDrawerOpen(true); }}
                                                    onKeyDown={(event) => {
                                                        if (event.target instanceof HTMLInputElement) return;
                                                        if (event.key === 'Enter' || event.key === ' ') {
                                                            event.preventDefault();
                                                            setSelectedManifestAdId(row.ad.id);
                                                            setEditDrawerOpen(true);
                                                        }
                                                    }}
                                                    className={`grid cursor-pointer grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-3 border-t border-gray-100 px-4 py-3 transition-colors md:grid-cols-[28px_minmax(220px,1.7fr)_minmax(100px,.8fr)_96px_80px] ${selected ? 'bg-gray-50 shadow-[inset_3px_0_0_0_#171717]' : included ? 'hover:bg-gray-50' : 'bg-gray-50 opacity-60'}`}
                                                >
                                                    <input
                                                        type="checkbox"
                                                        checked={included}
                                                        onClick={(event) => event.stopPropagation()}
                                                        onChange={() => toggleManifestAd(row.ad.id)}
                                                        aria-label={`Include ${row.ad.name}`}
                                                        className="h-4 w-4 rounded border-gray-300 text-gray-900 focus:ring-gray-900"
                                                    />
                                                    <div className="flex min-w-0 items-center gap-3">
                                                        <div className="flex h-12 w-[58px] shrink-0 gap-0.5 overflow-hidden rounded-md border border-gray-200 bg-gray-100">
                                                            {row.creative?.previewUrl && (row.creative.mediaType === 'video'
                                                                ? <video src={row.creative.videoUrl || row.creative.previewUrl} aria-label="Feed video creative" className="w-1/2 object-cover" muted playsInline controls />
                                                                : <img src={row.creative.previewUrl} alt="Feed creative" className="w-1/2 object-cover" />)}
                                                            {row.creative?.secondaryImageUrl
                                                                ? <img src={row.creative.secondaryImageUrl} alt="Stories creative" className="w-1/2 object-cover" />
                                                                : row.creative?.secondaryVideoUrl
                                                                    ? <video src={row.creative.secondaryVideoUrl} aria-label="Stories video creative" className="w-1/2 object-cover" muted playsInline controls />
                                                                    : row.creative?.previewUrl && <img src={row.creative.previewUrl} alt="Creative" className="w-1/2 object-cover" />}
                                                        </div>
                                                        <div className="min-w-0">
                                                            <div className="truncate text-sm font-semibold text-gray-900">{row.adsetName}</div>
                                                            <div className="truncate text-xs text-gray-500">Ad: {row.ad.name} · {row.ad.dualPlacement ? 'Feed + Stories' : row.ad.format === 'stories' ? 'Stories & Reels' : 'Feed'}</div>
                                                        </div>
                                                    </div>
                                                    <div className="hidden min-w-0 md:block">
                                                        <div className="truncate text-sm text-gray-700">{row.category}</div>
                                                        <div className="text-xs text-gray-400">{row.destinationLabel}</div>
                                                    </div>
                                                    <div className="hidden md:block">
                                                        <span
                                                            title={row.driveCopyIntegrityIssue ? row.driveCopyIntegrityReason : undefined}
                                                            className={`inline-flex rounded-full px-2 py-1 text-[11px] font-semibold ${protectedRow || excludedRow ? 'bg-gray-100 text-gray-600' : row.copyReady ? 'bg-emerald-100 text-emerald-700' : row.driveCopyIntegrityIssue ? 'bg-indigo-100 text-indigo-800' : 'bg-amber-100 text-amber-800'}`}
                                                        >{protectedRow ? 'Protected — excluded from retry' : excludedRow ? 'Excluded from launch' : row.copyReady ? 'Ready' : row.driveCopyIntegrityIssue ? 'Drive copy needs repair' : 'Needs copy'}</span>
                                                        {(protectedRow || excludedRow) && row.driveCopyIntegrityIssue && (
                                                            // The gray Excluded/Protected badge above hides the repair
                                                            // signal — without this, Joel re-includes a row assuming
                                                            // it's ready and gets ambushed by the same issue that was
                                                            // never shown to him while it was excluded.
                                                            <span title={row.driveCopyIntegrityReason} className="mt-1 inline-flex rounded-full bg-indigo-100 px-2 py-1 text-[11px] font-semibold text-indigo-800">Drive copy still needs repair</span>
                                                        )}
                                                        {row.outcome && <span className={`mt-1 inline-flex rounded-full px-2 py-1 text-[11px] font-semibold ${row.outcome.cls}`}>{row.outcome.label}</span>}
                                                    </div>
                                                    <button type="button" onClick={(event) => { event.stopPropagation(); setSelectedManifestAdId(row.ad.id); setEditDrawerOpen(true); }} className="text-right text-xs font-semibold text-blue-600 hover:text-blue-700">Open →</button>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </section>
                        </div>
                    ) : (
                    /* Ads Preview Grid — one native-style Facebook feed-preview card per
                        combination, instead of a thumbnail + rename row. Shows the actual
                        headline/body text for that specific combination so a bad pairing is
                        visible before launch, not just trusted from the permutation math. */
                    <div className="mb-4">
                        <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-gray-200 bg-white p-3">
                            <input
                                value={manifestSearch}
                                onChange={(event) => setManifestSearch(event.target.value)}
                                placeholder="Search ad name, creative, copy, or category"
                                className="min-w-[220px] flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-gray-900 focus:ring-2 focus:ring-gray-200"
                            />
                            <select
                                value={manifestCategory}
                                onChange={(event) => setManifestCategory(event.target.value)}
                                className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm focus:border-gray-900 focus:ring-2 focus:ring-gray-200"
                            >
                                <option value="all">All categories</option>
                                {manifestCategories.map(category => <option key={category} value={category}>{category}</option>)}
                            </select>
                            <button type="button" onClick={() => setVisibleStandardSelection(true)} className="rounded-lg border border-gray-300 px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50">
                                Include {visibleStandardRows.length} visible
                            </button>
                            <button type="button" onClick={() => setVisibleStandardSelection(false)} className="rounded-lg border border-gray-300 px-3 py-2 text-xs font-semibold text-gray-700 hover:bg-gray-50">
                                Exclude {visibleStandardRows.length} visible
                            </button>
                            <span className="ml-auto text-xs font-semibold text-gray-500">
                                {manifestReadyCount} ready · {activeAds.length} included · {excludedAdIds.size} excluded · {visibleStandardRows.length} matching
                            </span>
                        </div>
                        <p className="-mt-2 mb-3 text-xs text-gray-500">Bulk actions apply only to matching cards. Excluded ads remain visible for review and can be included again.</p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                        {visibleStandardRows.map(row => {
                            const ad = row.ad;
                            const index = row.index;
                            const creative = creativeData.creatives?.find(c => c.id === ad.creativeId);
                            const isVideo = creative?.mediaType === 'video';
                            const protectedRow = protectedReconciliationIdSet.has(ad.id);
                            const included = !manifestExcludedAdIds.has(ad.id) && !protectedRow;
                            const headline = row.headline;
                            const body = row.body;
                            const description = row.description;
                            // Distinct from a real confirmed name — never render the unconfirmed
                            // placeholder with the same confident styling as a real Page name.
                            // A stale-but-real-looking name (or a generic "Your Page" that reads
                            // as literally correct) is worse than an obvious "unconfirmed" label,
                            // since this card exists specifically to be trusted before launch.
                            const pageConfirmed = Boolean(creativeData.pageName);
                            const pageName = creativeData.pageName || 'Page not confirmed';
                            // "Add a Custom Ad" produces a permutation with no creative/headline/
                            // body attached (no follow-up form exists to fill those in) — it is
                            // guaranteed to fail against Meta. Show that plainly instead of a
                            // normal-looking sparse card.
                            const isEmptyCustomAd = !creative && !headline && !body;
                            // After a throttled launch, say per card what happened.
                            // "Not attempted" is the important one — those are the
                            // ads still missing from Meta.
                            let outcome = null;
                            if (launchOutcome) {
                                if (launchOutcome.createdAdIds?.includes(ad.id)) {   // by id: launchAds indexes shift after a reset-and-exclude
                                    outcome = { label: 'Created', cls: 'bg-emerald-100 text-emerald-700' };
                                } else if (launchOutcome.createdButUnmirroredAdIds?.includes(ad.id)) {
                                    outcome = { label: 'Created in Meta — reconcile', cls: 'bg-amber-100 text-amber-900' };
                                } else if (launchOutcome.uncertainAdIds?.includes(ad.id)) {
                                    outcome = { label: 'Needs reconciliation', cls: 'bg-amber-100 text-amber-900' };
                                } else if (launchOutcome.attemptedAdIds && !launchOutcome.attemptedAdIds.includes(ad.id)) {
                                    outcome = { label: 'Not attempted', cls: 'bg-amber-100 text-amber-800' };
                                } else if (index > launchOutcome.stoppedAtIndex) {
                                    // Backward-compatible fallback for an outcome recorded
                                    // before IDs were tracked.
                                    outcome = { label: 'Not attempted', cls: 'bg-amber-100 text-amber-800' };
                                } else {
                                    outcome = { label: 'Failed', cls: 'bg-red-100 text-red-700' };
                                }
                            }
                            return (
                                <div key={ad.id} className={`relative flex flex-col rounded-lg border overflow-hidden ${
                                    protectedRow
                                        ? 'bg-gray-50 border-gray-300'
                                        : outcome?.label === 'Not attempted'
                                        ? 'bg-amber-50 border-amber-200'
                                        : 'bg-white border-gray-200'
                                }`}>
                                    {/* Exclude-before-launch — same removeAd used by the old row list,
                                        just relocated onto the card corner (AdEspresso's "✕" on its
                                        preview grid). */}
                                    {/* Distinct at-rest colors (blue vs. red), not just hover state,
                                        plus a wider gap than a single icon's width apart — a fast
                                        click-through of a dense grid must not confuse "edit" with
                                        the destructive "exclude" action (joel-perspective review). */}
                                    <div className="absolute top-2 right-2 z-10 flex gap-2">
                                        <button
                                            onClick={() => { setSelectedManifestAdId(ad.id); setEditDrawerOpen(true); }}
                                            title="Edit this ad's copy"
                                            className="p-1 rounded-full bg-blue-50 text-blue-600 hover:text-blue-800 hover:bg-blue-100 shadow-sm transition-colors"
                                        >
                                            <Pencil size={13} />
                                        </button>
                                        <button
                                            onClick={() => toggleManifestAd(ad.id)}
                                            disabled={protectedRow}
                                            title={protectedRow ? 'Protected from retry after reconciliation' : included ? 'Exclude this ad from the launch' : 'Include this ad in the launch'}
                                            className={`p-1 rounded-full bg-white/90 shadow-sm transition-colors disabled:cursor-not-allowed disabled:text-gray-300 disabled:hover:bg-white/90 ${included ? 'text-red-500 hover:text-red-700 hover:bg-white' : 'text-emerald-600 hover:text-emerald-800 hover:bg-white'}`}
                                        >
                                            {included ? <X size={14} /> : <Check size={14} />}
                                        </button>
                                    </div>

                                    {/* Status strip: launch outcome + format, top of card */}
                                    <div className="flex items-center gap-2 px-3 pt-3">
                                        {protectedRow ? (
                                            <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-gray-200 text-gray-700">Protected — excluded from retry</span>
                                        ) : !included ? (
                                            <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-gray-100 text-gray-600">Excluded from launch</span>
                                        ) : outcome && (
                                            <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${outcome.cls}`}>
                                                {outcome.label}
                                            </span>
                                        )}
                                        {(protectedRow || !included) && row.driveCopyIntegrityIssue && (
                                            // Same reasoning as the manifest-table badge: the gray
                                            // Protected/Excluded label above must not hide that this
                                            // row will still be blocked if re-included.
                                            <span title={row.driveCopyIntegrityReason} className="text-xs px-2 py-0.5 rounded-full font-medium bg-indigo-100 text-indigo-800">Drive copy still needs repair</span>
                                        )}
                                        {!protectedRow && included && !outcome && (
                                            <span
                                                title={row.driveCopyIntegrityIssue ? row.driveCopyIntegrityReason : undefined}
                                                className={`text-xs px-2 py-0.5 rounded-full font-medium ${row.copyReady ? 'bg-emerald-100 text-emerald-700' : !row.assetReady ? 'bg-red-100 text-red-800' : row.driveCopyIntegrityIssue ? 'bg-indigo-100 text-indigo-800' : 'bg-amber-100 text-amber-800'}`}
                                            >
                                                {row.copyReady ? 'Ready' : !row.assetReady ? 'Missing asset' : row.driveCopyIntegrityIssue ? 'Drive copy needs repair' : 'Needs copy'}
                                            </span>
                                        )}
                                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                                            ad.format === 'stories'
                                                ? 'bg-purple-100 text-purple-700'
                                                : 'bg-blue-100 text-blue-700'
                                        }`}>
                                            {ad.format === 'stories' ? '9:16' : '1:1'}
                                        </span>
                                    </div>

                                    {/* Native-style header: Page name + "Sponsored", like the real
                                        feed unit this ad will render as. Unconfirmed name gets a
                                        visibly different (gray/italic/dashed-avatar) treatment —
                                        never the same confident styling as a real, resolved name. */}
                                    <div className="flex items-center gap-2 px-3 pt-2 pb-2">
                                        <div className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-semibold flex-shrink-0 ${
                                            pageConfirmed ? 'bg-gray-200 text-gray-500' : 'bg-gray-100 text-gray-400 border border-dashed border-gray-300'
                                        }`}>
                                            {pageConfirmed ? (pageName.trim().charAt(0).toUpperCase() || 'P') : '?'}
                                        </div>
                                        <div className="min-w-0">
                                            <div className={`text-sm truncate ${pageConfirmed ? 'font-semibold text-gray-900' : 'italic text-gray-400'}`}>
                                                {pageName}
                                            </div>
                                            <div className="text-xs text-gray-500">Sponsored</div>
                                        </div>
                                    </div>

                                    {/* Body copy — an explicit placeholder when missing, not a
                                        silently sparse card. A blank paragraph reads as "this
                                        variant just has no caption"; this reads as "check this."
                                        Skipped for an empty custom-ad slot — the red banner below
                                        already covers that case comprehensively. */}
                                    {!isEmptyCustomAd && (body ? (
                                        <p className="px-3 pb-2 text-sm text-gray-800 line-clamp-3">{body}</p>
                                    ) : (
                                        <p className="px-3 pb-2 text-sm italic text-amber-700">No body text — check this combination</p>
                                    ))}

                                    {/* Media — aspect ratio matches this ad's actual placement
                                        format, not a generic feed+story pair like AdEspresso shows
                                        for every combination regardless of relevance. A "Custom Ad"
                                        slot (added via the button below) has no creative attached
                                        and no follow-up form to add one — it is guaranteed to fail
                                        against Meta on launch. Say that plainly instead of rendering
                                        a normal-looking card with a blank media area. */}
                                    {creative && row.assetReady ? (
                                        <div className={`bg-gray-200 relative ${ad.dualPlacement && (creative.secondaryImageUrl || creative.secondaryVideoUrl) ? 'flex items-start gap-2 p-2' : ad.format === 'stories' ? 'aspect-[9/16]' : 'aspect-[4/5]'}`}>
                                            {ad.dualPlacement && (creative.secondaryImageUrl || creative.secondaryVideoUrl) ? (
                                                <>
                                                    <div className="relative w-1/2 aspect-[4/5] bg-black">
                                                        {creative.mediaType === 'video'
                                                            ? <video src={creative.videoUrl || creative.previewUrl} aria-label="Feed video preview" className="w-full h-full object-contain" muted playsInline controls />
                                                            : <img src={creative.previewUrl} alt="Feed creative preview" className="w-full h-full object-contain" />}
                                                        <span className="absolute bottom-2 left-2 rounded bg-blue-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">Feed 4:5</span>
                                                    </div>
                                                    <div className="relative w-1/2 aspect-[9/16] bg-black">
                                                        {creative.mediaType === 'video'
                                                            ? <video src={creative.secondaryVideoUrl} aria-label="Stories video preview" className="w-full h-full object-contain" muted playsInline controls />
                                                            : <img src={creative.secondaryImageUrl} alt="Stories creative preview" className="w-full h-full object-contain" />}
                                                        <span className="absolute bottom-2 left-2 rounded bg-purple-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">Stories 9:16</span>
                                                    </div>
                                                </>
                                            ) : isVideo ? (
                                                <>
                                                    <video src={creative.previewUrl} className="w-full h-full object-cover" muted />
                                                    <div className="absolute bottom-2 right-2 bg-purple-600 text-white p-1 rounded">
                                                        <Film size={12} />
                                                    </div>
                                                </>
                                            ) : (
                                                <>
                                                    <img src={creative.previewUrl} alt="Ad creative" className="w-full h-full object-cover" />
                                                    <div className="absolute bottom-2 right-2 bg-blue-600 text-white p-1 rounded">
                                                        <Image size={12} />
                                                    </div>
                                                </>
                                            )}
                                        </div>
                                    ) : creative || isEmptyCustomAd ? (
                                        <div className="px-3 py-4 bg-red-50 border-y border-red-200 text-sm text-red-800">
                                            <strong>No uploadable creative asset.</strong> This ad is blocked — go back to Ad Creative and replace the missing image or video.
                                        </div>
                                    ) : null}

                                    {/* Link strip — domain + headline + CTA button, exactly the
                                        block that sits under the image on a real Facebook ad.
                                        Skipped for an empty custom-ad slot — a CTA/domain/headline
                                        row would be meaningless chrome around a guaranteed failure. */}
                                    {!isEmptyCustomAd && (() => {
                                        // Mirrors the headline/body pattern above: prefer the
                                        // per-creative override (e.g. a Drive-matched pair's own
                                        // CTA/landing URL from its strategy doc) over the global
                                        // form field. This card exists specifically so a bad
                                        // pairing is visible before launch — it was previously
                                        // always showing the GLOBAL cta/websiteUrl here even when
                                        // Meta would actually receive a different, correct
                                        // per-creative value, which is the opposite of what a
                                        // pre-launch review card is for (joel-perspective pre-push
                                        // review, P1).
                                        // Same three-way fallback the actual submit path uses
                                        // (~line 680) — matching it exactly, not just the
                                        // two-tier headline/body shape, since cta has its own
                                        // separate ad.ctaOverride tier the others don't.
                                        const websiteUrl = ad.websiteUrlOverride || creativeData.websiteUrl;
                                        const cta = Object.prototype.hasOwnProperty.call(ad, 'ctaOverride') && (creative?.source === 'drive' || Boolean(ad.ctaOverride))
                                            ? ad.ctaOverride
                                            : creative?.cta || creativeData.cta;
                                        return (
                                            <div className="flex items-center justify-between gap-2 px-3 py-2 bg-gray-50 border-t border-gray-200">
                                                <div className="min-w-0">
                                                    {websiteUrl && (
                                                        <div className="text-[11px]  text-gray-400 truncate">{displayDomain(websiteUrl)}</div>
                                                    )}
                                            <div className="text-sm font-semibold text-gray-900 truncate">{headline || '—'}</div>
                                            {description && <div className="text-[11px] text-gray-500 truncate">{description}</div>}
                                                </div>
                                                <span className="flex-shrink-0 text-xs font-medium px-3 py-1.5 rounded bg-gray-200 text-gray-700">
                                                    {formatCtaLabel(cta)}
                                                </span>
                                            </div>
                                        );
                                    })()}

                                    {/* Rename — same input as before, moved into the card footer */}
                                    <div className="px-3 py-2 border-t border-gray-100">
                                        <NamingTemplateField
                                            value={ad.name}
                                            onManualChange={(value) => updateAdName(index, value)}
                                            placeholder={`Ad ${index + 1} name`}
                                            tokens={{
                                                ...adNamingTokens,
                                                seq: Math.max(1, creativeData.creatives.findIndex(item => item.id === ad.creativeId) + 1),
                                                concept: conceptFromFilename(creative?.name) || `Creative${index + 1}`,
                                                media: mediaToken(creative || { mediaType: ad.mediaType }),
                                                ratio: ratioToken(creative || { format: ad.format }),
                                            }}
                                            scope="ad"
                                            preset={naming.preset}
                                            template={adNamingPattern}
                                            manuallyEdited={ad.nameManuallyEdited}
                                            onOpenNaming={() => setNamingOpen(true)}
                                            onUseTemplate={() => setAdsData(previous => ensureUniqueAdNames(previous.map((item, itemIndex) => itemIndex === index ? { ...item, name: computeAdName(adNamingPattern, item), nameManuallyEdited: false } : item)))}
                                        />
                                    </div>
                                </div>
                            );
                        })}
                        {visibleStandardRows.length === 0 && (
                            <p className="col-span-full rounded-xl border border-dashed border-gray-300 bg-white px-4 py-10 text-center text-sm text-gray-500">No standard ads match those filters.</p>
                        )}
                        </div>
                    </div>
                    )}

                    {/* "Add a Custom Ad" removed — it produced a permutation with no
                        creative/headline/body attached and no follow-up form to fill
                        those in, a guaranteed-to-fail dead end (flagged in pre-push
                        review of the preview-grid work, where it got an explicit
                        "will fail" card treatment instead of a real fix). Removing the
                        trap rather than building the missing attach-creative form,
                        which nothing has asked for. */}

                    {/* Meta rate-limit reading from the last launch attempt. Shown
                        only when Meta actually reported usage — when it doesn't,
                        this stays hidden rather than implying 0%. */}
                    {rateLimitUsage?.available && peakUsagePercent(rateLimitUsage.usage) !== null && (
                        <div className="mt-6">
                            {(() => {
                                const peak = Math.round(peakUsagePercent(rateLimitUsage.usage));
                                const hot = peak >= USAGE_WARN_THRESHOLD;
                                // Label the scope honestly. x-business-use-case-usage is
                                // keyed by Business Manager, so with eight ad accounts under
                                // one business its counters are shared across all of them —
                                // calling that "this ad account" would be wrong.
                                const scope = {
                                    ad_account: 'this ad account',
                                    business: 'shared across the business',
                                    app: 'shared app-wide',
                                }[rateLimitUsage.scope] || 'scope unknown';
                                return (
                                    <div className={`rounded-lg border px-4 py-3 text-sm ${hot ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-gray-50 border-gray-200 text-gray-700'}`}>
                                        <div className="flex items-center justify-between gap-3">
                                            <span>
                                                Meta rate limit — <strong>{peak}%</strong> used ({scope})
                                            </span>
                                            <div className="h-1.5 w-32 shrink-0 rounded-full bg-gray-200 overflow-hidden">
                                                <div
                                                    className={`h-full rounded-full ${hot ? 'bg-amber-500' : 'bg-emerald-500'}`}
                                                    style={{ width: `${Math.min(100, peak)}%` }}
                                                />
                                            </div>
                                        </div>
                                        {hot && (
                                            <p className="mt-1 text-xs">
                                                Launch 5-10 ads at a time, or wait ~15 minutes. A throttled batch stops and marks which ads were created.
                                            </p>
                                        )}
                                    </div>
                                );
                            })()}
                        </div>
                    )}

                    {/* Errors — partial launch failure */}
                    {errors.length > 0 && (
                        <div className="mt-6 space-y-3">
                            {launchOutcome && (
                                <div className="bg-gray-50 border border-gray-200 rounded-lg px-4 py-3 text-sm text-gray-700">
                                    {launchOutcome.stoppedAtIndex == null ? 'Launch finished with failures:' : 'Launch stopped after'} {metaTouchedCount} of {launchOutcome.total ?? activeAds.length} ads reached Meta.
                                    {' '}{metaTouchedCount} ad{metaTouchedCount !== 1 ? 's were' : ' was'} created or may have been created; the rest failed or were not attempted — see below.
                                    <div className="mt-2 text-xs font-semibold text-gray-900">{metaTouchedCount > 0 ? <>Do not replay the whole batch. Check the created and uncertain ads below in Ads Manager first, then follow the note at the bottom of this screen for what's safe next.</> : <>No ads were created in Meta. The note at the bottom of this screen says how to retry.</>}</div>
                                    {(() => {
                                        const rows = launchOutcomeRows(launchOutcome, activeAds);
                                        return (
                                            <div className="mt-3 grid gap-1 text-xs">
                                                {rows.created.map(row => <div key={`created-${row.id}`} className="text-emerald-800"><strong>Created:</strong> {row.name}</div>)}
                                                {rows.unsaved.map(row => (
                                                    <div key={`unsaved-${row.id}`} className="text-amber-800">
                                                        <strong>Created in Meta, not saved here:</strong> {row.name}{row.metaAdId ? ` (Ad ID ${row.metaAdId}${row.adsetId ? `, ad set ID ${row.adsetId}` : ''})` : row.adsetId ? ` (ad set ID ${row.adsetId})` : ''}. It may be live and spending: {row.metaAdId ? 'search Ads Manager for the Ad ID' : 'search Ads Manager for its name'}, check its status, pause it if you don't want it, and don't launch it again.
                                                    </div>
                                                ))}
                                                {rows.unknown.map(row => <div key={`unknown-${row.id}`} className="text-amber-800"><strong>Unknown:</strong> {row.name}{row.adsetId ? ` (ad set ID ${row.adsetId})` : ''}. Search Ads Manager for its name to see if it was created.</div>)}
                                                {rows.failed.map(row => <div key={`failed-${row.id}`} className="text-red-800"><strong>Failed:</strong> {row.name}. Not created{row.error ? `: ${row.error}` : '.'}</div>)}
                                                {rows.notAttempted > 0 && <div className="text-gray-600"><strong>Not attempted:</strong> {rows.notAttempted} row{rows.notAttempted !== 1 ? 's' : ''} after the stop</div>}
                                                {rows.unlisted > 0 && <div className="text-red-800"><strong>Failed or not attempted:</strong> {rows.unlisted} row{rows.unlisted !== 1 ? 's' : ''}</div>}
                                            </div>
                                        );
                                    })()}
                                </div>
                            )}
                            <div className="bg-red-50 border border-red-200 rounded-lg p-4">
                                <h3 className="font-semibold text-red-900 mb-2">
                                    Launch issues ({errors.length} message{errors.length !== 1 ? 's' : ''})
                                </h3>
                                <ul className="text-sm text-red-800 space-y-1">
                                    {errors.map((error, index) => (
                                        <li key={index}>• {error}</li>
                                    ))}
                                </ul>
                            </div>
                            <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-sm text-amber-800">
                                {campaignData.isExisting ? <>Any ads that <strong>did</strong> create now exist in Meta under the existing campaign — they may already be spending if the campaign and ad set are active. Check Ads Manager.</> : <>Any ads that <strong>did</strong> create are <strong>ACTIVE beneath the paused campaign</strong> in Meta — they won't spend until you activate the campaign.</>}
                            </div>
                        </div>
                    )}

                    {/* Navigation — sticky to the viewport bottom so the primary action
                        stays reachable while scrolling a long review grid, especially on
                        mobile where "scroll all the way down to launch" was the complaint.
                        -mx-6/px-6 cancels the parent workspace card's own p-6 so this bar
                        bleeds to the card's edges instead of floating with a gap on each side. */}
                    <div className="mt-10 flex justify-between items-center sticky bottom-0 -mx-6 bg-white border-t border-gray-200 px-6 py-4 shadow-[0_-4px_12px_-4px_rgba(0,0,0,0.08)]">
                        <button
                            onClick={onBack}
                            className="px-6 py-3 text-gray-600 hover:text-gray-800 font-medium"
                        >
                            Back
                        </button>
                        {requiresReconciliation ? (
                            <div className="flex flex-wrap items-center justify-end gap-3 text-right">
                                <span className="max-w-xl text-sm font-medium text-amber-800">{reconciliationAmbiguousRecords.length > 1 ? 'Several launches are locked on this ad account. Unlock the ones you have reconciled in the list at the top of this page.' : reconciliationHasUntrackedMetaMutation ? 'This launch created an ad set without a row-level ad record. Reconcile that ad set in Ads Manager, then discard this batch and start fresh.' : `This batch is locked after Meta writes. Reconcile ${reconciliationPendingSummary || 'the affected rows'} in Ads Manager.`}</span>
                                {canResetReconciliation ? (
                                    <button type="button" onClick={() => setShowReconciliationConfirm(true)} className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 hover:bg-amber-100">
                                        Reset and exclude {resetProtectedCount} created row{resetProtectedCount !== 1 ? 's' : ''}
                                    </button>
                                ) : reconciliationAmbiguousRecords.length === 0 && reconciliationResolvedRecord ? (
                                    <div className="flex flex-wrap items-center justify-end gap-2">
                                        <span className="max-w-sm text-xs font-semibold text-amber-900">{(reconciliationResolvedRecord.campaignWasExisting ?? campaignData?.isExisting) && (reconciliationResolvedRecord.adsetWasExisting ?? adsetData?.isExisting) && !reconciliationHasUntrackedMetaMutation ? 'No created ads are recorded for this launch, so there is nothing to exclude. Check it in Ads Manager, then discard this batch and start fresh.' : 'This created a new campaign or ad set. Reconcile it in Ads Manager, then discard this batch before starting fresh.'}</span>
                                        <button type="button" onClick={abandonReconciledFreshBatch} className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 hover:bg-amber-100">Reconciled — start fresh batch</button>
                                    </div>
                                ) : null}
                            </div>
                        ) : errors.length > 0 ? (
                            <div className="flex items-center gap-3">
                                {metaTouchedCount > 0 ? (
                                    <span className="max-w-md text-sm text-amber-800">{isDriveManifest ? 'Created or uncertain Meta objects require reconciliation before retrying. Check the named rows above in Ads Manager.' : "Retry is off because some ads reached Meta. Check the named ads above in Ads Manager, then launch only the ones that weren't created as a new batch."}</span>
                                ) : campaignData?.isExisting && adsetData?.isExisting ? (
                                    <span className="max-w-md text-sm text-amber-800">Review the failure above. No ads were created, so you can retry the remaining ads in this existing campaign/ad set.</span>
                                ) : <span className="max-w-md text-sm text-amber-800">No ads were created. Check Ads Manager for any campaign or ad set this launch made, then go Back, fix the failure above and launch again.</span>}
                                {campaignData?.isExisting && adsetData?.isExisting && liveSpendAckControl}
                                {campaignData?.isExisting && adsetData?.isExisting && (
                                    <button type="button" onClick={handleSubmit} disabled={loading || liveLaunchHeld || liveSpendNeedsAck || requiresReconciliation || metaTouchedCount > 0 || retryRemainingCount === 0} className="shrink-0 rounded-lg bg-green-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-green-700 disabled:cursor-not-allowed disabled:bg-gray-300">{retryRemainingCount === 0 ? 'No ads left to retry' : `Retry ${retryRemainingCount} remaining ad${retryRemainingCount !== 1 ? 's' : ''}`}</button>
                                )}
                            </div>
                        ) : (
                            <div className="flex flex-col items-end">
                                {liveSpendAckControl}
                                <button
                                    onClick={() => {
                                    const distinctMediaCount = new Set(activeAds.map(ad => ad.creativeId)).size;
                                    const isRiskyLaunch = perMediaModeActive && campaignData.budgetType === 'ABO' && distinctMediaCount > 1;
                                    const budgetReasons = assessLaunchBudget({ campaignData, adsetData, adsetCount: perMediaModeActive ? distinctMediaCount : (isMixedFormat ? 2 : 1), baseline: budgetBaseline || BUDGET_BASELINE_UNKNOWN, pageWarning: commercialPageWarning(selectedAdAccount, creativeData.pageName) });
                                    if (isRiskyLaunch || budgetReasons.length > 0) {
                                        setShowLaunchConfirm(true);
                                    } else {
                                        handleSubmit();
                                    }
                                }}
                                disabled={loading || activeAds.length === 0 || placementLaunchBlocked || liveLaunchHeld || liveSpendNeedsAck}
                                className="flex items-center gap-2 px-6 py-3 bg-green-600 text-white rounded-lg font-medium hover:bg-green-700 disabled:bg-gray-300 disabled:cursor-not-allowed"
                            >
                                {placementLaunchBlocked
                                    ? 'Choose compatible ad set before launching'
                                    : isDriveManifest && driveManifestCreatesSeparateAdsets
                                    ? `Create ${activeAds.length} active ad${activeAds.length !== 1 ? 's' : ''} in ${activeAds.length} new ad set${activeAds.length !== 1 ? 's' : ''} under the ${campaignData.isExisting ? 'existing' : 'paused'} campaign on Facebook`
                                    : campaignData.isExisting && adsetData.isExisting
                                        ? `Create ${activeAds.length} ad${activeAds.length !== 1 ? 's' : ''} in the existing ad set (${liveStatusUnverified ? 'status unverified' : (adsetData.status || 'PAUSED')})`
                                    : `Create ${activeAds.length} active ad${activeAds.length !== 1 ? 's' : ''} on Facebook`}
                            </button>
                            {liveLaunchHeld && (
                                <p className="mt-2 max-w-sm text-right text-xs font-medium text-red-700">
                                    {liveCheckPending
                                        ? 'Launch is on hold: checking campaign and ad set status in Meta…'
                                        : 'Launch is on hold: the Meta status check failed. Retry it or tick “I checked Ads Manager” at the top of this page.'}
                                </p>
                            )}
                            </div>
                        )}
                    </div>

                    {/* Confirm gate — per-media + ABO only. Custom modal, not native
                        confirm() (CLAUDE.md bans that outright), and only inserted for
                        the specific combination that stacks N full budgets, not every
                        launch — the common case stays a single click, unchanged. */}
                    {showLaunchConfirm && (() => {
                        const distinctMediaCount = new Set(activeAds.map(ad => ad.creativeId)).size;
                        const perAdsetBudget = adsetData.budgetScheduleType === 'LIFETIME'
                            ? Number(adsetData.lifetimeBudget || 0)
                            : Number(adsetData.dailyBudget || 0);
                        const totalBudget = perAdsetBudget * distinctMediaCount;
                        const unit = adsetData.budgetScheduleType === 'LIFETIME' ? 'total lifetime' : '/day';
                        const stacksBudgets = perMediaModeActive && campaignData.budgetType === 'ABO' && distinctMediaCount > 1;
                        const budgetReasons = assessLaunchBudget({ campaignData, adsetData, adsetCount: perMediaModeActive ? distinctMediaCount : (isMixedFormat ? 2 : 1), baseline: budgetBaseline || BUDGET_BASELINE_UNKNOWN, pageWarning: commercialPageWarning(selectedAdAccount, creativeData.pageName) });
                        return (
                            <div className="fixed inset-0 bg-black/40 backdrop-blur-sm flex items-center justify-center z-50">
                                <div className="bg-white rounded-2xl shadow-xl p-6 w-full max-w-md">
                                    <h2 className="text-lg font-bold text-gray-900 mb-2">{budgetReasons.length > 0 ? 'Check before launching' : 'Confirm launch'}</h2>
                                    {budgetReasons.length > 0 && (
                                        <ul className="mb-4 space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                                            {budgetReasons.map(reason => <li key={reason}>{reason}</li>)}
                                        </ul>
                                    )}
                                    {stacksBudgets && <p className="text-sm text-gray-600 mb-4">
                                        This creates <strong>{distinctMediaCount} new ad sets</strong> (one per media file),
                                        each carrying its own <strong>${perAdsetBudget.toFixed(2)}{unit === '/day' ? '/day' : ' lifetime'}</strong> budget —
                                        <strong className="text-amber-700"> ${totalBudget.toFixed(2)}{unit === '/day' ? '/day' : ' total'}</strong> once
                                        every ad set is activated in Ads Manager.
                                    </p>}
                                    <div className="flex gap-3">
                                        <button onClick={() => setShowLaunchConfirm(false)} className="flex-1 px-4 py-2.5 rounded-lg border border-gray-200 text-gray-700 font-medium hover:bg-gray-50">
                                            Back
                                        </button>
                                        <button
                                            onClick={() => { setShowLaunchConfirm(false); handleSubmit(); }}
                                            className="flex-1 px-4 py-2.5 rounded-lg bg-green-600 text-white font-medium hover:bg-green-700"
                                        >
                                            {budgetReasons.length > 0 ? 'This is right, launch' : 'Launch anyway'}
                                        </button>
                                    </div>
                                </div>
                            </div>
                        );
                    })()}

                    {reconciliationReleaseTarget && (
                        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 px-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="reconciliation-release-title">
                            <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
                                <h2 id="reconciliation-release-title" className="text-lg font-bold text-gray-900">Unlock this launch?</h2>
                                <p className="mt-2 text-sm leading-6 text-gray-600">Only unlock it if you've checked it in Ads Manager: paused or deleted anything you don't want, and noted which ads were created. Unlocking doesn't change anything in Meta. It only lets this ad account launch again, and nothing will stop that launch from re-creating these ads.</p>
                                {reconciliationReleaseTarget.phase === 'in_progress' && (
                                    <p className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">This launch never finished recording. It may still be running in another tab, so only unlock it if that tab is closed.</p>
                                )}
                                <ul className="mt-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 space-y-0.5">
                                    <li>Ads: {(reconciliationReleaseTarget.readyAdNumbers || []).map(num => `AD ${num}`).join(', ') || 'unknown'}</li>
                                    <li>Campaign: {reconciliationReleaseTarget.campaignId || 'new or unknown'} · Ad set: {reconciliationReleaseTarget.adsetId || 'new or unknown'}</li>
                                    {reconciliationReleaseTarget.createdMetaIds?.length > 0 && <li>Meta ad IDs: {reconciliationReleaseTarget.createdMetaIds.join(', ')}</li>}
                                    <li>Recorded: {formatLockTime(reconciliationReleaseTarget.recordedAt)}</li>
                                </ul>
                                {releaseLaunchLive && (
                                    <p className="mt-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-semibold text-red-900">A launch is running in another tab right now. Wait for it to finish before unlocking anything.</p>
                                )}
                                <label className="mt-3 flex items-start gap-2 text-sm text-gray-800">
                                    <input type="checkbox" className="mt-1" checked={releaseAcknowledged} onChange={event => setReleaseAcknowledged(event.target.checked)} />
                                    <span>I checked this launch in Ads Manager and dealt with any ads it created.</span>
                                </label>
                                <div className="mt-5 flex gap-3">
                                    <button type="button" onClick={() => setReconciliationReleaseTarget(null)} className="flex-1 rounded-lg border border-gray-200 px-4 py-2.5 font-medium text-gray-700 hover:bg-gray-50">Cancel</button>
                                    <button type="button" onClick={releaseOtherLockedBatch} disabled={!releaseAcknowledged || releaseLaunchLive} className="flex-1 rounded-lg bg-red-600 px-4 py-2.5 font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:bg-gray-300">Unlock launch</button>
                                </div>
                            </div>
                        </div>
                    )}
                    {showReconciliationConfirm && (() => {
                        const protectedIdSet = new Set([...(launchOutcome?.createdAdIds || []), ...(launchOutcome?.createdButUnmirroredAdIds || []), ...(launchOutcome?.uncertainAdIds || []), ...reconciliationProtectedIds, ...keptProtectedIds, ...(reconciliationResolvedRecord?.protectedIds || [])]);
                        // Naming the actual rows, not just a count — a count gives Joel
                        // nothing concrete to cross-reference against Ads Manager, so the
                        // confirm step risks becoming a reflexive click-through instead of
                        // an actual check (joel-perspective review).
                        // adsData holds this session's live rows, which are empty/regenerated
                        // after a refresh — exactly the case where the "could not confirm"
                        // warning above fires. Fall back to the persisted record's own
                        // AD numbers so the list below isn't silently empty right when the
                        // warning tells Joel to check it.
                        const liveProtectedNames = [...protectedIdSet]
                            .map(id => adsData.find(ad => ad.id === id)?.name)
                            .filter(Boolean);
                        const protectedNames = liveProtectedNames.length > 0
                            ? liveProtectedNames
                            : (reconciliationResolvedRecord?.readyAdNumbers || []).map(num => `AD ${num}`);
                        return (
                        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 px-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="reconciliation-confirm-title">
                            <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
                                <h2 id="reconciliation-confirm-title" className="text-lg font-bold text-gray-900">Reset and exclude created rows?</h2>
                                <p className="mt-2 text-sm leading-6 text-gray-600">Confirm that you checked Ads Manager. The {protectedIdSet.size} row{protectedIdSet.size !== 1 ? 's' : ''} below were created or may have been created in Meta — they'll be excluded from the next launch, and only the remaining ads will be available to retry.</p>
                                {reconciliationResolvedRecord?.scope !== reconciliationScope && (
                                    <p className="mt-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">We could not confirm this is the batch currently on screen after the refresh. Double-check the campaign, ad set, AD numbers, and Meta IDs below in Ads Manager before excluding.</p>
                                )}
                                {reconciliationResolvedRecord?.createdMetaIds?.length > 0 && (
                                    <p className="mt-2 text-xs text-gray-700">Meta ad IDs: {reconciliationResolvedRecord.createdMetaIds.join(', ')}</p>
                                )}
                                {protectedNames.length > 0 && (
                                    <ul className="mt-3 max-h-32 overflow-y-auto rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700 space-y-0.5">
                                        {protectedNames.map(name => <li key={name} className="truncate">• {name}</li>)}
                                    </ul>
                                )}
                                <div className="mt-5 flex gap-3">
                                    <button type="button" onClick={() => setShowReconciliationConfirm(false)} className="flex-1 rounded-lg border border-gray-200 px-4 py-2.5 font-medium text-gray-700 hover:bg-gray-50">Cancel</button>
                                        <button type="button" onClick={clearReconciliationBlock} className="flex-1 rounded-lg bg-red-600 px-4 py-2.5 font-semibold text-white hover:bg-red-700">Reset and exclude rows</button>
                                </div>
                            </div>
                        </div>
                        );
                    })()}


                    {/* Shared edit drawer — replaces the old always-open manifest rail with
                        an on-demand panel, and reuses the exact same updateManifestField
                        writes (already flowing into the real launch payload for every ad,
                        standard or Drive) so a standard-mode "Edit" click and a manifest row
                        click land on identical, already-tested behavior. */}
                    {editDrawerOpen && selectedManifestRow && (
                        <div
                            className="fixed inset-0 z-50 flex justify-end"
                            role="dialog"
                            aria-modal="true"
                            aria-labelledby="edit-drawer-title"
                        >
                            <div
                                className="absolute inset-0 bg-black/40"
                                onClick={() => setEditDrawerOpen(false)}
                            />
                            <div
                                ref={editDrawerPanelRef}
                                className="relative h-full w-full max-w-md overflow-hidden bg-white shadow-2xl flex flex-col"
                                onKeyDown={(event) => {
                                    if (event.key !== 'Tab') return;
                                    const focusable = editDrawerPanelRef.current?.querySelectorAll('button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])');
                                    if (!focusable?.length) return;
                                    const first = focusable[0];
                                    const last = focusable[focusable.length - 1];
                                    if (event.shiftKey && document.activeElement === first) {
                                        event.preventDefault();
                                        last.focus();
                                    } else if (!event.shiftKey && document.activeElement === last) {
                                        event.preventDefault();
                                        first.focus();
                                    }
                                }}
                            >
                                {/* Keep identity copy above the row switcher. Keeping both in
                                    one horizontal flex row left the switcher its intrinsic
                                    width first; in wide desktop drawers that reduced the ad
                                    identity to a skinny wrapped column and created the large
                                    empty header shown in live review. */}
                                <div className="border-b border-gray-200 px-4 py-3">
                                    <div className="min-w-0">
                                        <h3 id="edit-drawer-title" className="truncate text-sm font-bold text-gray-900">{selectedManifestRow.adsetName}</h3>
                                        <p className="mt-0.5 text-xs text-gray-500">Ad: {selectedManifestRow.ad.name} · {selectedManifestRow.category} · {selectedManifestRow.ad.dualPlacement ? 'Feed + Stories pair' : 'Single placement'}</p>
                                        <p className="mt-0.5 truncate text-[11px] text-gray-500">Identity: {creativeData.pageName || creativeData.pageId || 'Page not confirmed'} · Instagram {creativeData.instagramId || 'not linked'} · {selectedManifestRow.ad.dualPlacement ? (drawerExistingTargetStatus === 'unverified' ? 'Placement contract not verified' : drawerExistingTargetStatus === 'verified-facebook-only' ? 'Facebook Feed + Facebook Stories' : 'Facebook Feed + Instagram Stream/Stories/Reels') : selectedManifestRow.ad.format === 'stories' ? (drawerExistingTargetStatus === 'unverified' ? 'Stories/Reels placement not verified' : 'Stories + Reels') : 'Feed'}</p>
                                    </div>
                                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 pt-3">
                                        <span
                                            title={selectedManifestRow.driveCopyIntegrityIssue ? selectedManifestRow.driveCopyIntegrityReason : undefined}
                                            className={`rounded-full px-2 py-1 text-[10px] font-semibold ${manifestExcludedAdIds.has(selectedManifestRow.ad.id) || protectedReconciliationIdSet.has(selectedManifestRow.ad.id) ? 'bg-gray-100 text-gray-600' : selectedManifestRow.copyReady ? 'bg-emerald-100 text-emerald-700' : selectedManifestRow.driveCopyIntegrityIssue ? 'bg-indigo-100 text-indigo-800' : 'bg-amber-100 text-amber-800'}`}
                                        >{manifestExcludedAdIds.has(selectedManifestRow.ad.id) || protectedReconciliationIdSet.has(selectedManifestRow.ad.id) ? 'Excluded' : selectedManifestRow.copyReady ? 'Ready' : selectedManifestRow.driveCopyIntegrityIssue ? 'Drive copy needs repair' : 'Needs copy'}</span>
                                        {selectedManifestRow.outcome && <span className={`rounded-full px-2 py-1 text-[10px] font-semibold ${selectedManifestRow.outcome.cls}`}>{selectedManifestRow.outcome.label}</span>}
                                        <div className="flex min-w-0 flex-1 items-center rounded-md border border-gray-200 bg-gray-50 sm:flex-none">
                                            <button
                                                type="button"
                                                onClick={() => moveManifestDrawer(-1)}
                                                disabled={selectedManifestIndex <= 0}
                                                className="min-h-11 min-w-11 rounded-l-md p-2.5 text-gray-600 hover:bg-white hover:text-gray-900 disabled:cursor-not-allowed disabled:text-gray-300"
                                                aria-label="Previous ad"
                                                title="Previous ad"
                                            >
                                                <ChevronLeft size={15} />
                                            </button>
                                            <span className="min-w-0 flex-1 border-x border-gray-200 px-1.5 text-center text-[10px] font-medium tabular-nums text-gray-500" aria-live="polite">
                                                Row {selectedManifestIndex + 1} of {drawerRows.length} matching · {activeAds.length} included overall
                                            </span>
                                            <button
                                                type="button"
                                                onClick={() => moveManifestDrawer(1)}
                                                disabled={selectedManifestIndex < 0 || selectedManifestIndex >= drawerRows.length - 1}
                                                className="min-h-11 min-w-11 rounded-r-md p-2.5 text-gray-600 hover:bg-white hover:text-gray-900 disabled:cursor-not-allowed disabled:text-gray-300"
                                                aria-label="Next ad"
                                                title="Next ad"
                                            >
                                                <ChevronRight size={15} />
                                            </button>
                                        </div>
                                        <button ref={editDrawerCloseButtonRef} type="button" onClick={() => setEditDrawerOpen(false)} className="min-h-11 min-w-11 text-gray-400 hover:text-gray-700" aria-label="Close edit drawer">
                                            <X size={18} />
                                        </button>
                                    </div>
                                </div>
                                {(manifestExcludedAdIds.has(selectedManifestRow.ad.id) || protectedReconciliationIdSet.has(selectedManifestRow.ad.id)) && (
                                    <div className="border-b border-amber-200 bg-amber-50 px-4 py-3 text-xs font-semibold leading-5 text-amber-900">
                                        {protectedReconciliationIdSet.has(selectedManifestRow.ad.id)
                                            ? 'This row reached Meta or may have reached Meta and is permanently excluded from retry for this batch. Verify it in Ads Manager before starting a fresh batch.'
                                            : 'This ad is excluded from launch. Your edits are saved, but it will remain out of this launch until you include it again.'}
                                    </div>
                                )}
                                {selectedManifestRow.driveCopyIntegrityIssue && (
                                    // Stacks below the excluded/protected banner rather than being
                                    // hidden by it — this issue still blocks the row the moment it's
                                    // re-included, so Joel needs to see it now, not get ambushed later.
                                    // Editing fields below does NOT clear driveCopyIntegrityIssue —
                                    // it only clears on a confirmed Drive refresh that resolves the
                                    // source. Say that explicitly here so Joel doesn't retype copy
                                    // and then wonder why the row still won't launch.
                                    <div className="border-b border-indigo-200 bg-indigo-50 px-4 py-3 text-xs font-semibold leading-5 text-indigo-900">
                                        {selectedManifestRow.driveCopyIntegrityReason}
                                    </div>
                                )}
                                {/* key forces a remount + fade on every ad switch — a fast click
                                    from one card's pencil to another's must not let the header
                                    text be the only signal that the drawer's content just swapped
                                    to a different ad (joel-perspective review). */}
                                <div key={selectedManifestRow.ad.id} className="flex-1 space-y-3 overflow-y-auto p-4 animate-fade-in">
                                    <MetaFeedMock
                                        pageName={creativeData.pageName || (creativeData.pageId ? `Page ${creativeData.pageId}` : '')}
                                        body={selectedManifestRow.body}
                                        headline={selectedManifestRow.headline}
                                        description={selectedManifestRow.description}
                                        cta={selectedManifestRow.cta ? formatCtaLabel(selectedManifestRow.cta) : ''}
                                        domain={selectedManifestRow.websiteUrl ? displayDomain(selectedManifestRow.websiteUrl) : ''}
                                        creative={selectedManifestRow.creative}
                                    />
                                    <p className="rounded-lg bg-blue-50 px-3 py-2 text-xs leading-5 text-blue-800">This copy belongs only to this ad. A Meta description is optional.</p>
                                    <label className="block text-xs font-semibold text-gray-700">Primary text *<textarea rows="4" value={selectedManifestRow.body} onChange={(event) => updateManifestField(selectedManifestRow, 'body', event.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:border-gray-900 focus:ring-2 focus:ring-gray-200" /></label>
                                    <label className="block text-xs font-semibold text-gray-700">Headline *<input value={selectedManifestRow.headline} onChange={(event) => updateManifestField(selectedManifestRow, 'headline', event.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:border-gray-900 focus:ring-2 focus:ring-gray-200" /></label>
                                    <label className="block text-xs font-semibold text-gray-700">Description <span className="font-normal text-gray-400">(optional)</span><input value={selectedManifestRow.description} onChange={(event) => updateManifestField(selectedManifestRow, 'description', event.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm font-normal focus:border-gray-900 focus:ring-2 focus:ring-gray-200" /></label>
                                    <p className="rounded-lg bg-gray-50 px-3 py-2 text-xs leading-5 text-gray-600">Destination URL is set once in Ad Creative and applies to every ad in this launch.</p>
                                    <label className="block text-xs font-semibold text-gray-700">Meta CTA * <span className="font-normal text-gray-400">({selectedManifestRow.ctaSource})</span><select value={selectedManifestRow.cta} onChange={(event) => updateManifestField(selectedManifestRow, 'cta', event.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm font-normal focus:border-gray-900 focus:ring-2 focus:ring-gray-200"><option value="">Select a CTA...</option>{[...META_CTA_OPTIONS].map(cta => <option key={cta} value={cta}>{formatCtaLabel(cta)}</option>)}</select></label>
                                    <label className="block text-xs font-semibold text-gray-700">Ad name<div className="mt-1 font-normal"><NamingTemplateField value={selectedManifestRow.ad.name} onManualChange={value => updateManifestField(selectedManifestRow, 'name', value)} tokens={{ ...adNamingTokens, seq: Math.max(1, (creativeData.creatives.findIndex(item => item.id === selectedManifestRow.ad.creativeId) + 1)), concept: conceptFromFilename(selectedManifestRow.creative?.name) || `Creative${selectedManifestRow.index + 1}`, media: mediaToken(selectedManifestRow.creative || { mediaType: selectedManifestRow.ad.mediaType }), ratio: ratioToken(selectedManifestRow.creative || { format: selectedManifestRow.ad.format }) }} scope="ad" preset={naming.preset} template={adNamingPattern} manuallyEdited={selectedManifestRow.ad.nameManuallyEdited} onOpenNaming={() => setNamingOpen(true)} onUseTemplate={() => setAdsData(previous => ensureUniqueAdNames(previous.map(item => item.id === selectedManifestRow.ad.id ? { ...item, name: computeAdName(adNamingPattern, item), nameManuallyEdited: false } : item)))} /></div></label>
                                </div>
                                <div className="border-t border-gray-200 p-4">
                                    <p className="mb-2 text-center text-[11px] text-gray-400">{protectedReconciliationIdSet.has(selectedManifestRow.ad.id) ? 'Changes save automatically for a fresh replacement batch — this protected row will not be retried here.' : 'Changes save automatically as you type — closing is always safe.'}</p>
                                    <button
                                        type="button"
                                        onClick={() => setEditDrawerOpen(false)}
                                        className="w-full rounded-lg bg-gray-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-gray-800"
                                    >
                                        Done
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}
                </>
            ) : (
                <>
                    {/* Progress Indicator */}
                    <div className="text-center py-12">
                        {progress.status === 'Complete!' ? (
                            <div className="text-green-500 mx-auto mb-4 text-5xl">✓</div>
                        ) : (
                            <Loader className="animate-spin mx-auto mb-4 text-blue-600" size={48} />
                        )}
                        <h3 className="text-xl font-semibold mb-2">{progress.status}</h3>
                        <div className="w-full max-w-md mx-auto bg-gray-200 rounded-full h-3 mb-2">
                            <div
                                className="bg-blue-600 h-3 rounded-full transition-all duration-300"
                                style={{ width: `${(progress.current / progress.total) * 100}%` }}
                            />
                        </div>
                        <p className="text-gray-600">
                            {progress.current} of {progress.total} ads created
                        </p>
                        {progress.status === 'Complete!' ? (
                            <p className="text-sm text-amber-700 mt-3 font-medium">
                                {campaignData.isExisting ? <>Ads were added to an <strong>existing campaign</strong> and follow its current status. Verify delivery state in Ads Manager.</> : <>The campaign is <strong>PAUSED</strong>; its ad sets and ads are active beneath it. Activate the campaign in Ads Manager when ready.</>}
                            </p>
                        ) : (
                            <>
                                <p className="text-sm text-gray-500 mt-3">
                                    Meta is processing the remaining creatives. Keep this tab open.
                                </p>
                                <div className="mx-auto mt-5 max-w-md rounded-xl border border-blue-200 bg-blue-50 p-4 text-left">
                                    <p className="text-sm font-semibold text-blue-900">Want to load another ad set?</p>
                                    <p className="mt-1 text-xs leading-5 text-blue-800">
                                        Open a fresh builder tab while this launch continues here. The current launch will remain isolated and visible in this tab.
                                    </p>
                                    <button
                                        type="button"
                                        onClick={() => window.open('/facebook-campaigns?freshLaunch=1', '_blank', 'noopener,noreferrer')}
                                        className="mt-3 rounded-lg bg-blue-700 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-800"
                                    >
                                        Work on another ad set
                                    </button>
                                </div>
                            </>
                        )}
                    </div>
                </>
            )}
        </div>
    );
};

export default BulkAdCreation;
