import React, { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { Check, Target, Users, Image as ImageIcon, CreditCard, Megaphone, CheckCircle2, RefreshCw, ChevronUp, ChevronDown, BookmarkPlus } from 'lucide-react';
import { authFetch } from '../lib/facebookApi';
import { CampaignProvider, useCampaign, hasPendingLaunchIntent } from '../context/CampaignContext';
import { useToast } from '../context/ToastContext';
import AdAccountStep from '../components/AdAccountStep';
import CampaignStep from '../components/CampaignStep';
import AdSetStep from '../components/AdSetStep';
import AdCreativeStep from '../components/AdCreativeStep';
import BulkAdCreation from '../components/BulkAdCreation';
import BulkMatchImport from '../components/BulkMatchImport';
import { safeLocalStorageGet, safeLocalStorageSet, safeSessionStorageGet, safeSessionStorageRemove, safeSessionStorageSet } from '../lib/safeLocalStorage';
import { LAUNCH_RECEIPT_SESSION_KEY, WIZARD_DRAFT_SESSION_KEY, hasSavedLaunchDraft } from '../lib/launchDraft';

const LAUNCHER_ACCOUNT_KEY = 'launcherConfirmedAccountId';

// How long Quick Ad's auto-advance chain (Account → Campaign → Ad Set) is given to
// fully resolve before giving up and letting Joel proceed manually from wherever it
// stalled — a bad/deleted campaign or ad set ID, or a slow Meta fetch, should never
// leave him staring at a step that silently never advances with no explanation.
const QUICK_AD_TIMEOUT_MS = 8000;

// Same idea as Quick Ad's timeout, for the Drive Launch shortcut below — same
// 3-step chain length (Account → Campaign → Ad Set), same failure shape.
const DRIVE_LAUNCH_TIMEOUT_MS = 8000;

const restoreWizardState = () => {
    if (hasPendingLaunchIntent()) return {};
    const stored = safeSessionStorageGet(WIZARD_DRAFT_SESSION_KEY);
    if (!stored) return {};
    try {
        const parsed = JSON.parse(stored);
        if (!parsed || typeof parsed !== 'object') return {};
        // A step number is only meaningful with the data behind it. Past step 1
        // that is the saved launch draft; step 6 is the receipt screen.
        const step = parsed.currentStep || 1;
        const hasDraft = hasSavedLaunchDraft();
        const hasReceipt = Boolean(safeSessionStorageGet(LAUNCH_RECEIPT_SESSION_KEY));
        if (step === 6 ? !hasReceipt : (step > 1 && !hasDraft)) return {};
        return parsed;
    } catch {
        safeSessionStorageRemove(WIZARD_DRAFT_SESSION_KEY);
        return {};
    }
};

// Shared toggle UI for choosing how Step 5 will build ads. Lives at Step 4 so
// the mode is known before the Creative form renders — Step 5 just reads it.
const BatchModeToggle = ({ batchMode, setBatchMode }) => (
    <div className="flex justify-center mb-6">
        <div className="inline-flex bg-gray-100 rounded-lg p-1">
            <button
                onClick={() => setBatchMode('combinations')}
                className={`px-4 py-2 rounded-md text-sm font-medium transition-colors ${batchMode === 'combinations' ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500 hover:text-gray-700'
                    }`}
            >
                Generate All Combinations
            </button>
            <button
                onClick={() => setBatchMode('match-import')}
                className={`px-4 py-2 rounded-md text-sm font-medium transition-colors ${batchMode === 'match-import' ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500 hover:text-gray-700'
                    }`}
            >
                Match by Naming Convention
            </button>
        </div>
    </div>
);

// Right-column summary rail — renders only from CampaignContext + the launchSummary
// snapshot each step pushes into it (see CampaignContext.jsx). Never re-derives a
// count itself, so it can't drift from what the step that owns that number shows.
const SummaryRow = ({ label, value }) => (
    <div className="grid grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] items-start gap-3 py-1 text-sm">
        <span className="min-w-0 text-gray-500">{label}</span>
        <span className={`min-w-0 break-words text-right font-medium leading-5 ${value ? 'text-gray-900' : 'text-gray-400'}`}>
            {value || 'Not selected'}
        </span>
    </div>
);

const LaunchSummaryPanel = ({ currentStep, batchMode, selectedAdAccount, campaignData, adsetData, creativeData, launchSummary, isExpanded, onToggle }) => {
    const creativeSource = batchMode === 'match-import'
        ? 'Naming Convention Import'
        : creativeData?.creatives?.length
        ? (creativeData.creatives.some(c => c.source === 'drive') ? 'Drive Creative Library' : 'Upload / Generated Ads')
        : null;

    return (
        <div>
            <button
                type="button"
                onClick={onToggle}
                aria-expanded={isExpanded}
                className={`flex w-full items-center rounded-md py-1 text-left hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-gray-900 ${isExpanded ? 'justify-between px-1 gap-3' : 'justify-center px-0'}`}
                title={isExpanded ? 'Collapse Launch Plan' : 'Expand Launch Plan'}
            >
                {isExpanded && <span className="text-xs font-semibold text-gray-400">Launch Plan</span>}
                <span className={`flex items-center text-xs font-medium text-gray-500 ${isExpanded ? 'gap-2' : ''}`}>
                    {!isExpanded ? <ChevronDown size={18} /> : null}
                    {isExpanded && <>
                    {launchSummary.totalAds ?? '—'} ads
                    <ChevronUp size={16} />
                    </>}
                </span>
            </button>
            {isExpanded && <>
            <div className="divide-y divide-gray-100">
                <SummaryRow label="Account" value={selectedAdAccount?.name} />
                <SummaryRow label="Campaign" value={campaignData?.name} />
                <SummaryRow label="Ad set" value={adsetData?.name} />
                <SummaryRow label="Facebook Page" value={creativeData?.pageName || creativeData?.pageId} />
                <SummaryRow label="Creative source" value={creativeSource} />
            </div>
            <div className="mt-3 pt-3 border-t border-gray-100 divide-y divide-gray-100">
                <div className="flex items-baseline justify-between gap-3 text-sm py-1">
                    <span className="text-gray-500">Creatives</span>
                    <span className="text-right font-medium text-gray-900">{launchSummary.creativeCount ?? '—'}</span>
                </div>
                <div className="flex items-baseline justify-between gap-3 text-sm py-1">
                    <span className="text-gray-500">Headlines</span>
                    <span className="text-right font-medium text-gray-900">{launchSummary.headlineCount ?? '—'}</span>
                </div>
                <div className="flex items-baseline justify-between gap-3 text-sm py-1">
                    <span className="text-gray-500">Bodies</span>
                    <span className="text-right font-medium text-gray-900">{launchSummary.bodyCount ?? '—'}</span>
                </div>
                <div className="flex items-baseline justify-between gap-3 text-sm py-1.5">
                    <span className="text-gray-700 font-semibold">Total ads</span>
                    <span className="text-right font-bold text-gray-900">{launchSummary.totalAds ?? '—'}</span>
                </div>
                {launchSummary.excludedCount > 0 && (
                    <div className="flex items-baseline justify-between gap-3 text-sm py-1">
                        <span className="text-gray-500">Excluded</span>
                        <span className="text-right font-medium text-gray-900">{launchSummary.excludedCount}</span>
                    </div>
                )}
                <div className="flex items-baseline justify-between gap-3 text-sm py-1">
                    <span className="text-gray-500">Warnings</span>
                    <span className={`text-right font-medium ${launchSummary.warningCount ? 'text-amber-700' : 'text-gray-900'}`}>
                        {launchSummary.warningCount ?? '—'}
                    </span>
                </div>
            </div>
            <div className="mt-3 pt-3 border-t border-gray-100">
                <div className="flex items-baseline justify-between gap-3 text-sm py-1">
                    <span className="text-gray-500">Status</span>
                    <span className={`text-right font-semibold ${currentStep >= 6 ? 'text-emerald-700' : 'text-gray-700'}`}>
                        {currentStep >= 6 ? 'Launch completed' : 'Not launched'}
                    </span>
                </div>
            </div>
            </>}
        </div>
    );
};

const FacebookCampaignWizardInner = () => {
    const freshSession = new URLSearchParams(window.location.search).get('freshLaunch') === '1';
    const [restoredWizardState] = useState(restoreWizardState);
    const [currentStep, setCurrentStep] = useState(() => restoredWizardState.currentStep || 1);
    // Keep every step reached in this wizard directly selectable. `currentStep`
    // alone is not enough: after moving back from Creative to Campaign, Creative
    // is still a valid saved workspace and must remain one click away.
    const [furthestStepReached, setFurthestStepReached] = useState(() => restoredWizardState.furthestStepReached || 1);
    // The Creative workspace is the launcher's working surface. Keep the
    // supporting plan collapsed initially so it never steals vertical space
    // from the ad rows or preview; its button always exposes the current ad
    // count and expands the complete plan on demand.
    const [isLaunchPlanExpanded, setIsLaunchPlanExpanded] = useState(false);
    const [batchMode, setBatchMode] = useState(() => restoredWizardState.batchMode || 'combinations'); // 'combinations' | 'match-import'
    const [formData, setFormData] = useState({
        adAccountId: null,
        campaignId: null,
        adSetId: null,
        creativeId: null,
    });

    // ── Quick Ad auto-advance (AdBuilder-QuickAd-Feature-Brief.md) ──────────────
    // CampaignPerformance's "Quick Ad" button seeds the exact localStorage cache
    // keys AdAccountStep/CampaignStep/AdSetStep already read for their own
    // "restore last used" behavior, then writes `pendingQuickAd` and navigates
    // here. Rather than forcing currentStep to 4 outright (which would skip past
    // those steps' own mount effects — the ones that actually populate
    // selectedAdAccount/campaignData/adsetData with real Meta data, not just an
    // id), this lets each step mount and run its existing, already-reviewed
    // auto-select-from-cache logic, and advances the instant each one resolves to
    // the intended target — so Joel never has to search for or click any of them,
    // he just watches it land on Creative.
    const { showWarning, showSuccess, showError } = useToast();
    const { selectedAdAccount, campaignData, adsetData, creativeData, setAdsData, launchSummary, setLaunchSummary, launchReceipt, setLaunchReceipt, restoredDraftNotice, dismissRestoredDraft, discardLaunchDraft } = useCampaign();
    const restoredReceiptRef = useRef(false);
    // Snapshot a shortcut intent before its mount effect consumes the localStorage
    // key. A previous receipt must never interrupt a new Quick Ad, Launch Pack, or
    // Drive launch path in the same tab.
    const [pendingLaunchIntent] = useState(hasPendingLaunchIntent);

    useEffect(() => {
        safeSessionStorageSet(WIZARD_DRAFT_SESSION_KEY, JSON.stringify({
            currentStep,
            furthestStepReached,
            batchMode,
        }));
    }, [currentStep, furthestStepReached, batchMode]);

    // A completed receipt is retained only for this browser tab. Restore the
    // completion view after a refresh so a successful Meta write does not look
    // like it disappeared; starting a new batch clears it explicitly.
    useEffect(() => {
        setFurthestStepReached(previous => Math.max(previous, currentStep));
    }, [currentStep]);

    useEffect(() => {
        if (!restoredReceiptRef.current && !pendingLaunchIntent && launchReceipt && currentStep !== 6) {
            restoredReceiptRef.current = true;
            setCurrentStep(6);
        }
    }, [currentStep, pendingLaunchIntent, launchReceipt]);

    // Switching between standard combinations and naming-convention import is a
    // different build path. Clear the previous path's counts before the new
    // step mounts and recalculates them, so the summary rail never displays
    // stale totals during the transition.
    const handleBatchModeChange = (nextMode) => {
        setLaunchSummary(prev => ({
            ...prev,
            creativeCount: null,
            headlineCount: null,
            bodyCount: null,
            totalAds: null,
            warningCount: null,
            readyCount: null,
            excludedCount: null,
        }));
        setBatchMode(nextMode);
    };
    const [quickAdTarget, setQuickAdTarget] = useState(null);
    // Persists past quickAdTarget being cleared — this is what actually answers
    // pre-push review's P0 (joel-perspective): "which account/campaign/ad set did
    // Quick Ad land me on?" needs to stay visible on the Creative/Bulk Ads/Review
    // steps, not just flash during the ~1-2s auto-advance itself.
    const [quickAdResolved, setQuickAdResolved] = useState(null);
    const [savingLaunchPack, setSavingLaunchPack] = useState(false);
    const quickAdTimeoutRef = useRef(null);

    const stopQuickAd = (warningMessage) => {
        // Deliberately reads state via the functional updater, NOT the outer
        // `quickAdTarget` closure variable — the timeout callback that calls this is
        // scheduled once inside the mount-only effect below, so its closure over
        // `quickAdTarget` is permanently stuck at that render's value (null). Only
        // the updater form is guaranteed to see the CURRENT value regardless of
        // which render's closure is calling it. This does mean showWarning (a side
        // effect) runs inside the updater — StrictMode double-invokes updaters in
        // dev, so a real timeout could show the toast twice in dev only (never in
        // prod, pre-push review re-audit: LOW, not worth the correctness tradeoff of
        // "fixing" it the other way).
        clearTimeout(quickAdTimeoutRef.current);
        setQuickAdTarget(current => {
            if (current && warningMessage) showWarning(warningMessage);
            return null;
        });
    };

    const stopStaleLaunchPack = (message) => {
        if (quickAdTarget?.source === 'launch-pack') {
            try {
                localStorage.removeItem(`lastSelectedCampaignId_${quickAdTarget.ad_account_id}`);
                localStorage.removeItem(`lastSelectedAdSetId_${quickAdTarget.fb_campaign_id}`);
            } catch { /* The manual fallback remains safe without cache cleanup. */ }
        }
        stopQuickAd(message);
    };

    useEffect(() => {
        let raw;
        let isLaunchPack = false;
        try {
            raw = localStorage.getItem('pendingQuickAd');
            if (!raw) {
                raw = localStorage.getItem('pendingLaunchPack');
                isLaunchPack = Boolean(raw);
            }
        } catch {
            raw = null;
        }
        if (!raw) return;
        try {
            localStorage.removeItem('pendingQuickAd');
            localStorage.removeItem('pendingLaunchPack');
        } catch { /* non-fatal */ }
        try {
            const parsed = JSON.parse(raw);
            const target = isLaunchPack ? {
                ...parsed,
                fb_campaign_id: parsed.campaign_id,
                fb_adset_id: parsed.adset_id,
                source: 'launch-pack',
            } : parsed;
            if (target?.ad_account_id && target?.fb_campaign_id && target?.fb_adset_id) {
                setQuickAdTarget(target);
                quickAdTimeoutRef.current = setTimeout(() => {
                    stopQuickAd(
                        target.adset_name
                            ? `Couldn't auto-load "${target.adset_name}" — continue manually below.`
                            : "Couldn't auto-load the campaign/ad set — continue manually below."
                    );
                }, QUICK_AD_TIMEOUT_MS);
            }
        } catch {
            // Malformed payload — fail open, just behave like a normal visit to this page.
        }
        return () => clearTimeout(quickAdTimeoutRef.current);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const saveCurrentLaunchPack = async () => {
        if (!selectedAdAccount?.id || !campaignData?.fbCampaignId || !adsetData?.fbAdsetId) {
            showWarning('Choose an existing account, campaign, and ad set before saving a launch pack.');
            return;
        }
        setSavingLaunchPack(true);
        try {
            const response = await authFetch(`${import.meta.env.VITE_API_URL || 'http://localhost:8000/api/v1'}/launch-packs`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: adsetData.name || campaignData.name || 'Saved launch pack',
                    ad_account_id: selectedAdAccount.id,
                    ad_account_name: selectedAdAccount.name || null,
                    campaign_id: campaignData.fbCampaignId,
                    campaign_name: campaignData.name || null,
                    adset_id: adsetData.fbAdsetId,
                    adset_name: adsetData.name || null,
                }),
            });
            if (!response.ok) {
                const error = await response.json().catch(() => ({}));
                throw new Error(error.detail || 'Could not save launch pack');
            }
            showSuccess(`Saved “${adsetData.name || campaignData.name || 'Launch pack'}” for the team.`);
        } catch (error) {
            showError(error.message || 'Could not save launch pack');
        } finally {
            setSavingLaunchPack(false);
        }
    };

    useEffect(() => {
        if (!quickAdTarget) return;
        if (currentStep === 1) {
            if (selectedAdAccount?.id === quickAdTarget.ad_account_id) {
                setCurrentStep(2);
            } else if (selectedAdAccount) {
                // AdAccountStep resolved to SOMETHING, but not the target — e.g. the
                // seeded lastSelectedAdAccountId wasn't in the fetched list (token
                // permission gap, pagination) and it silently fell back to the first
                // account instead. Don't wait out the full timeout showing a wrong
                // account as if it were normal — fail fast with a specific reason.
                // Caught in pre-push review (code-auditor: HIGH).
                stopQuickAd("Quick Ad couldn't find that ad account in your list — continuing manually from here.");
            }
        } else if (currentStep === 2 && campaignData?.fbCampaignId) {
            if (campaignData.fbCampaignId === quickAdTarget.fb_campaign_id) {
                setCurrentStep(3);
            } else {
                stopStaleLaunchPack('This launch target no longer matches the selected campaign. Continue manually from here.');
            }
        } else if (currentStep === 3 && adsetData?.fbAdsetId) {
            if (adsetData.fbAdsetId === quickAdTarget.fb_adset_id) {
                setQuickAdResolved({
                    accountName: selectedAdAccount?.name || '',
                    campaignName: campaignData?.name || '',
                    adsetName: adsetData?.name || quickAdTarget.adset_name || '',
                    source: quickAdTarget.source || 'quick-ad',
                });
                setCurrentStep(4);
                clearTimeout(quickAdTimeoutRef.current);
                setQuickAdTarget(null);
            } else {
                stopStaleLaunchPack('This launch target no longer matches the selected ad set. Continue manually from here.');
            }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [quickAdTarget, currentStep, selectedAdAccount, campaignData, adsetData]);

    // ── Drive Launch shortcut (Build Creatives → "Launch from Drive") ───────────
    // Unlike Quick Ad, this has no specific account/campaign/ad set target to match
    // against — Joel hasn't picked anything yet, he just wants to skip re-clicking
    // through Account → Campaign → Ad Set when each one already restores its own
    // last-used selection from cache. So this chain just watches for each step to
    // resolve ANYTHING (cache or context) and advances, rather than waiting for a
    // specific id like Quick Ad does. forceExistingMode is required for Campaign/Ad
    // Set — both default to "new" mode otherwise and never run their cache-restore
    // effect at all (see CampaignStep.jsx / AdSetStep.jsx).
    const [driveLaunchActive, setDriveLaunchActive] = useState(false);
    // Persists past driveLaunchActive being cleared — same reasoning as
    // quickAdResolved above. Unlike Quick Ad, this shortcut has no specific target
    // to name up front, so THIS is the only place Joel ever finds out which
    // account/campaign/ad set he actually landed on (pre-push review, joel-
    // perspective: P0 — a shortcut whose whole point is "don't make me re-pick
    // these" must not also make it invisible what got auto-picked; he juggles
    // multiple niches/ad accounts and could otherwise mass-launch Drive creatives
    // into the wrong one without any visible confirmation).
    const [driveLaunchResolved, setDriveLaunchResolved] = useState(null);
    const [driveRelaunchTarget, setDriveRelaunchTarget] = useState(null);
    const driveLaunchTimeoutRef = useRef(null);

    const stopDriveLaunch = (warningMessage) => {
        clearTimeout(driveLaunchTimeoutRef.current);
        setDriveLaunchActive(current => {
            if (current && warningMessage) showWarning(warningMessage);
            return false;
        });
    };

    useEffect(() => {
        let raw;
        let isWinnersRelaunch = false;
        try {
            raw = localStorage.getItem('pendingDriveRelaunch');
            isWinnersRelaunch = Boolean(raw);
            if (!raw) raw = localStorage.getItem('pendingDriveLaunch');
        } catch {
            raw = null;
        }
        if (!raw) return;
        try {
            localStorage.removeItem('pendingDriveRelaunch');
            localStorage.removeItem('pendingDriveLaunch');
        } catch { /* non-fatal */ }
        // If Quick Ad's own pending flag is ALSO sitting in localStorage (e.g. two
        // tabs, an interrupted navigation), let Quick Ad's exact-match chain own the
        // auto-advance instead of running both — they'd otherwise both react to the
        // same currentStep/context changes with no precedence between them (pre-push
        // review, code-auditor: MEDIUM).
        let quickAdRaw;
        try {
            quickAdRaw = localStorage.getItem('pendingQuickAd');
        } catch {
            quickAdRaw = null;
        }
        if (quickAdRaw) return;
        if (isWinnersRelaunch) {
            try {
                const parsed = JSON.parse(raw);
                if (!parsed?.account_id || !Array.isArray(parsed.drive_file_ids) || !parsed.drive_file_ids.length) {
                    throw new Error('Incomplete Winners relaunch payload');
                }
                // A handoff from a tab that never opened (popup blocked) must not hijack a later visit.
                if (parsed.created_at && Date.now() - Number(parsed.created_at) > 10 * 60 * 1000) {
                    return;
                }
                setDriveRelaunchTarget(parsed);
                localStorage.setItem('lastSelectedAdAccountId', parsed.account_id);
                // The winning ad's own campaign: the Campaign step's last-used restore then selects it.
                if (parsed.campaign_id) localStorage.setItem('lastSelectedCampaignId_' + parsed.account_id, String(parsed.campaign_id));
            } catch {
                showWarning('The Winners relaunch handoff was unreadable. Continue manually below.');
                return;
            }
        }
        setDriveLaunchActive(true);
        driveLaunchTimeoutRef.current = setTimeout(() => {
            stopDriveLaunch("Couldn't auto-resolve an ad account/campaign/ad set — continue manually below.");
        }, DRIVE_LAUNCH_TIMEOUT_MS);
        return () => clearTimeout(driveLaunchTimeoutRef.current);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
        if (!driveLaunchActive) return;
        if (currentStep === 1 && selectedAdAccount) {
            if (driveRelaunchTarget && selectedAdAccount.id !== driveRelaunchTarget.account_id) return;
            setCurrentStep(2);
        } else if (driveRelaunchTarget && currentStep === 2) {
            const targetCampaignId = driveRelaunchTarget.campaign_id ? String(driveRelaunchTarget.campaign_id) : null;
            const files = `${driveRelaunchTarget.drive_file_names?.[0] || 'this winner'}${driveRelaunchTarget.drive_file_ids.length > 1 ? ` and ${driveRelaunchTarget.drive_file_ids.length - 1} more` : ''}`;
            if (targetCampaignId && !campaignData?.fbCampaignId) return; // still restoring; the timeout covers a campaign that never loads
            clearTimeout(driveLaunchTimeoutRef.current);
            setDriveLaunchActive(false);
            if (targetCampaignId && String(campaignData.fbCampaignId) === targetCampaignId) {
                // Same campaign the winner already ran in. Ad set is still the buyer's call (usually a fresh one).
                setCurrentStep(3);
                showSuccess(`${campaignData.name || driveRelaunchTarget.campaign_name || 'The winner\'s campaign'} is preselected. Pick the ad set for ${files}; the creative is preselected on the Creative step.`);
            } else {
                // No known campaign (or it differs): never reuse the last-used one. A winning Limo creative must not
                // land in yesterday's Tree Service ad set, so the buyer picks. Creative step still preselects files.
                showSuccess(`Pick the campaign and ad set for ${files}. The creative is preselected on the Creative step.`);
            }
        } else if (currentStep === 2 && campaignData?.fbCampaignId) {
            setCurrentStep(3);
        } else if (currentStep === 3 && adsetData?.fbAdsetId) {
            // Capture what actually got auto-selected BEFORE landing on Creative —
            // this is the only place Joel can see it, since unlike Quick Ad there's
            // no named target to show up front (pre-push review: both code-auditor
            // and joel-perspective flagged this as BLOCKING/P0 — a shortcut that
            // silently accepts whatever was last cached, with zero confirmation,
            // risks mass-launching Drive creatives into the wrong niche/ad set).
            setDriveLaunchResolved({
                accountName: selectedAdAccount?.name || '',
                campaignName: campaignData?.name || '',
                adsetName: adsetData?.name || '',
                source: driveRelaunchTarget ? 'winners' : 'drive',
            });
            setCurrentStep(4);
            clearTimeout(driveLaunchTimeoutRef.current);
            setDriveLaunchActive(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [driveLaunchActive, driveRelaunchTarget, currentStep, selectedAdAccount, campaignData, adsetData]);

    // "Chunky flow" (Joel, 2026-11-18): the launcher opened on a full page whose only job was confirming the
    // account he used last time. When a fresh wizard restores that remembered account, go straight to Campaign;
    // the account stays named in the header breadcrumb and the step list, one click from changing it.
    // Runs at most once per visit (a ref, not state), so Back to Account never bounces forward again, and
    // only for the account last confirmed in this wizard: a first-time default still asks.
    // Quick Ad, Launch Pack and Drive launches own their own advancing and are left alone.
    const accountAutoSkipDone = useRef(currentStep !== 1 || furthestStepReached > 1 || pendingLaunchIntent);
    // Ids from the live account list (set by AdAccountStep once it loads). Until then the account may be a
    // restored draft's copy that was revoked since, so no skip.
    const [liveAccountIds, setLiveAccountIds] = useState(null);
    useEffect(() => {
        if (accountAutoSkipDone.current) return;
        if (currentStep !== 1 || driveLaunchActive || quickAdTarget) {
            accountAutoSkipDone.current = true;
            return;
        }
        if (!selectedAdAccount?.id || !liveAccountIds) return;
        accountAutoSkipDone.current = true;
        if (!liveAccountIds.has(selectedAdAccount.id)) return;
        if (safeLocalStorageGet(LAUNCHER_ACCOUNT_KEY) !== selectedAdAccount.id) return;   // only an account confirmed here before
        if (selectedAdAccount.status != null && selectedAdAccount.status !== 1) return;     // disabled account: let him see it
        setCurrentStep(2);
    }, [currentStep, selectedAdAccount?.id, selectedAdAccount?.status, liveAccountIds, driveLaunchActive, quickAdTarget]);

    const steps = [
        { id: 1, label: 'Account', icon: CreditCard, description: 'Choose which Meta ad account to build in.' },
        { id: 2, label: 'Campaign', icon: Target, description: 'Pick an existing campaign or create a new one.' },
        { id: 3, label: 'Ad Set', icon: Users, description: 'Pick an existing ad set or create a new one.' },
        { id: 4, label: 'Creative', icon: ImageIcon, description: 'Add media, copy, and destination details.' },
        { id: 5, label: 'Review', icon: Megaphone, description: 'Check every ad before it reaches Meta.' },
        { id: 6, label: 'Launch', icon: CheckCircle2, description: 'Campaign is paused; ad sets and ads are ready.' },
    ];

    // Manual navigation always wins over the auto-advance chain — the instant Joel
    // clicks Next/Back himself, Quick Ad steps aside rather than racing his click
    // (pre-push review: MEDIUM — an in-flight auto-advance effect could otherwise
    // fire alongside a manual step change and produce a confusing double-jump, or
    // a stale timeout toast for a "failure" that was actually just Joel taking over).
    const handleNext = () => {
        if (quickAdTarget) stopQuickAd(null);
        if (driveLaunchActive) stopDriveLaunch(null);
        // The account someone confirmed in this wizard, kept apart from lastSelectedAdAccountId (Campaign
        // Performance and Create Ads write that one too, so viewing another account must not change where
        // the next launch goes).
        if (currentStep === 1 && selectedAdAccount?.id) safeLocalStorageSet(LAUNCHER_ACCOUNT_KEY, selectedAdAccount.id);
        if (currentStep < steps.length) {
            setCurrentStep(currentStep + 1);
        }
    };

    const handleBack = () => {
        if (quickAdTarget) stopQuickAd(null);
        if (driveLaunchActive) stopDriveLaunch(null);
        if (currentStep > 1) {
            if (currentStep === 6) setLaunchReceipt(null);
            setCurrentStep(currentStep - 1);
        }
    };

    // Lets Joel jump directly to any step already reached (e.g. Creative after
    // briefly checking Campaign) instead of clicking Back/Next repeatedly. The
    // step data lives in CampaignContext, so moving around the rail does not
    // discard the saved selections. Future, never-visited steps remain locked.
    const goToStep = (stepId) => {
        if (stepId > furthestStepReached) return;
        if (quickAdTarget) stopQuickAd(null);
        if (driveLaunchActive) stopDriveLaunch(null);
        if (currentStep === 6) setLaunchReceipt(null);
        setCurrentStep(stepId);
    };

    const prepareNextBatch = () => {
        // Keep the selected target, but drop the completed review rows. A new
        // batch must be deliberately generated from Creative, never look like
        // a replay of the Meta objects confirmed by the receipt.
        setLaunchReceipt(null);
        setAdsData([]);
        setLaunchSummary(prev => ({ ...prev, totalAds: null, readyCount: null, warningCount: null, excludedCount: null }));
        setCurrentStep(4);
    };

    // Full reset for a brand-new campaign/ad set build: unlike "Start a new batch"
    // (which keeps the campaign + ad set and returns to Creative), this clears the
    // receipt and the in-progress wizard state and lands on the first step. The
    // last-used ad account (and last-used campaign/ad set suggestions) are
    // intentionally kept as convenience defaults.
    const startNewCampaign = () => {
        if (quickAdTarget) stopQuickAd(null);
        if (driveLaunchActive) stopDriveLaunch(null);
        setQuickAdResolved(null);
        setDriveLaunchResolved(null);
        setLaunchReceipt(null);
        discardLaunchDraft();
        setFormData({ adAccountId: null, campaignId: null, adSetId: null, creativeId: null });
        setBatchMode('combinations');
        setFurthestStepReached(1);
        setCurrentStep(1);
    };

    // A receipt is immutable evidence of the batch just created, so its account
    // must win over any mutable wizard selection that may resolve after refresh.
    const selectedAdsManagerAccountId = launchReceipt?.accountId || selectedAdAccount?.accountId || selectedAdAccount?.id;
    const adsManagerHref = selectedAdsManagerAccountId
        ? `https://adsmanager.facebook.com/adsmanager/manage/ads?act=${encodeURIComponent(String(selectedAdsManagerAccountId).replace(/^act_/, ''))}`
        : 'https://adsmanager.facebook.com/adsmanager/manage/ads';

    const receiptAdSetTargets = launchReceipt?.adSetTargets?.length
        ? launchReceipt.adSetTargets
        : [{ id: adsetData?.fbAdsetId || null, name: launchReceipt?.adsetName || adsetData?.name || 'Ad set not recorded' }];
    // The launcher has its own account picker, while Campaign Performance uses
    // the app-wide account scope. Carry the receipt's account across explicitly
    // so a post-launch review cannot silently open a different account. When
    // exactly one ad set was used, Campaign Performance can also expand and
    // scroll to that precise row. This only changes client-side navigation.
    const receiptAdSetId = receiptAdSetTargets.length === 1 ? receiptAdSetTargets[0]?.id : null;
    const campaignPerformanceParams = new URLSearchParams();
    if (selectedAdsManagerAccountId) campaignPerformanceParams.set('accountId', selectedAdsManagerAccountId);
    if (receiptAdSetId) campaignPerformanceParams.set('adsetId', receiptAdSetId);
    const campaignPerformanceHref = `/campaign-performance${campaignPerformanceParams.size ? `?${campaignPerformanceParams.toString()}` : ''}`;
    const receiptCreatedAds = Array.isArray(launchReceipt?.createdAds) ? launchReceipt.createdAds : [];
    const receiptVisibleAds = receiptCreatedAds.slice(0, 10);
    const receiptPageName = launchReceipt?.pageName || creativeData?.pageName || creativeData?.pageId || null;
    const receiptDestinationUrl = launchReceipt?.destinationUrl || creativeData?.websiteUrl || null;
    const receiptCreatedDate = launchReceipt?.createdAt ? new Date(launchReceipt.createdAt) : null;
    const receiptCreatedAt = receiptCreatedDate && !Number.isNaN(receiptCreatedDate.getTime())
        ? receiptCreatedDate.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
        : null;

    const copyLaunchReceipt = async () => {
        const lines = [
            ...(receiptCreatedAt ? [`Created: ${receiptCreatedAt} (requested hierarchy applied; verify effective delivery status in Ads Manager)`] : []),
            `Account: ${launchReceipt?.accountName || selectedAdAccount?.name || 'Not recorded'}`,
            `Campaign: ${launchReceipt?.campaignName || campaignData?.name || 'Not recorded'}${launchReceipt?.campaignId ? ` (${launchReceipt.campaignId})` : ''}`,
            ...(receiptPageName ? [`Facebook Page: ${receiptPageName}${launchReceipt?.pageId && launchReceipt.pageId !== receiptPageName ? ` (${launchReceipt.pageId})` : ''}`] : []),
            ...(receiptDestinationUrl ? [`Destination URL: ${receiptDestinationUrl}`] : []),
            ...receiptAdSetTargets.map(target => `Ad set: ${target.name}${target.id ? ` (${target.id})` : ''}`),
            ...receiptCreatedAds.map(ad => `Ad: ${ad.name}${ad.placement ? ` [${ad.placement}]` : ''}${ad.id ? ` (${ad.id})` : ''}`),
        ];
        try {
            await navigator.clipboard.writeText(lines.join('\n'));
            showSuccess('Launch receipt copied');
        } catch {
            showWarning('Could not copy the launch receipt. Use the names and IDs shown here in Ads Manager.');
        }
    };

    return (
        <div className="max-w-[1400px] mx-auto space-y-6">
            {/* Context header — title stays put, but the breadcrumb below it is what
                keeps account/campaign/ad set visible for the rest of the flow instead of
                only during Step 1. Each crumb only appears once its step is behind us
                (isCompleted), and clicking one jumps back via the existing goToStep. */}
            <div>
                <h1 className="text-2xl font-semibold text-gray-900 mb-2 flex items-center gap-3">
                    <Megaphone size={24} className="text-gray-900" />
                    Launch Ads
                </h1>
                {(selectedAdAccount || campaignData?.name || adsetData?.name) && currentStep > 1 ? (
                    <div className="flex items-center gap-1.5 text-sm flex-wrap">
                        {selectedAdAccount && (
                            <button
                                type="button"
                                onClick={() => goToStep(1)}
                                className="rounded-md px-1.5 py-0.5 font-medium text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-colors"
                            >
                                {selectedAdAccount.name}
                            </button>
                        )}
                        {currentStep > 2 && campaignData?.name && (
                            <>
                                <span className="text-gray-300">/</span>
                                <button
                                    type="button"
                                    onClick={() => goToStep(2)}
                                    className="rounded-md px-1.5 py-0.5 font-medium text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-colors"
                                >
                                    {campaignData.name}
                                </button>
                            </>
                        )}
                        {currentStep > 3 && adsetData?.name && (
                            <>
                                <span className="text-gray-300">/</span>
                                <button
                                    type="button"
                                    onClick={() => goToStep(3)}
                                    className="rounded-md px-1.5 py-0.5 font-medium text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-colors"
                                >
                                    {adsetData.name}
                                </button>
                            </>
                        )}
                    </div>
                ) : (
                    <p className="text-gray-600">Create and manage your Facebook ad campaigns</p>
                )}
            </div>

            {/* Quick Ad auto-advance banner — shown only while the auto-select chain
                from CampaignPerformance's "Quick Ad" button is still resolving. Names
                the step it's on (out of 3) so an 8-second wait reads as progress, not
                a frozen page. */}
            {quickAdTarget && (
                <div className="flex items-center gap-2 bg-teal-50 border border-teal-200 rounded-lg px-4 py-3 text-sm text-teal-800">
                    <RefreshCw size={15} className="animate-spin flex-shrink-0" />
                    <span>
                        <strong>{quickAdTarget.source === 'launch-pack' ? 'Launch Pack' : 'Quick Ad'}:</strong> loading step {Math.min(currentStep, 3)} of 3
                        ({['ad account', 'campaign', 'ad set'][Math.min(currentStep, 3) - 1]})
                        {quickAdTarget.adset_name ? <> for <strong>{quickAdTarget.adset_name}</strong></> : ''} —
                        you'll land on Creative in a moment.
                    </span>
                </div>
            )}

            {/* Drive Launch shortcut banner — same shape as Quick Ad's above. Deliberately
                does NOT say "last-used" — AdAccountStep silently falls back to the first
                fetched account when there's no cache hit, so this can't promise it's
                restoring anything specific, only that it's resolving each step for you
                (pre-push review, code-auditor: HIGH — banner text must not claim more
                than the mechanism can back up). The persistent breadcrumb below is what
                lets Joel actually verify it before he builds or launches anything. */}
            {driveLaunchActive && (
                <div className="flex items-center gap-2 bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-sm text-blue-800">
                    <RefreshCw size={15} className="animate-spin flex-shrink-0" />
                    <span>
                        <strong>Launch from Drive:</strong> resolving step {Math.min(currentStep, 3)} of 3
                        ({['ad account', 'campaign', 'ad set'][Math.min(currentStep, 3) - 1]}) —
                        you'll land on Creative in a moment.
                    </span>
                </div>
            )}

            {restoredDraftNotice && currentStep < 6 && !quickAdResolved && !driveLaunchActive && (
                <div className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="alert">
                    <p className="font-semibold">
                        Restored an unfinished launch{restoredDraftNotice.savedAt ? ` from ${new Date(restoredDraftNotice.savedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}.
                    </p>
                    <p className="mt-1 text-xs">
                        {restoredDraftNotice.accountName || 'No ad account'}
                        {' → '}{restoredDraftNotice.campaignName || 'no campaign'}
                        {' → '}{restoredDraftNotice.adsetName || 'no ad set'}
                        {` · ${restoredDraftNotice.creativeCount} creative${restoredDraftNotice.creativeCount === 1 ? '' : 's'}`}
                        {restoredDraftNotice.adCount ? ` · ${restoredDraftNotice.adCount} ad${restoredDraftNotice.adCount === 1 ? '' : 's'} built` : ''}.
                        {' '}The campaign and ad set may have changed in Ads Manager since — confirm the target on the Review step before launching.
                    </p>
                    {restoredDraftNotice.localFileCount > 0 && (
                        <p className="mt-1 text-xs font-medium text-red-700">
                            {restoredDraftNotice.localFileCount} uploaded file{restoredDraftNotice.localFileCount === 1 ? '' : 's'} could not survive the refresh and must be re-uploaded (Drive creatives are unaffected).
                        </p>
                    )}
                    <div className="mt-2 flex gap-2">
                        <button type="button" onClick={dismissRestoredDraft} className="rounded-md bg-gray-900 px-3 py-1 text-xs font-semibold text-white hover:bg-black">Keep draft</button>
                        <button
                            type="button"
                            onClick={() => {
                                discardLaunchDraft();
                                setCurrentStep(1);
                                setFurthestStepReached(1);
                                setBatchMode('combinations');
                                setFormData({ adAccountId: null, campaignId: null, adSetId: null, creativeId: null });
                            }}
                            className="rounded-md border border-amber-400 bg-white px-3 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100"
                        >
                            Discard and start over
                        </button>
                    </div>
                </div>
            )}

            {/* Persistent breadcrumb — this is what actually answers "which account/
                campaign/ad set did Quick Ad land me on," which the transient banner
                above (gone the instant it resolves) doesn't. Stays visible through
                Creative/Bulk Ads/Review so Joel never has to guess before he builds or
                launches against it. Caught in pre-push review (joel-perspective: P0). */}
            {quickAdResolved && currentStep >= 4 && (
                <div className="flex items-center justify-between gap-2 bg-teal-50 border border-teal-200 rounded-lg px-4 py-2.5 text-xs text-teal-800">
                    <span className="flex items-center gap-2 min-w-0">
                        <CheckCircle2 size={14} className="flex-shrink-0" />
                        <span>
                            <strong>{quickAdResolved.source === 'launch-pack' ? 'Launch Pack' : 'Quick Ad'}</strong> loaded: {quickAdResolved.accountName || 'this account'}
                            {' → '}{quickAdResolved.campaignName || 'this campaign'}
                            {' → '}{quickAdResolved.adsetName || 'this ad set'}
                        </span>
                    </span>
                    {quickAdResolved.source === 'launch-pack' && (
                        <button
                            type="button"
                            onClick={() => { setLaunchReceipt(null); setQuickAdResolved(null); setCurrentStep(1); }}
                            className="font-semibold underline shrink-0 hover:text-teal-900"
                        >
                            Not right? Switch
                        </button>
                    )}
                </div>
            )}

            {/* Same idea for Drive Launch — no target was named up front, so this is
                the first and only place Joel sees what got auto-selected. Includes a
                one-click way to back out to Step 1 in case it's the wrong niche/ad
                account, rather than making him hunt for the right collapsed step header
                (pre-push review, joel-perspective: P0/P2). */}
            {driveLaunchResolved && currentStep >= 4 && (
                <div className="flex items-center justify-between gap-2 bg-blue-50 border border-blue-200 rounded-lg px-4 py-2.5 text-xs text-blue-800">
                    <span className="flex items-center gap-2">
                        <CheckCircle2 size={14} className="flex-shrink-0" />
                        <strong>Launch from Drive</strong> loaded: {driveLaunchResolved.accountName || 'this account'}
                        {' → '}{driveLaunchResolved.campaignName || 'this campaign'}
                        {' → '}{driveLaunchResolved.adsetName || 'this ad set'}
                    </span>
                    <button
                        type="button"
                        onClick={() => { setLaunchReceipt(null); setDriveLaunchResolved(null); setCurrentStep(1); }}
                        className="font-semibold underline shrink-0 hover:text-blue-900"
                    >
                        Not right? Switch
                    </button>
                </div>
            )}

            {currentStep >= 4 && selectedAdAccount?.id && campaignData?.fbCampaignId && adsetData?.fbAdsetId && (
                <div className="flex justify-end -mt-3">
                    <button
                        type="button"
                        onClick={saveCurrentLaunchPack}
                        disabled={savingLaunchPack}
                        className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold text-blue-700 hover:bg-blue-50 disabled:cursor-wait disabled:opacity-60"
                    >
                        <BookmarkPlus size={14} />
                        {savingLaunchPack ? 'Saving…' : 'Save this launch target'}
                    </button>
                </div>
            )}

            {/* Launcher shell — two regions: a left sidebar (step rail + Launch
                Plan stacked, desktop only) and the current workspace (center,
                unchanged step components). Launch Plan used to be its own
                260px/44px right-hand rail competing with the workspace for
                width — on the Creative step that squeezed the ad list+detail
                grid below its real minimum width and the detail preview
                overflowed past the workspace card's border (Steve's call,
                2026-09-23, "spacing cannot be an issue" for a 50-100 ad
                launch). Moving Launch Plan under Launch Steps gives the
                workspace the full remaining width, and the reclaimed
                right-hand space is exactly where the ad-detail preview now
                sits. Mobile keeps the horizontal progress bar below since a
                vertical rail doesn't fit a narrow screen; Launch Plan simply
                stacks full-width above the workspace there via `contents`. */}
            <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[200px_minmax(0,1fr)]">
                {/* Left column: step rail + Launch Plan. `contents` on mobile
                    un-wraps these so each stacks as its own full-width row;
                    lg:flex turns the wrapper into a real sticky column. */}
                <div className="contents lg:flex lg:flex-col lg:gap-5 lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto">
                    {/* Desktop step rail */}
                    <div className="hidden lg:block bg-white rounded-xl shadow-sm border border-gray-200 p-4">
                        <div className="text-xs font-semibold text-gray-400 mb-3">Launch Steps</div>
                        <ol className="space-y-1">
                            {steps.map((step) => {
                                const isVisited = step.id <= furthestStepReached;
                                const isCurrent = step.id === currentStep;
                                const isBlocked = !isVisited;
                                return (
                                    <li key={step.id}>
                                        <button
                                            type="button"
                                            onClick={() => goToStep(step.id)}
                                            disabled={!isVisited}
                                            title={isBlocked
                                                ? 'Complete the steps above first'
                                                : isVisited && !isCurrent
                                                    ? `Edit ${step.label} — your current selections stay saved`
                                                    : undefined}
                                            aria-label={isVisited && !isCurrent ? `Edit ${step.label}; current selections stay saved` : step.label}
                                            className={`w-full flex items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${isCurrent ? 'bg-gray-100 border border-gray-200' : isVisited ? 'hover:bg-gray-50 cursor-pointer' : 'cursor-default'}`}
                                        >
                                            <span className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${isVisited ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-400'}`}>
                                                {isVisited && !isCurrent ? <Check size={14} /> : <step.icon size={13} />}
                                            </span>
                                            <span className="min-w-0">
                                                <span className={`block text-sm font-medium ${isCurrent ? 'text-gray-900' : isVisited ? 'text-gray-700' : 'text-gray-400'}`}>
                                                    {step.label}
                                                </span>
                                                {isCurrent && (
                                                    <span className="block text-xs text-gray-600 mt-0.5">{step.description}</span>
                                                )}
                                            </span>
                                        </button>
                                    </li>
                                );
                            })}
                        </ol>
                    </div>

                    {/* The plan is pre-launch guidance. Once Meta has confirmed
                        completion, the receipt is the single source of truth. */}
                    {currentStep < 6 && (
                        <div className={`min-w-0 bg-white rounded-xl border border-gray-200 shadow-sm ${isLaunchPlanExpanded ? 'p-4' : 'p-2'}`}>
                            <LaunchSummaryPanel
                                currentStep={currentStep}
                                batchMode={batchMode}
                                selectedAdAccount={selectedAdAccount}
                                campaignData={campaignData}
                                adsetData={adsetData}
                                creativeData={creativeData}
                                launchSummary={launchSummary}
                                isExpanded={isLaunchPlanExpanded}
                                onToggle={() => setIsLaunchPlanExpanded(expanded => !expanded)}
                            />
                        </div>
                    )}
                </div>

                {/* Mobile compact progress bar — same step data, horizontal layout,
                    the only form that fits a narrow screen without a redesign. */}
                <div className="lg:hidden bg-white rounded-xl shadow-sm border border-gray-200 p-4">
                    <div className="flex justify-between items-center relative">
                        <div className="absolute top-1/2 left-0 w-full h-1 bg-gray-100 -z-10 rounded-full" />
                        <div
                            className="absolute top-1/2 left-0 h-1 bg-gray-900 -z-10 rounded-full transition-all duration-500 ease-in-out"
                            style={{ width: `${((currentStep - 1) / (steps.length - 1)) * 100}%` }}
                        />
                        {steps.map((step) => {
                            const isVisited = step.id <= furthestStepReached;
                            const isCurrent = step.id === currentStep;
                            return (
                                <button
                                    key={step.id}
                                    type="button"
                                    onClick={() => goToStep(step.id)}
                                    disabled={!isVisited}
                                    className={`flex flex-col items-center gap-2 bg-white px-2 ${isVisited ? 'cursor-pointer' : 'cursor-default'}`}
                                >
                                    <div
                                        className={`w-10 h-10 rounded-full flex items-center justify-center transition-all duration-300 ${isVisited
                                            ? 'bg-gray-900 text-white shadow-md scale-110'
                                            : 'bg-gray-100 text-gray-400'
                                            } ${isVisited && !isCurrent ? 'hover:scale-125' : ''}`}
                                        >
                                        {isVisited && !isCurrent ? (
                                            <CheckCircle2 size={20} />
                                        ) : (
                                            <step.icon size={20} />
                                        )}
                                    </div>
                                    <span
                                        className={`text-sm font-medium transition-colors duration-300 ${isCurrent ? 'text-gray-900' : 'text-gray-500'
                                            }`}
                                    >
                                        {step.label}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                </div>

                {/* Center: current workspace — unchanged step components, just wrapped */}
                <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-6">
                {/* Step Content */}
                {currentStep > 1 && currentStep < 6 && selectedAdAccount && (
                    <div className="-mt-1 mb-5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm">
                        <span className="text-gray-600">
                            Launching into <span className="font-semibold text-gray-900">{selectedAdAccount.name}</span>
                            <span className="ml-1.5 text-xs text-gray-500">{selectedAdAccount.accountId ? `act_${String(selectedAdAccount.accountId).replace(/^act_/, '')}` : selectedAdAccount.id}</span>
                        </span>
                        <button type="button" onClick={() => goToStep(1)} className="text-sm font-semibold text-blue-600 underline-offset-2 hover:underline">Change account</button>
                    </div>
                )}
                <div className="min-h-[400px]">
                    {currentStep === 1 && (
                        <AdAccountStep
                            selectedAccount={formData.adAccountId}
                            onAccountSelect={(id) => setFormData({ ...formData, adAccountId: id })}
                            onNext={handleNext}
                            targetAccountId={driveRelaunchTarget?.account_id || null}
                            onAccountsLoaded={accounts => setLiveAccountIds(new Set(accounts.map(account => account.id)))}
                        />
                    )}
                    {currentStep === 2 && (
                        <CampaignStep
                            adAccountId={formData.adAccountId}
                            selectedCampaign={formData.campaignId}
                            onCampaignSelect={(id) => setFormData({ ...formData, campaignId: id })}
                            onNext={handleNext}
                            onBack={handleBack}
                            forceExistingMode={Boolean(quickAdTarget) || driveLaunchActive}
                            freshSession={freshSession || Boolean(driveRelaunchTarget && !driveRelaunchTarget.campaign_id)}
                        />
                    )}
                    {currentStep === 3 && (
                        <AdSetStep
                            adAccountId={formData.adAccountId}
                            campaignId={formData.campaignId}
                            selectedAdSet={formData.adSetId}
                            onAdSetSelect={(id) => setFormData({ ...formData, adSetId: id })}
                            onNext={handleNext}
                            onBack={handleBack}
                            forceExistingMode={Boolean(quickAdTarget) || driveLaunchActive}
                            freshSession={freshSession || Boolean(driveRelaunchTarget && !driveRelaunchTarget.campaign_id)}
                        />
                    )}
                    {currentStep === 4 && (
                        <div>
                            <BatchModeToggle batchMode={batchMode} setBatchMode={handleBatchModeChange} />
                            <AdCreativeStep
                                adAccountId={formData.adAccountId}
                                selectedCreative={formData.creativeId}
                                onCreativeSelect={(id) => setFormData({ ...formData, creativeId: id })}
                                onNext={handleNext}
                                onBack={handleBack}
                                mode={batchMode}
                                preferLaunchReady={Boolean(driveLaunchResolved) && !driveRelaunchTarget}
                                driveRelaunch={driveRelaunchTarget}
                            />
                        </div>
                    )}
                    {currentStep === 5 && (
                        <div>
                            {batchMode === 'combinations' ? (
                                <BulkAdCreation
                                    onNext={handleNext}
                                    onBack={handleBack}
                                />
                            ) : (
                                <BulkMatchImport
                                    onNext={handleNext}
                                    onBack={handleBack}
                                />
                            )}
                        </div>
                    )}
                    {currentStep === 6 && (
                        <div className="mx-auto max-w-2xl py-8">
                            <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-6 text-center">
                                <CheckCircle2 className="mx-auto mb-4 text-emerald-600" size={56} />
                                <p className="text-xs font-bold tracking-[0.16em] text-emerald-700">Launch receipt</p>
                                <h2 className="mt-2 text-2xl font-semibold text-gray-900">Launch completed</h2>
                                <p className="mx-auto mt-3 max-w-xl text-sm leading-6 text-gray-700">
                                    For a new campaign, the campaign is requested paused while new ad sets and ads are ready beneath it. Existing campaigns and ad sets preserve their selected delivery state. Verify the hierarchy in Ads Manager before spending.
                                </p>
                            </div>

                            <div className="mt-5 rounded-xl border border-gray-200 bg-white p-5">
                                <div className="grid gap-4 sm:grid-cols-2">
                                    <div>
                                        <p className="text-xs font-semibold text-gray-400">Created</p>
                                        <p className="mt-1 text-2xl font-bold text-gray-900">{launchReceipt?.createdAdCount ?? launchSummary.totalAds ?? '—'} ads</p>
                                        <p className="mt-1 text-xs text-gray-500">
                                            {launchReceipt?.createdAdSetCount != null
                                                ? `${launchReceipt.createdAdSetCount} ${launchReceipt.createdAdSetCount === 1 ? 'ad set' : 'ad sets'} used`
                                                : 'Meta delivery paused'}
                                        </p>
                                    </div>
                                    <div>
                                        <p className="text-xs font-semibold text-gray-400">Target</p>
                                        <p className="mt-1 truncate text-sm font-semibold text-gray-900" title={launchReceipt?.accountName || selectedAdAccount?.name}>{launchReceipt?.accountName || selectedAdAccount?.name || 'Selected ad account'}</p>
                                        <p className="mt-1 truncate text-xs text-gray-600" title={launchReceipt?.campaignName || campaignData?.name}>{launchReceipt?.campaignName || campaignData?.name || 'Campaign not recorded'}{launchReceipt?.campaignId ? ` · ${launchReceipt.campaignId}` : ''}</p>
                                    </div>
                                </div>
                                {receiptCreatedAt && <p className="mt-4 border-t border-gray-100 pt-4 text-xs text-gray-500">Created {receiptCreatedAt} · Requested delivery states were sent to Meta; verify effective campaign, ad-set, and ad status in Ads Manager.</p>}
                                {(receiptPageName || receiptDestinationUrl) && <div className="mt-4 grid gap-3 border-t border-gray-100 pt-4 text-xs sm:grid-cols-2"><div><p className="font-semibold text-gray-400">Facebook Page</p><p className="mt-1 break-words font-medium text-gray-800">{receiptPageName || 'Not recorded'}{launchReceipt?.pageId && launchReceipt.pageId !== receiptPageName ? ` · ${launchReceipt.pageId}` : ''}</p></div><div><p className="font-semibold text-gray-400">Destination URL</p><p className="mt-1 break-all font-medium text-gray-800">{receiptDestinationUrl || 'Not recorded'}</p></div></div>}
                                <div className="mt-4 border-t border-gray-100 pt-4">
                                    <div className="flex items-center justify-between gap-3"><p className="text-xs font-semibold text-gray-400">Ad sets to verify</p><button type="button" onClick={copyLaunchReceipt} className="text-xs font-semibold text-blue-600 hover:text-blue-700">Copy full receipt</button></div>
                                    <div className="mt-2 space-y-1.5">
                                        {receiptAdSetTargets.map(target => <div key={`${target.id || 'no-id'}-${target.name}`} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 rounded-md bg-gray-50 px-3 py-2 text-xs"><span className="font-medium text-gray-800">{target.name}</span>{target.id && <span className="font-mono text-gray-500">{target.id}</span>}</div>)}
                                    </div>
                                </div>
                                {receiptCreatedAds.length > 0 && (
                                    <div className="mt-4 border-t border-gray-100 pt-4">
                                        <div className="flex items-center justify-between gap-3"><p className="text-xs font-semibold text-gray-400">Ads created</p><span className="text-xs text-gray-500">{receiptCreatedAds.length}</span></div>
                                        <div className="mt-2 max-h-52 space-y-1.5 overflow-y-auto pr-1">
                                            {receiptVisibleAds.map((ad, index) => <div key={`${ad.id || ad.name || 'ad'}-${index}`} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 rounded-md bg-gray-50 px-3 py-2 text-xs"><span className="min-w-0 font-medium text-gray-800">{ad.name || `Ad ${index + 1}`}</span><span className="text-gray-500">{ad.placement || 'Placement not recorded'}</span>{ad.id && <span className="font-mono text-gray-500">{ad.id}</span>}</div>)}
                                        </div>
                                        {receiptCreatedAds.length > receiptVisibleAds.length && <p className="mt-2 text-xs text-gray-500">Showing the first {receiptVisibleAds.length}; copy the receipt for all {receiptCreatedAds.length} ad names and IDs.</p>}
                                    </div>
                                )}
                                <div className="mt-5 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                                    Next: review the exact campaign, ad set, ad names, placements, and effective statuses in Ads Manager, then activate only when ready.
                                </div>
                            </div>

                            {/* One primary action; the rest are quieter links (Joel, 2026-11-18: "chunky"). */}
                            <div className="mt-5 flex flex-col items-center gap-3">
                                <a href={adsManagerHref} target="_blank" rel="noreferrer" className="inline-flex items-center justify-center gap-2 rounded-lg bg-gray-900 px-5 py-2.5 text-sm font-semibold text-white hover:bg-black">
                                    Open Ads Manager
                                </a>
                                <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-sm">
                                    <Link to={campaignPerformanceHref} className="font-semibold text-blue-600 underline-offset-2 hover:text-blue-700 hover:underline">
                                        {receiptAdSetId ? 'Review created ad set' : 'Open Campaign Performance'}
                                    </Link>
                                    <button type="button" onClick={prepareNextBatch} className="font-semibold text-blue-600 underline-offset-2 hover:text-blue-700 hover:underline">
                                        Start a new batch
                                    </button>
                                    <button type="button" onClick={startNewCampaign} className="font-semibold text-blue-600 underline-offset-2 hover:text-blue-700 hover:underline">
                                        Start a new campaign
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}
                </div>
                </div>
            </div>
        </div>
    );
};

const FacebookCampaignWizard = () => (
    <CampaignProvider>
        <FacebookCampaignWizardInner />
    </CampaignProvider>
);

export default FacebookCampaignWizard;
