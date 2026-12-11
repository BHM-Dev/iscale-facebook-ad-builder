import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { ChevronRight, ChevronLeft, Sparkles, Check, Image, FileText, Briefcase, Package, Users, Zap, Copy, CheckCircle, Upload, RefreshCw, TrendingUp, ExternalLink, X, Globe, Star, AlertTriangle } from 'lucide-react';
import { useNavigate, Link } from 'react-router-dom';
import { useBrands } from '../context/BrandContext';
import { useToast } from '../context/ToastContext';
import { useAuth } from '../context/AuthContext';
import BrandSelectionStep from '../components/steps/BrandSelectionStep';
import ProductSelectionStep from '../components/steps/ProductSelectionStep';
import ProfileSelectionStep from '../components/steps/ProfileSelectionStep';
import { safeSessionStorageGet, safeSessionStorageRemove, safeSessionStorageSet, safeLocalStorageGet, safeLocalStorageSet } from '../lib/safeLocalStorage';
import { AD_REMIX_DRAFT_SESSION_KEY } from '../lib/launchDraft';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:8000/api/v1';

// Meta CDN image URLs held in blueprint/prefillSource expire within minutes to
// hours (see CLAUDE.md), so an old draft would hand the generate step a dead URL.
const AD_REMIX_DRAFT_MAX_AGE_MS = 30 * 60 * 1000;

// Facebook Page was cached under one bare global key here (`lastUsedPageId`), shared across
// every ad set. AdRemix has no ad-account switcher, but different ad sets can still point at
// different Pages (e.g. DailyInsurance.News vs. ResourceHelponline — see CLAUDE.md) — same
// stale-cache risk already fixed for ad account in PushToMetaModal.jsx/BatchPushModal.jsx,
// scoped here to the ad set instead since that's the granularity Pages are actually fetched at.
function pageStorageKey(adsetId) {
    return adsetId ? `lastUsedPageId_${adsetId}` : null;
}

const restoreAdRemixDraft = () => {
    // A fresh handoff (Remix drawer, template, research, upload) builds its own
    // state. Layering it over a restored draft would leave the old ad's campaign,
    // ad set, URL, brand and concepts attached to the new one.
    try {
        if (['pendingRemixCreative', 'pendingWinningAdTemplate', 'pendingResearchInspiration', 'pendingUploadedInspiration']
            .some(key => localStorage.getItem(key))) {
            safeSessionStorageRemove(AD_REMIX_DRAFT_SESSION_KEY);
            return {};
        }
    } catch { /* storage unavailable: fall through to the normal restore */ }
    const stored = safeSessionStorageGet(AD_REMIX_DRAFT_SESSION_KEY);
    if (!stored) return {};
    try {
        const draft = JSON.parse(stored);
        if (!draft || typeof draft !== 'object') return {};
        const savedAt = Date.parse(draft.savedAt || '');
        if (!Number.isFinite(savedAt) || Date.now() - savedAt > AD_REMIX_DRAFT_MAX_AGE_MS) {
            safeSessionStorageRemove(AD_REMIX_DRAFT_SESSION_KEY);
            return {};
        }
        return draft;
    } catch {
        safeSessionStorageRemove(AD_REMIX_DRAFT_SESSION_KEY);
        return {};
    }
};

const formatResearchAngle = (angle) => {
    if (!angle) return '';
    return angle
        .replace(/_/g, ' ')
        .replace(/\b\w/g, char => char.toUpperCase());
};

function SourceAdReferenceCard({ researchInspiration, uploadedInspiration, onDismiss }) {
    const source = researchInspiration || uploadedInspiration;
    if (!source) return null;
    const imageUrl = source.mediaUrl || source.thumbnailUrl || source.imageUrl;
    const strategy = [
        ['Hook', source.hook_type],
        ['Persona', source.persona],
        ['Promise', source.promise],
        ['Proof', source.proof_type],
        ['Funnel', source.funnel_stage],
        ['Pacing', source.pacing],
        ['Numbers/$', source.numbers_used],
    ].filter(([, value]) => value);
    return (
        <div className="rounded-xl border border-indigo-100 bg-indigo-50/40 p-3 space-y-3">
            <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold text-indigo-700">{researchInspiration ? 'Research reference' : 'Source ad'}</div>
                <div className="flex items-center gap-2">
                    {source.adLink && <a href={source.adLink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-800" title="Open original ad"><ExternalLink size={11} />Open</a>}
                    {/* Only dismiss/clear control for this card — the old
                        per-source top banners each had their own X button;
                        removing them (see comment above the render site) left
                        the research path with no way to clear the reference
                        mid-build except a full wizard reset (joel-perspective
                        pre-push review, P1). This restores that, in one place
                        for both sources. */}
                    <button
                        type="button"
                        onClick={onDismiss}
                        className="text-indigo-400 hover:text-indigo-600"
                        aria-label="Dismiss source ad reference"
                        title="Dismiss reference"
                    >
                        <X size={13} />
                    </button>
                </div>
            </div>
            {imageUrl ? <img src={imageUrl} alt="Competitor source ad" className="w-full max-h-56 rounded-lg bg-gray-100 object-contain" /> : <div className="rounded-lg border border-dashed border-indigo-200 bg-white px-3 py-5 text-center text-xs text-gray-400">No source image stored</div>}
            <div>
                <div className="text-xs font-semibold text-gray-500">{source.advertiser || source.fileName || 'Reference creative'}</div>
                {source.headline && <div className="mt-1 text-sm font-semibold leading-snug text-gray-900">{source.headline}</div>}
                {source.body && <div className="mt-1 max-h-28 overflow-y-auto whitespace-pre-wrap text-xs leading-relaxed text-gray-600">{source.body}</div>}
            </div>
            {strategy.length > 0 && <div className="border-t border-indigo-100 pt-2 space-y-1"><div className="text-[10px] font-semibold text-indigo-500">Strategy notes</div>{strategy.map(([label, value]) => <div key={label} className="text-xs leading-snug text-gray-700"><span className="font-semibold text-gray-500">{label}:</span> {value}</div>)}</div>}
            {researchInspiration && <div className="border-t border-indigo-100 pt-2 text-[10px] leading-4 text-indigo-700"><span className="font-semibold">Evidence:</span> {(researchInspiration.creative_tags || []).length ? researchInspiration.creative_tags.map(tag => tag.replaceAll('_', ' ')).join(', ') : 'No controlled theme'} · CTA {researchInspiration.cta_type?.replaceAll('_', ' ') || 'unknown'} · {researchInspiration.taxonomy_source || 'taxonomy unknown'}<br /><span className="text-indigo-500">Capture: {researchInspiration.creativeIntel?.capture_source?.replaceAll('_', ' ') || 'catalog source'}</span></div>}
            {researchInspiration && <div className="text-[10px] text-indigo-600">Reference only — the source image is analyzed for structure; it is never placed in the generated ad.</div>}
        </div>
    );
}

const formatCopyReference = (value) => {
    if (!value) return '';
    if (typeof value === 'string') return value;
    return JSON.stringify(value, null, 2);
};

// Treats a value as "has real content" — guards against an empty {}/[] from the
// backend (both truthy in JS) rendering a "Copy Analysis"/"Copy Patterns" header
// with nothing under it.
const hasCopyContent = (value) => {
    if (!value) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') return Object.keys(value).length > 0;
    return true;
};

const buildReferenceCopyContext = (template) => {
    if (!hasCopyContent(template?.copy_analysis) && !hasCopyContent(template?.copy_patterns)) return null;
    return {
        name: template.name || null,
        copy_analysis: hasCopyContent(template.copy_analysis) ? template.copy_analysis : null,
        copy_patterns: hasCopyContent(template.copy_patterns) ? template.copy_patterns : null,
    };
};

function BuildContextField({ label, options, value, onChange, empty, setup }) {
    return (
        <div>
            <label className="block text-sm font-medium text-gray-700">
                {label}
                <select
                    className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm disabled:bg-gray-50"
                    value={value?.id || ''}
                    disabled={options.length <= 1}
                    onChange={event => onChange(options.find(option => String(option.id) === event.target.value) || null)}
                >
                    <option value="">{options.length ? `Choose ${label.toLowerCase()}` : empty}</option>
                    {options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
                </select>
            </label>
            {setup && options.length === 0 && <Link to={setup.path} className="mt-1 inline-block text-xs text-purple-700 underline">{setup.label}</Link>}
        </div>
    );
}

export default function AdRemix() {
    const [restoredDraft] = useState(restoreAdRemixDraft);
    const { brands, customerProfiles, loading: brandDataLoading } = useBrands();
    const { showError, showSuccess, showInfo, showWarning } = useToast();
    const { authFetch } = useAuth();
    const navigate = useNavigate();
    // True only when this mount resumed an earlier session's work with no fresh handoff.
    const [resumedDraft, setResumedDraft] = useState(() => Boolean(
        restoredDraft.currentStep > 1 && !localStorage.getItem('pendingRemixCreative')
    ));
    // Age counts from when the draft was first saved, not the last refresh: the TTL
    // exists because Meta image URLs inside it expire.
    const draftSavedAtRef = useRef(restoredDraft.savedAt || null);
    const [currentStep, setCurrentStep] = useState(() => (
        restoredDraft.prefillSource?.source === 'gethookd' && restoredDraft.currentStep >= 2 && restoredDraft.currentStep <= 4
            ? 5 : restoredDraft.currentStep || 1
    ));
    const [loading, setLoading] = useState(false);
    const [blueprint, setBlueprint] = useState(() => restoredDraft.blueprint || null);
    const [adConcept, setAdConcept] = useState(() => restoredDraft.adConcept || null);       // single concept (legacy)
    const [adConcepts, setAdConcepts] = useState(() => restoredDraft.adConcepts || []);        // 3 parallel variations
    const [prefillSource, setPrefillSource] = useState(() => restoredDraft.prefillSource || null); // winning ad data from performance page
    const [researchInspiration, setResearchInspiration] = useState(() => restoredDraft.researchInspiration || null); // competitor ad from Research section
    const [uploadedInspiration, setUploadedInspiration] = useState(() => restoredDraft.uploadedInspiration || null); // ad screenshot/image uploaded directly by Joel
    const [winningAdTemplate, setWinningAdTemplate] = useState(() => restoredDraft.winningAdTemplate || null); // template from Browse Templates page
    const [pendingBrandId, setPendingBrandId] = useState(null); // brand_id from drawer — resolved once brands load
    const [pendingNiche, setPendingNiche] = useState(() => restoredDraft.pendingNiche || '');       // niche from ad set name, passed through to Batch Generate
    const [remixFbCampaignId, setRemixFbCampaignId] = useState(() => restoredDraft.remixFbCampaignId || ''); // Meta campaign ID from source ad — for push modal pre-selection
    const [remixFbAdsetId, setRemixFbAdsetId] = useState(() => restoredDraft.remixFbAdsetId || '');       // Meta adset ID from source ad
    const [remixLinkUrl, setRemixLinkUrl] = useState(() => restoredDraft.remixLinkUrl || '');            // destination URL from source ad — pre-fills push modal
    const [remixSourceAdId, setRemixSourceAdId] = useState(() => restoredDraft.remixSourceAdId || '');      // Meta ad ID of the winner being remixed (provenance)
    const [copied, setCopied] = useState(false);
    const [uploadingRef, setUploadingRef] = useState(false);
    const [refPreview, setRefPreview] = useState('');
    const fileInputRef = useRef(null);
    // Push to Meta modal state
    const [pushModal, setPushModal] = useState(null);    // null | concept object
    const [pushForm, setPushForm] = useState({ adset_id: '', page_id: '', website_url: '', lead_form_id: '', image_url: '', status: 'PAUSED', request_id: '' });
    const pageRequestRef = useRef(0);
    const [pushLoading, setPushLoading] = useState(false);
    // Synchronous lock: state updates are async, so a fast double-click could otherwise fire two pushes.
    const pushInFlightRef = useRef(false);
    const [pushResult, setPushResult] = useState(null);
    const [adSets, setAdSets] = useState([]);
    const [pages, setPages] = useState([]);
    const [adSetsLoading, setAdSetsLoading] = useState(false);
    const [adSetsError, setAdSetsError] = useState('');
    const [imageGenerating, setImageGenerating] = useState(false);
    const [leadForms, setLeadForms] = useState([]);
    const [leadFormsLoading, setLeadFormsLoading] = useState(false);
    // Suppresses auto-advance effects for one render cycle when the user presses Back,
    // preventing the profile/product auto-skip from immediately re-triggering.
    const skipAutoAdvance = useRef(false);

    const [wizardSelections, setWizardData] = useState(() => restoredDraft.wizardData || {
        template: null,
        brand: null,
        product: null,
        profile: null,
        campaignDetails: {
            offer: '',
            urgency: '',
            messaging: ''
        }
    });
    const fromGetHookd = prefillSource?.source === 'gethookd';
    const { wizardData, buildProducts, buildProfiles } = useMemo(() => {
        if (!fromGetHookd) return { wizardData: wizardSelections };

        const choose = (options, saved) => options.find(option => option.id === saved?.id)
            || (options.length === 1 ? options[0] : null);
        const brand = choose(brands, wizardSelections.brand);
        const products = brand?.products || [];
        const profiles = customerProfiles.filter(profile => brand?.profileIds?.includes(profile.id));

        return {
            wizardData: {
                ...wizardSelections,
                brand,
                product: choose(products, wizardSelections.product),
                profile: choose(profiles, wizardSelections.profile),
            },
            buildProducts: products,
            buildProfiles: profiles,
        };
    }, [brands, customerProfiles, fromGetHookd, wizardSelections]);
    const isReferenceTemplate = fromGetHookd || wizardData.template?.fromResearch || wizardData.template?.fromUploaded;

    useEffect(() => {
        const saved = safeSessionStorageSet(AD_REMIX_DRAFT_SESSION_KEY, JSON.stringify({
            savedAt: (draftSavedAtRef.current = draftSavedAtRef.current || new Date().toISOString()),
            currentStep,
            blueprint,
            adConcept,
            adConcepts,
            prefillSource,
            researchInspiration,
            uploadedInspiration,
            winningAdTemplate,
            pendingNiche,
            remixFbCampaignId,
            remixFbAdsetId,
            remixLinkUrl,
            remixSourceAdId,
            wizardData: wizardSelections,
        }));
        // Never leave an older draft behind when the newer state does not fit.
        if (!saved) safeSessionStorageRemove(AD_REMIX_DRAFT_SESSION_KEY);
    }, [currentStep, blueprint, adConcept, adConcepts, prefillSource, researchInspiration, uploadedInspiration, winningAdTemplate, pendingNiche, remixFbCampaignId, remixFbAdsetId, remixLinkUrl, remixSourceAdId, wizardSelections]);

    // On mount: restore result if returning from Batch Generate
    useEffect(() => {
        const saved = localStorage.getItem('remixResult');
        if (saved) {
            try {
                const concepts = JSON.parse(saved);
                setAdConcepts(concepts);
                setAdConcept(concepts[0]);
                setCurrentStep(7);
                localStorage.removeItem('remixResult');
            } catch (e) { /* ignore */ }
        }
    }, []);

    // On mount: check for a winning ad passed in from the performance page
    useEffect(() => {
        const raw = localStorage.getItem('pendingRemixCreative');
        if (!raw) return;
        try {
            const creative = JSON.parse(raw);
            localStorage.removeItem('pendingRemixCreative');
            localStorage.removeItem('pendingWinningAdTemplate');
            localStorage.removeItem('pendingResearchInspiration');
            localStorage.removeItem('pendingUploadedInspiration');
            setPrefillSource(creative);
            // A fresh handoff must never inherit generated output from a draft
            // restored for a different brand/ad — drop it so Joel regenerates.
            setBlueprint(null);
            setAdConcept(null);
            setAdConcepts([]);
            // Carry niche through from the ad set name (parsed upstream in RemixDrawer)
            if (creative.niche) setPendingNiche(creative.niche);
            // Carry campaign / adset context and destination URL for the push modal
            if (creative.fb_campaign_id) setRemixFbCampaignId(creative.fb_campaign_id);
            if (creative.fb_adset_id) setRemixFbAdsetId(creative.fb_adset_id);
            if (creative.link_url) setRemixLinkUrl(creative.link_url);
            // Provenance — the Meta ad id of the winning ad this remix started from (best-effort)
            if (creative.fb_ad_id || creative.ad_id) setRemixSourceAdId(creative.fb_ad_id || creative.ad_id);
            // Pre-populate wizard: use the winning ad image as the template source
            setWizardData(prev => ({
                ...prev,
                template: {
                    id: null,
                    name: creative.ad_name || 'Winning Ad',
                    image_url: creative.image_url || null,
                    fromMeta: true,
                },
                campaignDetails: {
                    offer: creative.headline || '',
                    urgency: '',
                    messaging: creative.body || '',
                },
            }));
            if (creative.source === 'gethookd') {
                setCurrentStep(5);
            } else if (creative.brand_id) {
                // Brand is already known from the drawer — store the ID and resolve
                // it to a full brand object once the brands list loads (see effect below).
                setPendingBrandId(creative.brand_id);
                // Jump to Product step (3); the brand effect below will set the brand object.
                setCurrentStep(3);
            } else {
                // No brand pre-assigned — stop at Brand step so Joel can pick one.
                setCurrentStep(2);
            }
        } catch (e) {
            // malformed localStorage — ignore
        }
    }, []);

    // On mount: check for a template image passed in from Browse Templates
    useEffect(() => {
        // If pendingRemixCreative is also present, let that effect handle the mount
        if (localStorage.getItem('pendingRemixCreative')) return;
        const raw = localStorage.getItem('pendingWinningAdTemplate');
        if (!raw) return;
        try {
            const tmpl = JSON.parse(raw);
            localStorage.removeItem('pendingWinningAdTemplate');
            localStorage.removeItem('pendingResearchInspiration');
            localStorage.removeItem('pendingUploadedInspiration');
            setWinningAdTemplate(tmpl);
            setWizardData(prev => ({
                ...prev,
                template: {
                    id: tmpl.id,
                    name: tmpl.name,
                    image_url: tmpl.image_url,
                    copy_analysis: tmpl.copy_analysis || null,
                    copy_patterns: tmpl.copy_patterns || null,
                    fromTemplate: true,
                },
            }));
            setCurrentStep(2); // image is set — skip to Brand selection
        } catch (e) {
            // malformed localStorage — ignore
        }
    }, []);

    // On mount: check for a competitor ad passed in from the Research section
    useEffect(() => {
        if (localStorage.getItem('pendingRemixCreative') || localStorage.getItem('pendingWinningAdTemplate')) return;
        const raw = localStorage.getItem('pendingResearchInspiration');
        if (!raw) return;
        try {
            const inspiration = JSON.parse(raw);
            if (!inspiration.savedAt || Date.now() - Number(inspiration.savedAt) > 30 * 60 * 1000) {
                localStorage.removeItem('pendingResearchInspiration');
                showInfo('That Research handoff expired. Start again from Research.');
                return;
            }
            localStorage.removeItem('pendingResearchInspiration');
            localStorage.removeItem('pendingUploadedInspiration');
            setResearchInspiration(inspiration);
            if (inspiration.vertical) setPendingNiche(inspiration.vertical);
            setWizardData(prev => ({
                ...prev,
                template: {
                    id: null,
                    name: `${inspiration.advertiser || 'Research'} competitor ad`,
                    image_url: inspiration.mediaUrl || null,
                    fromMeta: true,
                    fromResearch: true,
                },
            }));
            setCurrentStep(2); // skip "Model a live ad" — Research already provides the source context
            // Research inspiration does NOT pre-fill offer/messaging — Joel writes original copy.
            // We only pass the competitor context so the AI can write in the right angle.
        } catch (e) {
            // malformed localStorage — ignore
        }
    }, [showInfo]);

    // On mount: check for an ad screenshot/image uploaded directly by Joel.
    useEffect(() => {
        if (
            localStorage.getItem('pendingRemixCreative')
            || localStorage.getItem('pendingWinningAdTemplate')
            || localStorage.getItem('pendingResearchInspiration')
        ) return;
        const raw = localStorage.getItem('pendingUploadedInspiration');
        if (!raw) return;
        try {
            const inspiration = JSON.parse(raw);
            localStorage.removeItem('pendingUploadedInspiration');
            setUploadedInspiration(inspiration);
            setWizardData(prev => ({
                ...prev,
                template: {
                    id: null,
                    name: inspiration.fileName || 'Uploaded ad',
                    image_url: inspiration.imageUrl || null,
                    fromMeta: false,
                    fromUploaded: true,
                },
            }));
            setCurrentStep(2);
        } catch (e) {
            // malformed localStorage — ignore
        }
    }, []);

    // Resolve pendingBrandId → full brand object once the brands list is available.
    // Also auto-selects the product if the brand only has one, skipping to Profile.
    useEffect(() => {
        if (!pendingBrandId || !brands || brands.length === 0) return;
        const brand = brands.find(b => b.id === pendingBrandId);
        if (!brand) return;
        setPendingBrandId(null);

        const products = brand.products || [];
        if (products.length === 1) {
            // Only one product — auto-select it and jump straight to Profile.
            setWizardData(prev => ({ ...prev, brand, product: products[0] }));
            setCurrentStep(4); // profile auto-skip effect will fire from here
        } else {
            // Multiple products — stop at Product step for Joel to choose.
            setWizardData(prev => ({ ...prev, brand }));
            // currentStep is already 3 (set in mount effect)
        }
    }, [pendingBrandId, brands]);

    // Auto-skip Profile step when the selected brand has exactly one linked profile.
    // Uses brandId (primitive) as dep to avoid re-running on every wizardData change.
    // Guarded by skipAutoAdvance so pressing Back from Campaign doesn't loop back.
    const brandId = wizardData.brand?.id;
    useEffect(() => {
        if (!researchInspiration || !brandId) return;
        if (!researchInspiration.brand_id) {
            setResearchInspiration(prev => prev ? { ...prev, brand_id: brandId } : prev);
            return;
        }
        if (String(researchInspiration.brand_id) !== String(brandId)) {
            // Only undo what the research reference put there: the offer line is auto-filled from the competitor
            // angle when empty (see the step-5 effect). Anything the buyer typed himself stays.
            const autoFilledOffer = researchInspiration.angle ? formatResearchAngle(researchInspiration.angle) : null;
            setResearchInspiration(null);
            setWizardData(prev => ({
                ...prev,
                campaignDetails: {
                    ...prev.campaignDetails,
                    offer: autoFilledOffer && prev.campaignDetails.offer === autoFilledOffer ? '' : prev.campaignDetails.offer,
                },
                template: prev.template?.fromResearch ? null : prev.template,
            }));
            showInfo('Research reference cleared — you changed brand.');
        }
    }, [brandId, researchInspiration, showInfo]);
    useEffect(() => {
        if (currentStep !== 4 || !brandId || !customerProfiles.length) return;
        if (skipAutoAdvance.current) {
            skipAutoAdvance.current = false; // consume the flag and stay on this step
            return;
        }
        const brand = brands.find(b => b.id === brandId);
        if (!brand) return;
        const brandProfiles = customerProfiles.filter(p =>
            brand.profileIds?.includes(p.id)
        );
        if (brandProfiles.length === 1) {
            // Only one profile for this brand — auto-select and go to Campaign.
            setWizardData(prev => ({ ...prev, profile: brandProfiles[0] }));
            setCurrentStep(5);
        }
    }, [currentStep, brandId, customerProfiles, brands]);

    // Pre-fill the campaign hook from the Research angle once Joel reaches Campaign Details.
    useEffect(() => {
        if (currentStep !== 5 || !researchInspiration?.angle || wizardData.campaignDetails.offer) return;
        updateCampaignDetails('offer', formatResearchAngle(researchInspiration.angle));
    }, [currentStep, researchInspiration, wizardData.campaignDetails.offer]);

    const steps = fromGetHookd ? [
        { id: 5, name: 'Build', icon: FileText },
        { id: 6, name: 'Generate', icon: Sparkles },
        { id: 7, name: 'Results', icon: CheckCircle },
    ] : [
        { id: 1, name: 'Template', icon: Image },
        { id: 2, name: 'Brand', icon: Briefcase },
        { id: 3, name: 'Product', icon: Package },
        { id: 4, name: 'Profile', icon: Users },
        { id: 5, name: 'Campaign', icon: FileText },
        { id: 6, name: 'Generate', icon: Sparkles },
        { id: 7, name: 'Results', icon: CheckCircle },
    ];

    // Persist push modal form selections (except image_url which expires) across modal opens.
    // page_id also goes to localStorage, scoped to the ad set, so it survives across sessions
    // (saves Joel from picking it every time) without bleeding into a different ad set's Page.
    useEffect(() => {
        if (!pushModal) return; // only persist while modal is open
        const { image_url: _ignored, ...toSave } = pushForm;
        try { sessionStorage.setItem('pushModalForm', JSON.stringify(toSave)); } catch (_) {}
        const pageKey = pageStorageKey(pushForm.adset_id);
        // Gate on the CURRENT pages list actually containing page_id — adset_id updates
        // synchronously on dropdown switch, before that adset's own page list has loaded
        // (pages is cleared to [] in the same tick), so without this check this effect would
        // write the OLD adset's page_id under the NEW adset's key the instant the switch
        // happens: the exact cross-scope contamination this fix exists to prevent, just
        // reintroduced one layer down (code-auditor pre-push review, BLOCKING).
        if (pushForm.page_id && pageKey && pages.some(p => p.id === pushForm.page_id)) {
            safeLocalStorageSet(pageKey, pushForm.page_id);
        }
    }, [pushForm, pushModal, pages]);

    const updateData = (field, value) => {
        setWizardData(prev => ({ ...prev, [field]: value }));
    };

    const updateCampaignDetails = (field, value) => {
        setWizardData(prev => ({
            ...prev,
            campaignDetails: { ...prev.campaignDetails, [field]: value }
        }));
    };

    const clearResearchContext = () => {
        setResearchInspiration(null);
        setWizardData(prev => ({
            ...prev,
            template: prev.template?.fromResearch ? null : prev.template,
        }));
    };

    const clearUploadedContext = () => {
        setUploadedInspiration(null);
        setRefPreview('');
        localStorage.removeItem('pendingUploadedInspiration');
        setWizardData(prev => ({
            ...prev,
            template: prev.template?.fromUploaded ? null : prev.template,
        }));
    };

    // Reset all state cleanly (instead of window.location.reload())
    const handleReset = () => {
        resetPushModal();
        draftSavedAtRef.current = null;
        safeSessionStorageRemove(AD_REMIX_DRAFT_SESSION_KEY);
        setCurrentStep(1);
        setBlueprint(null);
        setAdConcept(null);
        setAdConcepts([]);
        setPrefillSource(null);
        setResearchInspiration(null);
        setUploadedInspiration(null);
        setRefPreview('');
        setCopied(false);
        localStorage.removeItem('remixResult');
        localStorage.removeItem('pendingUploadedInspiration');
        setWizardData({
            template: null,
            brand: null,
            product: null,
            profile: null,
            campaignDetails: { offer: '', urgency: '', messaging: '' }
        });
    };

    // Copy all ad copy to clipboard
    const handleCopyAll = () => {
        if (!adConcept) return;
        const text = [
            `Headline: ${adConcept.headline_remix}`,
            '',
            `Body Copy:\n${adConcept.body_copy}`,
            '',
            `CTA: ${adConcept.cta_button}`,
        ].join('\n');
        navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
            showSuccess('Copy pasted to clipboard');
            setTimeout(() => setCopied(false), 2500);
        });
    };

    // Upload a reference image directly on Step 1
    const handleRefUpload = useCallback(async (file) => {
        if (!file || !file.type.startsWith('image/')) {
            showError('Please upload an image file (JPG, PNG, WebP)');
            return;
        }
        setUploadingRef(true);
        setRefPreview(URL.createObjectURL(file));
        try {
            const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:8000/api/v1';
            const formData = new FormData();
            formData.append('file', file);
            const res = await authFetch(`${API_URL}/uploads/`, { method: 'POST', body: formData });
            if (!res.ok) throw new Error('Upload failed');
            const data = await res.json();
            const url = data.url || data.file_url || data.path;
            const absUrl = url.startsWith('http') ? url : `${window.location.origin}${url}`;
            const inspiration = {
                fileName: file.name,
                imageUrl: absUrl,
                uploadedAt: new Date().toISOString(),
            };
            localStorage.setItem('pendingUploadedInspiration', JSON.stringify(inspiration));
            localStorage.removeItem('pendingResearchInspiration');
            setUploadedInspiration(inspiration);
            setResearchInspiration(null);
            updateData('template', {
                id: null,
                name: file.name,
                image_url: absUrl,
                fromMeta: false,
                fromUploaded: true,
            });
            showSuccess('Uploaded ad saved as inspiration');
            setCurrentStep(2);
        } catch (e) {
            showError(`Upload failed: ${e.message}`);
            setRefPreview('');
        } finally {
            setUploadingRef(false);
        }
    }, [authFetch, showError, updateData]);

    // Send remix copy to Batch Generate — passes ALL remix variants so each
    // shows up as a separate variant in the Batch Generator.
    const handleGenerateImage = (concept) => {
        const target = concept || adConcept;
        if (!target) return;
        // Save all variations so the user can return to the result screen
        const allConcepts = adConcepts.length ? adConcepts : [target];
        localStorage.setItem('remixResult', JSON.stringify(allConcepts));
        // Pass full array — BatchGenerate will create one variant per concept
        localStorage.setItem('pendingBatchCopy', JSON.stringify(
            allConcepts.map(c => ({
                headline: c.headline_remix || '',
                body: c.body_copy || '',
                cta: c.cta_button || 'Get My Quote',
            }))
        ));
        // Carry niche through so BatchGenerate auto-populates the Niche/Context field
        if (pendingNiche) localStorage.setItem('pendingBatchNiche', pendingNiche);
        // The result is handed off (remixResult above); a finished wizard must not
        // reopen as the next "Build New Ad".
        safeSessionStorageRemove(AD_REMIX_DRAFT_SESSION_KEY);
        navigate('/batch-generate');
    };

    // Shared reset for push modal state — used by Done, Cancel, X, and handleReset
    const resetPushModal = () => {
        setPushModal(null);
        setPushResult(null);
        setPushForm({ adset_id: '', page_id: '', website_url: '', lead_form_id: '', image_url: '', status: 'PAUSED', request_id: '' });
        setAdSets([]);
        setPages([]);
        setLeadForms([]);
        setLeadFormsLoading(false);
        setAdSetsError('');
        setImageGenerating(false);
    };

    // Open the Push to Meta modal for a specific concept
    const openPushModal = async (concept) => {
        setPushModal(concept);
        setPushResult(null);
        setAdSetsError('');
        // Restore persisted selections from previous modal opens (adset, page, form, url, status)
        // Never restore image_url — Meta CDN URLs expire within hours
        let savedForm = {};
        try {
            const saved = sessionStorage.getItem('pushModalForm');
            if (saved) savedForm = JSON.parse(saved);
        } catch (_) {}
        setPushForm({
            adset_id: savedForm.adset_id || '',
            // No cross-adset fallback here — scoped to this ad set, and the ad set itself
            // isn't resolved yet at this point (see activeAdsetId below). The per-adset saved
            // Page is restored once that resolves and this adset's own page list is in.
            page_id: savedForm.page_id || '',
            // Pre-fill URL from source ad (so Joel doesn't need to type it),
            // falling back to any previously entered URL from this session.
            website_url: savedForm.website_url || remixLinkUrl || '',
            lead_form_id: savedForm.lead_form_id || '',
            // Research/uploaded images are external references, not owned final creative.
            // Winning/template images can prefill; reference images must generate or paste an owned image.
            image_url: isReferenceTemplate ? '' : (wizardData.template?.image_url || ''),
            status: savedForm.status || 'PAUSED',
            // Stable for this open/retry cycle; a lost response replays the
            // completed launch instead of creating a duplicate ad.
            request_id: crypto.randomUUID(),
        });
        setAdSets([]);
        setPages([]);
        setAdSetsLoading(true);
        try {
            const adSetsRes = await authFetch(`${API_URL}/facebook/adsets`);
            // Surface HTTP errors explicitly — don't swallow them
            if (!adSetsRes.ok) {
                const err = await adSetsRes.json().catch(() => ({}));
                throw new Error(`Ad sets failed (${adSetsRes.status}): ${err.detail || adSetsRes.statusText}`);
            }
            const adSetsData = await adSetsRes.json();
            const loadedAdSets = Array.isArray(adSetsData) ? adSetsData : (adSetsData.adsets || []);
            setAdSets(loadedAdSets);

            // Auto-select the source adset when coming from Campaign Performance "Remix" flow.
            // If the user already made a selection this session, keep it.
            let activeAdsetId = savedForm.adset_id || '';
            if (!activeAdsetId && remixFbAdsetId && loadedAdSets.length > 0) {
                const byFbId = loadedAdSets.find(a => a.id === remixFbAdsetId || a.fb_adset_id === remixFbAdsetId);
                if (byFbId) {
                    setPushForm(f => ({ ...f, adset_id: byFbId.id }));
                    activeAdsetId = byFbId.id;
                }
            }

            if (activeAdsetId) {
                // Shares pageRequestRef with the manual ad-set dropdown below — a stale
                // response from either path (e.g. the modal closed/reopened on a different
                // concept before this resolved) must not overwrite whatever's current.
                const requestId = ++pageRequestRef.current;
                const pagesRes = await authFetch(`${API_URL}/facebook/adsets/${encodeURIComponent(activeAdsetId)}/pages`);
                if (!pagesRes.ok) throw new Error('Pages failed for the selected ad set');
                const pagesData = await pagesRes.json();
                if (requestId !== pageRequestRef.current) return;
                const scopedPages = Array.isArray(pagesData) ? pagesData : [];
                setPages(scopedPages);
                // Keep an already-valid page_id (e.g. restored from this session); otherwise
                // restore this ad set's own last-used Page; otherwise leave it blank rather
                // than falling back to any other ad set's.
                const savedPageId = safeLocalStorageGet(pageStorageKey(activeAdsetId)) || '';
                setPushForm(f => {
                    if (f.page_id && scopedPages.some(p => p.id === f.page_id)) return f;
                    const candidate = scopedPages.some(p => p.id === savedPageId) ? savedPageId : '';
                    return { ...f, page_id: candidate, lead_form_id: '' };
                });
            }

            // If the restored adset is a lead gen campaign and we have a page, fetch lead forms
            if (savedForm.adset_id && savedForm.page_id) {
                const restoredAdset = loadedAdSets.find(a => a.id === savedForm.adset_id);
                if (restoredAdset?.campaign?.objective === 'OUTCOME_LEADS') {
                    fetchLeadForms(savedForm.page_id);
                }
            }
        } catch (e) {
            setAdSetsError(e.message || 'Failed to load Meta data — check your access token');
        } finally {
            setAdSetsLoading(false);
        }
    };

    // Generate image inline from the modal using the concept's image_generation_prompt
    const handleGenerateImageInline = async () => {
        if (!pushModal?.image_generation_prompt) return;
        setImageGenerating(true);
        try {
            // Use owned winning/template images as iterate references.
            // Research images are competitor references only, so final Meta images
            // must be generated from text instead of deriving from competitor creative.
            const referenceImageUrl = isReferenceTemplate ? null : (wizardData.template?.image_url || null);

            // Carry overlay settings from BatchGenerate localStorage so Ad Remix
            // images are consistently branded (niche label, offer line, CTA, logo).
            const savedLogoUrl = (() => { try { return localStorage.getItem('overlayLogoUrl') || ''; } catch (_) { return ''; } })();
            const savedOfferLine = (() => { try { return localStorage.getItem('overlayOfferLine') || ''; } catch (_) { return ''; } })();
            const nicheLabel = pendingNiche || '';
            const ctaText = pushModal.cta_button || 'GET MY QUOTE';
            const overlayHasContent = nicheLabel || savedOfferLine || savedLogoUrl;

            const payload = {
                count: 1,
                imageSizes: [{ width: 1080, height: 1080, name: 'Square' }],
                niche: nicheLabel,
                imageMode: referenceImageUrl ? 'iterate' : 'generate',
                ...(fromGetHookd && { customPrompt: pushModal.image_generation_prompt }),
                ...(referenceImageUrl && {
                    useProductImage: true,
                    productShots: [referenceImageUrl],
                }),
                // Text overlay — mirrors BatchGenerate behaviour
                overlay_enabled: overlayHasContent ? true : false,
                overlay_niche_line: nicheLabel || null,
                overlay_offer_line: savedOfferLine || null,
                overlay_cta: ctaText || null,
                overlay_logo_url: savedLogoUrl || null,
            };
            const res = await authFetch(`${API_URL}/generated-ads/generate-image`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.detail || 'Image generation failed');
            }
            const data = await res.json();
            const url = data.images?.[0]?.url;
            if (!url) throw new Error('No image URL returned');
            setPushForm(f => ({ ...f, image_url: url }));
        } catch (e) {
            showError(`Image generation failed: ${e.message}`);
        } finally {
            setImageGenerating(false);
        }
    };

    // Submit the Push to Meta form
    const handlePushToMeta = async () => {
        if (!pushModal || pushInFlightRef.current) return;
        pushInFlightRef.current = true;
        setPushLoading(true);
        try {
            const res = await authFetch(`${API_URL}/facebook/push-to-meta`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    adset_id: pushForm.adset_id,
                    page_id: pushForm.page_id,
                    website_url: pushForm.website_url || '',
                    lead_form_id: pushForm.lead_form_id || '',
                    image_url: pushForm.image_url,
                    headline: pushModal.headline_remix,
                    body_copy: pushModal.body_copy,
                    cta_button: pushModal.cta_button,
                    status: pushForm.status,
                    // Attribution metadata — links the pushed ad to a GeneratedAd record
                    // (generated_ads.fb_ad_id -> RedTrack sub1) so revenue can be attributed.
                    brand_id: wizardData.brand?.id || null,
                    product_id: wizardData.product?.id || null,
                    profile_id: wizardData.profile?.id || null,
                    niche: pendingNiche || null,
                    source_ad_id: remixSourceAdId || null,
                    campaign_id: remixFbCampaignId || null,
                    research_test_backlog_id: researchInspiration?.testBacklogId || null,
                    request_id: pushForm.request_id,
                }),
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                // 409 = a push for this ad is already running / unresolved; 502 = Meta didn't say whether it
                // was created. Neither is a failure to retry blindly: keep the modal and the same request_id.
                if (res.status === 409 || res.status === 502) {
                    showWarning(err.detail || 'This push is unresolved. Check Ads Manager before trying again.');
                    return;
                }
                throw new Error(err.detail || 'Push failed');
            }
            const result = await res.json();
            setPushResult(result);
        } catch (e) {
            showError(`Push to Meta failed: ${e.message}`);
        } finally {
            pushInFlightRef.current = false;
            setPushLoading(false);
        }
    };

    // Fetch lead gen forms for a page — called when an OUTCOME_LEADS ad set is selected
    const fetchLeadForms = async (pageId) => {
        if (!pageId) return;
        setLeadFormsLoading(true);
        setLeadForms([]);
        try {
            const res = await authFetch(`${API_URL}/facebook/lead-forms?page_id=${pageId}`);
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                throw new Error(err.detail || `${res.status}`);
            }
            const data = await res.json();
            setLeadForms(Array.isArray(data) ? data : []);
        } catch (e) {
            showError(`Failed to load lead forms: ${e.message}`);
        } finally {
            setLeadFormsLoading(false);
        }
    };

    const handleDeconstruct = async () => {
        setLoading(true);
        try {
            const response = await authFetch(`${API_URL}/ad-remix/deconstruct`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ template_id: wizardData.template.id })
            });

            if (!response.ok) throw new Error('Deconstruction failed');

            const data = await response.json();
            setBlueprint(data);
        } catch (error) {
            console.error('Deconstruction error:', error);
            showError('Failed to deconstruct template. Please try again.');
        } finally {
            setLoading(false);
        }
    };

    const handleReconstruct = async () => {
        setLoading(true);
        try {
            const isMetaSource = wizardData.template?.fromMeta || researchInspiration || uploadedInspiration;
            const endpoint = isMetaSource
                ? `${API_URL}/ad-remix/reconstruct-from-url`
                : `${API_URL}/ad-remix/reconstruct`;
            const referenceCopyContext = buildReferenceCopyContext(wizardData.template);

            const payload = isMetaSource
                ? {
                    source_image_url: wizardData.template?.image_url || null,
                    brand_id: wizardData.brand.id,
                    product_id: wizardData.product.id,
                    profile_id: wizardData.profile.id,
                    campaign_offer: wizardData.campaignDetails.offer,
                    campaign_urgency: wizardData.campaignDetails.urgency,
                    campaign_messaging: wizardData.campaignDetails.messaging,
                    niche: pendingNiche || "",
                    research_inspiration: fromGetHookd ? {
                        advertiser: prefillSource.ad_name,
                        headline: prefillSource.headline,
                        body: prefillSource.body,
                    } : researchInspiration || null,
                    reference_copy_context: referenceCopyContext,
                }
                : {
                    template_id: wizardData.template.id,
                    brand_id: wizardData.brand.id,
                    product_id: wizardData.product.id,
                    profile_id: wizardData.profile.id,
                    campaign_offer: wizardData.campaignDetails.offer,
                    campaign_urgency: wizardData.campaignDetails.urgency,
                    campaign_messaging: wizardData.campaignDetails.messaging,
                    niche: pendingNiche || "",
                    research_inspiration: researchInspiration || null,
                    reference_copy_context: referenceCopyContext,
                };

            // Advance to step 6 (Generating) before firing requests
            setCurrentStep(6);

            // Fire 3 parallel requests — Gemini returns different variations each time
            const fetchOne = () => authFetch(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            }).then(async r => {
                if (!r.ok) {
                    const err = await r.json().catch(() => ({}));
                    throw new Error(err.detail || 'Reconstruction failed');
                }
                return r.json();
            });

            const results = await Promise.allSettled([fetchOne(), fetchOne(), fetchOne()]);
            const successful = results
                .filter(r => r.status === 'fulfilled')
                .map(r => r.value);

            if (successful.length === 0) {
                const firstErr = results.find(r => r.status === 'rejected');
                throw new Error(firstErr?.reason?.message || 'All variations failed');
            }

            setAdConcepts(successful);
            setAdConcept(successful[0]);
            if (successful.some(concept => concept.blueprint_fallback)) {
                showInfo('The source image could not be read, so this remix used a generic structure. The image is never placed in the generated ad.');
            }
            setCurrentStep(7);
        } catch (error) {
            console.error('Reconstruction error:', error);
            showError(error.message || 'Failed to reconstruct ad. Please try again.');
        } finally {
            setLoading(false);
        }
    };

    return (
        <>
        <div className="max-w-[1800px] mx-auto">
            {/* Header */}
            <div className="mb-8">
                <h1 className="text-2xl font-semibold text-gray-900 flex items-center gap-3">
                    <Sparkles size={24} className="text-purple-600" />
                    Build New Ad
                </h1>
                {!fromGetHookd && <p className="text-gray-600 mt-1">{researchInspiration ? 'Study a competitor creative and build an original ad in your brand voice.' : 'Start from a winning ad and rebuild it with your brand voice.'}</p>}
            </div>

            {resumedDraft && currentStep > 1 && currentStep < 6 && (
                <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm text-amber-900" role="alert">
                    <span>
                        Resumed your previous Build New Ad{wizardData?.brand?.name ? ` (${wizardData.brand.name})` : ''}. Check the brand, product and copy still match what you want to build.
                    </span>
                    <span className="flex shrink-0 gap-2">
                        <button type="button" onClick={() => setResumedDraft(false)} className="rounded-md bg-amber-600 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-700">Keep</button>
                        <button type="button" onClick={() => { setResumedDraft(false); handleReset(); }} className="rounded-md border border-amber-400 bg-white px-3 py-1 text-xs font-semibold text-amber-900 hover:bg-amber-100">Start over</button>
                    </span>
                </div>
            )}

            {/* Progress Steps */}
            <div className="mb-8 bg-white rounded-xl shadow-sm border border-gray-200 p-6">
                <div className="flex items-center justify-between relative">
                    <div className="absolute left-0 top-1/2 transform -translate-y-1/2 w-full h-1 bg-gray-200 -z-10"></div>
                    {steps.map((step) => {
                        const Icon = step.icon;
                        const isActive = step.id === currentStep;
                        const isCompleted = step.id < currentStep;

                        return (
                            <div
                                key={step.id}
                                className="flex flex-col items-center bg-white px-2"
                            >
                                <div
                                    className={`w-10 h-10 rounded-full flex items-center justify-center mb-2 transition-all ${isActive ? 'bg-purple-600 text-white scale-110 shadow-md' :
                                        isCompleted ? 'bg-green-500 text-white' :
                                            'bg-gray-200 text-gray-500'
                                        }`}
                                >
                                    {isCompleted ? <Check size={20} /> : <Icon size={20} />}
                                </div>
                                <span className={`text-xs font-medium ${isActive ? 'text-purple-600' : 'text-gray-500'}`}>
                                    {step.name}
                                </span>
                            </div>
                        );
                    })}</div>
            </div>

            {/* Prefill banner — shown when launched from a winning ad */}
            {prefillSource && !fromGetHookd && (
                <div className="mb-4 flex items-start gap-3 bg-purple-50 border border-purple-200 rounded-xl px-4 py-3 text-sm">
                    <Zap size={16} className="text-purple-600 mt-0.5 flex-shrink-0" />
                    <div>
                        <span className="font-semibold text-purple-800">Remixing winner: </span>
                        <span className="text-purple-700">{prefillSource.ad_name}</span>
                        <p className="text-purple-600 text-xs mt-0.5">Headline and body pre-filled from the live ad. Select your brand and audience to generate variations.</p>
                    </div>
                </div>
            )}

            {/* Winning ad template banner — shown when launched from Browse Templates */}
            {winningAdTemplate && (
                <div className="mb-4 flex items-start justify-between gap-3 bg-amber-50 border border-amber-100 rounded-xl px-4 py-3 text-sm">
                    <div className="flex flex-1 items-start gap-2">
                        <Star size={15} className="text-amber-500 mt-0.5 flex-shrink-0" />
                        <span className="text-amber-800">
                            Building from template: <strong>{winningAdTemplate.name}</strong>. Image pre-loaded — pick your brand below.
                        </span>
                    </div>
                    <button
                        type="button"
                        onClick={() => setWinningAdTemplate(null)}
                        className="flex-shrink-0 text-amber-400 hover:text-amber-600"
                        aria-label="Dismiss template context"
                    >
                        <X size={14} />
                    </button>
                </div>
            )}

            {/* Reference copy notes — deliberately independent of the banner above.
                This carries copy_analysis/copy_patterns forward from the source Winning
                Ad template so it isn't silently lost the way it used to be. It must NOT
                be nested inside (or gated on) `winningAdTemplate`/the dismiss button:
                dismissing that banner previously also unmounted these notes even though
                wizardData.template still held the data — a one-click way to lose the
                exact context this feature exists to preserve. Defaults open (not a
                collapsed <details>) for the same reason: the whole point is that this
                information shouldn't require a buyer to notice and click to reveal it. */}
            {(hasCopyContent(wizardData.template?.copy_analysis) || hasCopyContent(wizardData.template?.copy_patterns)) && (
                <details open className="mb-4 rounded-xl border border-amber-200 bg-amber-50/60 p-3 text-sm">
                    <summary className="cursor-pointer text-xs font-semibold text-amber-700">
                        Reference copy notes
                    </summary>
                    <div className="mt-3 space-y-3 text-xs leading-relaxed text-amber-900">
                        {hasCopyContent(wizardData.template?.copy_analysis) && (
                            <div>
                                <div className="mb-1 font-semibold text-amber-800">Copy Analysis</div>
                                <p className="whitespace-pre-wrap">{formatCopyReference(wizardData.template.copy_analysis)}</p>
                            </div>
                        )}
                        {hasCopyContent(wizardData.template?.copy_patterns) && (
                            <div>
                                <div className="mb-1 font-semibold text-amber-800">Copy Patterns</div>
                                <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-amber-100/60 p-2 font-sans">
                                    {formatCopyReference(wizardData.template.copy_patterns)}
                                </pre>
                            </div>
                        )}
                    </div>
                </details>
            )}

            {/* The old always-shown uploaded-inspiration top banner was removed
                here — it duplicated the persistent SourceAdReferenceCard now in
                the sidebar (both showing "here's your source ad" on every step
                at once), while the research path had no equivalent banner left
                after the same cleanup, leaving no dismiss control anywhere for
                that path (code-auditor + joel-perspective pre-push review,
                MEDIUM/P1). The card below now owns both display and dismiss
                for both sources — see clearResearchContext/clearUploadedContext
                wired into its own dismiss button. Step 1 still shows its own
                inline confirmation text for whichever source is active
                (search "is saved as inspiration" / "saved as angle context"
                above) so nothing is lost on the step where the sidebar card
                isn't rendered yet. */}

            {/* Step Content */}
            <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_280px]">
            <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-8 min-h-[500px]">
                {loading && (
                    <div className="absolute inset-0 bg-white/80 backdrop-blur-sm z-50 flex flex-col items-center justify-center rounded-xl">
                        <div className="w-16 h-16 border-4 border-purple-200 border-t-purple-600 rounded-full animate-spin mb-4"></div>
                        <h3 className="text-xl font-bold text-gray-900">
                            {currentStep === 1 ? 'Analyzing Template Structure...' : 'Generating Your Ad Concept...'}
                        </h3>
                    </div>
                )}

                {/* Step 1: Choose starting point */}
                {currentStep === 1 && (
                    <div>
                        <h3 className="text-xl font-bold mb-2">How do you want to start?</h3>
                        <p className="text-gray-500 mb-4">Pick a starting point — this tool will build a new creative concept from it using your brand and audience.</p>
                        {researchInspiration && (
                            <div className="mb-6 px-4 py-3 bg-blue-50 border border-blue-100 rounded-lg text-sm text-blue-700">
                                The <strong>{researchInspiration.advertiser}</strong> ad is saved as angle context.
                                Now pick your image source below — the AI will write original copy in your voice with that angle in mind.
                            </div>
                        )}
                        {uploadedInspiration && (
                            <div className="mb-6 px-4 py-3 bg-emerald-50 border border-emerald-100 rounded-lg text-sm text-emerald-800">
                                Uploaded ad <strong>{uploadedInspiration.fileName || 'image'}</strong> is saved as inspiration.
                                Pick your brand below to rebuild the structure with original BHM copy.
                            </div>
                        )}

                        <div className="grid grid-cols-1 md:grid-cols-2 gap-5 max-w-3xl">
                            {/* Path A: From a live winning ad */}
                            <Link
                                to="/campaign-performance"
                                className="group flex flex-col gap-4 p-6 rounded-xl border-2 border-gray-200 hover:border-purple-400 hover:bg-purple-50/40 transition-all cursor-pointer"
                            >
                                <div className="w-12 h-12 rounded-xl bg-purple-100 flex items-center justify-center">
                                    <TrendingUp size={22} className="text-purple-600" />
                                </div>
                                <div>
                                    <div className="font-bold text-gray-900 mb-1">Start from a live ad</div>
                                    <p className="text-sm text-gray-500 leading-snug">Go to Campaign Performance, find a winning or underperforming ad, and hit Remix. The creative is pre-loaded automatically.</p>
                                </div>
                                <div className="mt-auto flex items-center gap-1 text-xs font-medium text-purple-600 group-hover:gap-2 transition-all">
                                    Go to Campaign Performance <ChevronRight size={13} />
                                </div>
                            </Link>

                            {/* Path B: Upload reference image */}
                            <div
                                onClick={() => !uploadingRef && fileInputRef.current?.click()}
                                className="group flex flex-col gap-4 p-6 rounded-xl border-2 border-dashed border-gray-200 hover:border-purple-400 hover:bg-purple-50/40 transition-all cursor-pointer"
                            >
                                <div className="w-12 h-12 rounded-xl bg-gray-100 flex items-center justify-center">
                                    {uploadingRef
                                        ? <RefreshCw size={22} className="text-indigo-500 animate-spin" />
                                        : refPreview
                                            ? <img src={refPreview} alt="" className="w-12 h-12 object-cover rounded-xl" />
                                            : <Upload size={22} className="text-gray-400" />
                                    }
                                </div>
                                <div>
                                    <div className="font-bold text-gray-900 mb-1">Upload a reference image</div>
                                    <p className="text-sm text-gray-500 leading-snug">Upload any ad creative — a competitor's ad, a screenshot, a mockup — and remix it with your brand.</p>
                                </div>
                                <div className="mt-auto flex items-center gap-1 text-xs font-medium text-gray-500 group-hover:text-purple-600 transition-colors">
                                    {uploadingRef ? 'Uploading…' : 'Click to upload'} <ChevronRight size={13} />
                                </div>
                                <input
                                    ref={fileInputRef}
                                    type="file"
                                    accept="image/jpeg,image/png,image/webp"
                                    className="hidden"
                                    onChange={(e) => { const f = e.target.files?.[0]; if (f) handleRefUpload(f); }}
                                />
                            </div>
                        </div>
                    </div>
                )}

                {/* Step 2: Brand Selection */}
                {currentStep === 2 && (
                    <div>
                        <BrandSelectionStep
                            brands={brands}
                            selectedBrand={wizardData.brand}
                            onSelect={(brand) => {
                                updateData('brand', brand);
                                setCurrentStep(3);
                            }}
                        />
                    </div>
                )}

                {/* Step 3: Product Selection */}
                {currentStep === 3 && (
                    <ProductSelectionStep
                        products={wizardData.brand?.products || []}
                        selectedProduct={wizardData.product}
                        useProductShots={false}
                        onSelect={(product) => {
                            updateData('product', product);
                            setCurrentStep(4);
                        }}
                        onToggleProductShots={() => { }}
                    />
                )}

                {/* Step 4: Profile Selection */}
                {currentStep === 4 && (
                    <ProfileSelectionStep
                        profiles={customerProfiles.filter(p => wizardData.brand?.profileIds?.includes(p.id))}
                        selectedProfile={wizardData.profile}
                        onSelect={(profile) => {
                            updateData('profile', profile);
                            setCurrentStep(5);
                        }}
                    />
                )}

                {/* Step 5: Campaign Details */}
                {currentStep === 5 && (
                    <div>
                        <h3 className="text-xl font-bold mb-2">{fromGetHookd ? 'Build from this ad' : 'Campaign Details'}</h3>
                        <p className="text-gray-600 mb-4">
                            {fromGetHookd ? 'Choose your brand and adapt the reference copy for your offer.' : prefillSource
                                ? 'Pre-filled from your winning ad — adjust the angle or keep as-is to generate variations.'
                                : 'Provide details to customize your remixed ad'}
                        </p>

                        {fromGetHookd && (
                            <div className="mb-5 flex items-center gap-3 rounded-lg border border-purple-200 bg-purple-50 p-3 text-sm text-purple-800">
                                {prefillSource.image_url && <img src={prefillSource.image_url} alt="GetHookd reference creative" className="h-16 w-16 rounded object-contain" />}
                                {prefillSource.gethookd_share_url
                                    ? <a href={prefillSource.gethookd_share_url} target="_blank" rel="noreferrer" className="font-semibold underline">{prefillSource.ad_name}</a>
                                    : <span className="font-semibold">{prefillSource.ad_name}</span>}
                            </div>
                        )}

                        {prefillSource && !fromGetHookd && (
                            <div className="mb-5 p-3 bg-purple-50 border border-purple-200 rounded-lg text-xs text-purple-700">
                                <span className="font-semibold">Source ad:</span> {prefillSource.ad_name} — edit the fields below to remix with a new angle, or leave them to generate copy variations on the same hook.
                            </div>
                        )}

                        <div className="space-y-4 max-w-2xl">
                            {fromGetHookd && (
                                <div className="grid gap-3 sm:grid-cols-3">
                                    <BuildContextField label="Brand" options={brands} value={wizardData.brand}
                                        onChange={brand => setWizardData(prev => ({ ...prev, brand, product: null, profile: null }))}
                                        empty={brandDataLoading ? 'Loading brands…' : 'No brands available'}
                                        setup={!brandDataLoading && { path: '/brands', label: 'Manage brands' }} />
                                    <BuildContextField label="Product" options={buildProducts} value={wizardData.product}
                                        onChange={product => updateData('product', product)}
                                        empty={wizardData.brand ? 'No products configured' : 'Choose a brand first'}
                                        setup={wizardData.brand && { path: '/products', label: 'Add a product' }} />
                                    <BuildContextField label="Audience" options={buildProfiles} value={wizardData.profile}
                                        onChange={profile => updateData('profile', profile)}
                                        empty={wizardData.brand ? 'No audiences configured' : 'Choose a brand first'}
                                        setup={wizardData.brand && { path: '/profiles', label: 'Add an audience' }} />
                                </div>
                            )}
                            <div>
                                <label htmlFor="remix-offer" className="block text-sm font-medium text-gray-700 mb-2">
                                    Offer / Hook *
                                    {prefillSource && wizardData.campaignDetails.offer && (
                                        <span className="ml-2 text-xs font-normal text-purple-500">pre-filled from ad headline</span>
                                    )}
                                </label>
                                <input
                                    id="remix-offer"
                                    type="text"
                                    value={wizardData.campaignDetails.offer}
                                    onChange={(e) => updateCampaignDetails('offer', e.target.value)}
                                    placeholder="e.g., Get a free quote in 60 seconds, See if you qualify for lower rates"
                                    className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-600 focus:border-transparent"
                                />
                            </div>

                            <div>
                                <label className="block text-sm font-medium text-gray-700 mb-2">
                                    Urgency / Timing
                                    <span className="ml-2 text-xs font-normal text-gray-400">optional</span>
                                </label>
                                <input
                                    type="text"
                                    value={wizardData.campaignDetails.urgency}
                                    onChange={(e) => updateCampaignDetails('urgency', e.target.value)}
                                    placeholder="e.g., Rates change daily, Limited spots this week"
                                    className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-600 focus:border-transparent"
                                />
                            </div>

                            <div>
                                <label htmlFor="remix-messaging" className="block text-sm font-medium text-gray-700 mb-2">
                                    Key Messaging *
                                    {prefillSource && wizardData.campaignDetails.messaging && (
                                        <span className="ml-2 text-xs font-normal text-purple-500">pre-filled from ad body</span>
                                    )}
                                </label>
                                <textarea
                                    id="remix-messaging"
                                    value={wizardData.campaignDetails.messaging}
                                    onChange={(e) => updateCampaignDetails('messaging', e.target.value)}
                                    placeholder="e.g., Compare top carriers in minutes — no obligation, 100% free"
                                    rows={3}
                                    className="w-full px-4 py-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-600 focus:border-transparent"
                                />
                            </div>
                        </div>
                    </div>
                )}

                {/* Step 7: Results */}
                {currentStep === 7 && adConcepts.length > 0 && (
                    <div>
                        <div className="text-center mb-8">
                            <div className="w-20 h-20 bg-green-100 text-green-600 rounded-full flex items-center justify-center mx-auto mb-4">
                                <Check size={40} />
                            </div>
                            <h2 className="text-3xl font-bold text-gray-900 mb-2">
                                {adConcepts.length} Remix Variation{adConcepts.length > 1 ? 's' : ''} Generated
                            </h2>
                            <p className="text-gray-600">Pick the concept you want to build into an image</p>
                        </div>

                        <div className="space-y-8">
                            {adConcepts.map((concept, idx) => (
                                <div key={idx} className="border-2 border-gray-200 rounded-xl overflow-hidden">
                                    {/* Variation header */}
                                    <div className="flex items-center justify-between px-6 py-3 bg-gray-50 border-b border-gray-200">
                                        <span className="font-bold text-gray-700">Variation {idx + 1}</span>
                                        <div className="flex gap-2">
                                            <button
                                                onClick={() => {
                                                    const text = [
                                                        `Headline: ${concept.headline_remix}`,
                                                        `Body: ${concept.body_copy}`,
                                                        `CTA: ${concept.cta_button}`,
                                                    ].join('\n\n');
                                                    navigator.clipboard.writeText(text);
                                                }}
                                                className="flex items-center gap-1 px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-medium text-gray-700 bg-white hover:bg-gray-50"
                                            >
                                                <Copy size={13} />
                                                Copy
                                            </button>
                                            <button
                                                onClick={() => handleGenerateImage(concept)}
                                                className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold text-white hover:opacity-90"
                                                style={{ backgroundColor: '#2D2463' }}
                                            >
                                                <Zap size={13} />
                                                Batch Generate
                                            </button>
                                            <button
                                                onClick={() => openPushModal(concept)}
                                                className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700"
                                            >
                                                <ExternalLink size={13} />
                                                Push to Meta
                                            </button>
                                        </div>
                                    </div>

                                    {/* Variation content */}
                                    <div className="p-6 space-y-4">
                                        {concept.similarity_warning && (
                                            <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
                                                <AlertTriangle size={16} className="mt-0.5 flex-shrink-0 text-amber-600" />
                                                <div>
                                                    <p className="font-semibold">Reference similarity warning</p>
                                                    <p className="text-xs leading-relaxed">{concept.similarity_warning}</p>
                                                </div>
                                            </div>
                                        )}
                                        <div className="bg-purple-50 border border-purple-200 rounded-lg p-4">
                                            <p className="text-xs font-semibold text-purple-700 mb-1">Headline</p>
                                            <p className="text-lg font-bold text-gray-900">{concept.headline_remix}</p>
                                        </div>
                                        <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                                            <p className="text-xs font-semibold text-blue-700 mb-1">Body Copy</p>
                                            <p className="text-gray-700 whitespace-pre-line text-sm">{concept.body_copy}</p>
                                        </div>
                                        <div className="flex gap-4">
                                            <div className="bg-green-50 border border-green-200 rounded-lg p-4 flex-1">
                                                <p className="text-xs font-semibold text-green-700 mb-2">CTA</p>
                                                <span className="px-4 py-2 bg-green-600 text-white rounded-lg text-sm font-bold">{concept.cta_button}</span>
                                            </div>
                                            <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 flex-[2]">
                                                <p className="text-xs font-semibold text-amber-700 mb-1">Visual Direction</p>
                                                <p className="text-gray-700 text-sm">{concept.visual_description}</p>
                                            </div>
                                        </div>
                                        <details className="bg-gray-50 border border-gray-200 rounded-lg">
                                            <summary className="px-4 py-2 text-xs font-semibold text-gray-600 cursor-pointer select-none">Image Generation Prompt</summary>
                                            <p className="px-4 pb-4 text-xs text-gray-700 font-mono">{concept.image_generation_prompt}</p>
                                        </details>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                )}
            </div>

            {currentStep >= 2 && currentStep <= 6 && (
                <aside className="hidden lg:block sticky top-6 space-y-3">
                    <SourceAdReferenceCard
                        researchInspiration={researchInspiration}
                        uploadedInspiration={uploadedInspiration}
                        onDismiss={researchInspiration ? clearResearchContext : clearUploadedContext}
                    />
                    <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-4 space-y-3">
                    <div className="flex items-center gap-2 border-b border-gray-100 pb-3">
                        <div className="w-7 h-7 rounded-lg bg-purple-100 flex items-center justify-center">
                            <Sparkles size={14} className="text-purple-600" />
                        </div>
                        <div>
                            <h2 className="text-sm font-semibold text-gray-900">Your selections</h2>
                            <p className="text-[11px] text-gray-400">Updates as you build</p>
                        </div>
                    </div>

                    {[
                        ['Brand', wizardData.brand?.name],
                        ['Product', wizardData.product?.name],
                        ['Audience Profile', wizardData.profile?.name],
                        ['Offer / Hook', wizardData.campaignDetails.offer],
                        ['Urgency', wizardData.campaignDetails.urgency],
                        ['Key Messaging', wizardData.campaignDetails.messaging],
                    ].map(([label, value]) => (
                        <div key={label} className="space-y-0.5">
                            <div className="text-[10px] font-semibold text-gray-400">{label}</div>
                            <div className={`text-sm leading-snug break-words ${value ? 'text-gray-800' : 'text-gray-300'}`}>
                                {value || '—'}
                            </div>
                        </div>
                    ))}
                    </div>
                </aside>
            )}
            </div>

            {/* Navigation */}
            <div className="mt-6 flex items-center justify-between">
                <div></div>
                <div className="flex gap-3">
                    {/* Back button — available on all steps 2–7.
                        Sets skipAutoAdvance before decrementing so profile/product
                        auto-skip effects don't immediately re-trigger. */}
                    {currentStep > 1 && currentStep <= 7 && currentStep !== 6 && (
                        <button
                            onClick={() => {
                                if (fromGetHookd && currentStep === 5) {
                                    navigate('/research');
                                    return;
                                }
                                skipAutoAdvance.current = true;
                                // From Results (7), go back to Campaign (5) to re-generate
                                setCurrentStep(currentStep === 7 ? 5 : currentStep - 1);
                            }}
                            className="flex items-center gap-2 px-6 py-3 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 font-medium"
                        >
                            <ChevronLeft size={20} />
                            {currentStep === 7 ? 'Edit & Re-generate' : fromGetHookd ? 'Back to Research' : 'Back'}
                        </button>
                    )}

                    {/* Next button — steps 2–4 */}
                    {currentStep >= 2 && currentStep <= 4 && (
                        <button
                            onClick={() => setCurrentStep(currentStep + 1)}
                            disabled={
                                (currentStep === 2 && !wizardData.brand) ||
                                (currentStep === 3 && !wizardData.product) ||
                                (currentStep === 4 && !wizardData.profile)
                            }
                            className="flex items-center gap-2 px-8 py-3 bg-purple-600 text-white rounded-lg hover:bg-purple-700 font-medium disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                            Next
                            <ChevronRight size={20} />
                        </button>
                    )}

                    {/* Step 5 — Generate Remix directly (removed Review step) */}
                    {currentStep === 5 && (
                        <button
                            onClick={handleReconstruct}
                            disabled={!wizardData.brand || !wizardData.product || !wizardData.profile || !wizardData.campaignDetails.offer || !wizardData.campaignDetails.messaging}
                            className="flex items-center gap-2 px-8 py-3 bg-gradient-to-r from-purple-600 to-pink-600 text-white rounded-lg hover:from-purple-700 hover:to-pink-700 font-medium shadow-lg disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                            <Sparkles size={20} />
                            Generate Remix
                        </button>
                    )}

                    {currentStep === 7 && (
                        <button
                            onClick={handleReset}
                            className="px-6 py-3 bg-purple-600 text-white rounded-lg hover:bg-purple-700 font-medium"
                        >
                            Create Another Remix
                        </button>
                    )}
                </div>
            </div>
        </div>

        {/* ── Push to Meta Modal ───────────────────────────────────────── */}
        {pushModal && (
            <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
                <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
                    {pushResult ? (
                        /* Success screen */
                        <div className="p-8 text-center">
                            <div className="w-16 h-16 bg-green-100 text-green-600 rounded-full flex items-center justify-center mx-auto mb-4">
                                <CheckCircle size={32} />
                            </div>
                            <h3 className="text-xl font-bold text-gray-900 mb-2">Ad Created in Meta!</h3>
                            <p className="text-gray-600 text-sm mb-1">
                                Ad ID: <code className="font-mono text-purple-700">{pushResult.ad_id}</code>
                            </p>
                            <p className="text-gray-500 text-sm mb-6">
                                Status:{' '}
                                <span className={`font-semibold ${pushResult.status === 'PAUSED' ? 'text-amber-600' : 'text-green-600'}`}>
                                    {pushResult.status}
                                </span>
                                {pushResult.status === 'PAUSED' && ' — Review in Ads Manager before activating.'}
                            </p>
                            <div className="flex flex-col gap-3">
                                <a
                                    href={pushResult.meta_url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="flex items-center justify-center gap-2 px-6 py-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700 font-semibold text-sm"
                                >
                                    <ExternalLink size={16} />
                                    Open in Ads Manager
                                </a>
                                <button
                                    onClick={resetPushModal}
                                    className="px-6 py-3 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 font-medium text-sm"
                                >
                                    Done
                                </button>
                            </div>
                        </div>
                    ) : (
                        /* Form screen */
                        <>
                            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
                                <h3 className="text-lg font-bold text-gray-900">Push to Meta</h3>
                                <button
                                    onClick={resetPushModal}
                                    className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500"
                                >
                                    <X size={18} />
                                </button>
                            </div>

                            <div className="p-6 space-y-5">
                                {/* Ad copy preview */}
                                <div className="bg-purple-50 border border-purple-200 rounded-lg p-4 text-sm">
                                    <p className="font-semibold text-purple-900 mb-1">{pushModal.headline_remix}</p>
                                    <p className="text-gray-700 line-clamp-2 text-xs">{pushModal.body_copy}</p>
                                    <span className="mt-2 inline-block px-2 py-0.5 bg-purple-200 text-purple-800 rounded text-xs font-medium">{pushModal.cta_button}</span>
                                </div>

                                {/* Error banner */}
                                {adSetsError && (
                                    <div className="bg-red-50 border border-red-200 rounded-lg px-4 py-3 text-sm text-red-700">
                                        <strong>Error loading Meta data:</strong> {adSetsError}
                                    </div>
                                )}

                                {/* Ad Set */}
                                <div>
                                    <label className="block text-sm font-semibold text-gray-700 mb-1.5">Ad Set</label>
                                    {adSetsLoading ? (
                                        <div className="flex items-center gap-2 text-sm text-gray-500 py-2">
                                            <RefreshCw size={14} className="animate-spin" />
                                            Loading ad sets…
                                        </div>
                                    ) : (
                                        <>
                                        <select
                                            value={pushForm.adset_id}
                                            onChange={e => {
                                                const newId = e.target.value;
                                                const newAdset = adSets.find(a => a.id === newId);
                                                const newIsLeadGen = newAdset?.campaign?.objective === 'OUTCOME_LEADS';
                                                setPushForm(f => ({ ...f, adset_id: newId, lead_form_id: '', website_url: f.website_url || '' }));
                                                setPages([]);
                                                const requestId = ++pageRequestRef.current;
                                                authFetch(`${API_URL}/facebook/adsets/${encodeURIComponent(newId)}/pages`)
                                                    .then(res => res.ok ? res.json() : Promise.reject(new Error('Pages failed for selected ad set')))
                                                    .then(scopedPages => {
                                                        if (requestId !== pageRequestRef.current) return;
                                                        const list = Array.isArray(scopedPages) ? scopedPages : [];
                                                        setPages(list);
                                                        // Keep the current page_id if still valid for this ad set; otherwise
                                                        // restore this ad set's own last-used Page rather than leaving blank.
                                                        const savedPageId = safeLocalStorageGet(pageStorageKey(newId)) || '';
                                                        setPushForm(f => {
                                                            if (f.page_id && list.some(p => p.id === f.page_id)) return f;
                                                            const candidate = list.some(p => p.id === savedPageId) ? savedPageId : '';
                                                            return { ...f, page_id: candidate, lead_form_id: '' };
                                                        });
                                                    })
                                                    .catch(error => {
                                                        if (requestId === pageRequestRef.current) setAdSetsError(error.message);
                                                    });
                                                if (newIsLeadGen && pushForm.page_id) fetchLeadForms(pushForm.page_id);
                                                if (!newIsLeadGen) setLeadForms([]);
                                            }}
                                            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500"
                                        >
                                            <option value="">Select an ad set…</option>
                                            {(() => {
                                                // Group by campaign name
                                                const groups = {};
                                                adSets.forEach(a => {
                                                    const campName = a.campaign?.name || 'Uncategorized';
                                                    if (!groups[campName]) groups[campName] = [];
                                                    groups[campName].push(a);
                                                });
                                                return Object.entries(groups).map(([campName, sets]) => (
                                                    <optgroup key={campName} label={campName}>
                                                        {sets.map(a => {
                                                            const budget = a.daily_budget
                                                                ? ` · $${(parseInt(a.daily_budget) / 100).toFixed(0)}/day`
                                                                : '';
                                                            const statusTag = a.status && a.status !== 'ACTIVE' ? ` [${a.status}]` : '';
                                                            return (
                                                                <option key={a.id} value={a.id}>
                                                                    {a.name}{budget}{statusTag}
                                                                </option>
                                                            );
                                                        })}
                                                    </optgroup>
                                                ));
                                            })()}
                                        </select>
                                        {/* Lead gen indicator */}
                                        {pushForm.adset_id && adSets.find(a => a.id === pushForm.adset_id)?.campaign?.objective === 'OUTCOME_LEADS' && (
                                            <p className="text-xs text-blue-600 mt-1 font-medium">Lead Generation campaign detected — select a lead form below</p>
                                        )}
                                        </>
                                    )}
                                </div>

                                {/* Facebook Page */}
                                <div>
                                    <label className="block text-sm font-semibold text-gray-700 mb-1.5">Facebook Page</label>
                                    {adSetsLoading ? (
                                        <div className="flex items-center gap-2 text-sm text-gray-500 py-2">
                                            <RefreshCw size={14} className="animate-spin" />
                                            Loading pages…
                                        </div>
                                    ) : (
                                        <select
                                            value={pushForm.page_id}
                                            onChange={e => {
                                                const newPageId = e.target.value;
                                                setPushForm(f => ({ ...f, page_id: newPageId, lead_form_id: '' }));
                                                const selectedAdset = adSets.find(a => a.id === pushForm.adset_id);
                                                if (selectedAdset?.campaign?.objective === 'OUTCOME_LEADS') {
                                                    fetchLeadForms(newPageId);
                                                }
                                            }}
                                            className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500"
                                        >
                                            <option value="">Select a page…</option>
                                            {pages.map(p => (
                                                <option key={p.id} value={p.id}>{p.name}</option>
                                            ))}
                                        </select>
                                    )}
                                </div>

                                {/* Image — generate inline or paste URL */}
                                <div>
                                    <label className="block text-sm font-semibold text-gray-700 mb-1.5">
                                        <Image size={13} className="inline mr-1" />
                                        Ad Image
                                    </label>
                                    {pushForm.image_url ? (
                                        /* Image preview once URL is set */
                                        <div className="border border-gray-200 rounded-lg overflow-hidden">
                                            <img
                                                src={pushForm.image_url}
                                                alt="Ad preview"
                                                className="w-full h-32 object-cover"
                                                onError={e => { e.target.style.display = 'none'; }}
                                            />
                                            <div className="flex items-center gap-2 px-3 py-2 bg-gray-50 border-t border-gray-200">
                                                <p className="text-xs flex-1 truncate">
                                                    {pushForm.image_url === wizardData.template?.image_url
                                                        ? <span className="text-green-600 font-medium">✓ Using your winning ad's image</span>
                                                        : <span className="text-gray-500">{pushForm.image_url}</span>
                                                    }
                                                </p>
                                                <button
                                                    type="button"
                                                    onClick={() => setPushForm(f => ({ ...f, image_url: '' }))}
                                                    className="text-xs text-red-500 hover:text-red-700 font-medium shrink-0"
                                                >
                                                    Replace
                                                </button>
                                            </div>
                                        </div>
                                    ) : (
                                        /* No image yet — generate or paste */
                                        <div className="space-y-2">
                                            {/* Overlay preview — mirrors BatchGenerate amber callout */}
                                            {(pendingNiche || (() => { try { return localStorage.getItem('overlayOfferLine'); } catch(_){return '';} })() || (() => { try { return localStorage.getItem('overlayLogoUrl'); } catch(_){return '';} })()) && (
                                                <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-700">
                                                    <span className="font-semibold">Overlay will include:</span>{' '}
                                                    {[
                                                        pendingNiche,
                                                        (() => { try { return localStorage.getItem('overlayOfferLine') || ''; } catch(_){return '';} })(),
                                                        pushModal?.cta_button || 'GET MY QUOTE',
                                                    ].filter(Boolean).join(' · ')}
                                                    {(() => { try { return localStorage.getItem('overlayLogoUrl'); } catch(_){return '';} })() ? ' · logo' : ''}
                                                </div>
                                            )}
                                            <button
                                                type="button"
                                                onClick={handleGenerateImageInline}
                                                disabled={imageGenerating}
                                                className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-lg border-2 border-dashed border-purple-300 text-purple-700 bg-purple-50 hover:bg-purple-100 font-semibold text-sm disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                            >
                                                {imageGenerating ? (
                                                    <><RefreshCw size={15} className="animate-spin" />Generating image… (30–60s)</>
                                                ) : (
                                                    <><Sparkles size={15} />Generate Image with AI</>
                                                )}
                                            </button>
                                            <div className="flex items-center gap-2 text-xs text-gray-400">
                                                <div className="flex-1 h-px bg-gray-200" />
                                                or paste a URL
                                                <div className="flex-1 h-px bg-gray-200" />
                                            </div>
                                            <input
                                                type="url"
                                                placeholder="https://… (paste any image URL)"
                                                value={pushForm.image_url}
                                                onChange={e => setPushForm(f => ({ ...f, image_url: e.target.value }))}
                                                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500"
                                            />
                                        </div>
                                    )}
                                </div>

                                {/* Lead Form (lead gen campaigns) OR Destination URL (traffic/conversion campaigns) */}
                                {(() => {
                                    const selectedAdset = adSets.find(a => a.id === pushForm.adset_id);
                                    const isLeadGen = selectedAdset?.campaign?.objective === 'OUTCOME_LEADS';
                                    if (isLeadGen) {
                                        return (
                                            <div>
                                                <label className="block text-sm font-semibold text-gray-700 mb-1.5">Lead Form</label>
                                                {leadFormsLoading ? (
                                                    <div className="flex items-center gap-2 text-sm text-gray-500 py-2">
                                                        <RefreshCw size={14} className="animate-spin" />
                                                        Loading lead forms…
                                                    </div>
                                                ) : leadForms.length === 0 ? (
                                                    <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-sm text-amber-800">
                                                        No lead forms found for this page. <a href="https://www.facebook.com/ads/leadgen/create" target="_blank" rel="noopener noreferrer" className="underline font-medium">Create one in Meta</a> first.
                                                    </div>
                                                ) : (
                                                    <select
                                                        value={pushForm.lead_form_id}
                                                        onChange={e => setPushForm(f => ({ ...f, lead_form_id: e.target.value }))}
                                                        className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500"
                                                    >
                                                        <option value="">Select a lead form…</option>
                                                        {leadForms.map(f => (
                                                            <option key={f.id} value={f.id}>{f.name}{f.status && f.status !== 'ACTIVE' ? ` [${f.status}]` : ''}</option>
                                                        ))}
                                                    </select>
                                                )}
                                            </div>
                                        );
                                    }
                                    return (
                                        <div>
                                            <label className="block text-sm font-semibold text-gray-700 mb-1.5">
                                                <Globe size={13} className="inline mr-1" />
                                                Destination URL
                                            </label>
                                            <input
                                                type="url"
                                                placeholder="https://…"
                                                value={pushForm.website_url}
                                                onChange={e => setPushForm(f => ({ ...f, website_url: e.target.value }))}
                                                className="w-full border border-gray-300 rounded-lg px-3 py-2.5 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500"
                                            />
                                        </div>
                                    );
                                })()}

                                {/* Status toggle */}
                                <div>
                                    <label className="block text-sm font-semibold text-gray-700 mb-2">Launch Status</label>
                                    <div className="flex items-center gap-3">
                                        <div className="flex rounded-lg border border-gray-300 overflow-hidden text-sm font-medium">
                                            <button
                                                type="button"
                                                onClick={() => setPushForm(f => ({ ...f, status: 'PAUSED' }))}
                                                className={`px-4 py-2 transition-colors ${pushForm.status === 'PAUSED' ? 'bg-amber-100 text-amber-800' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                                            >
                                                Paused
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => setPushForm(f => ({ ...f, status: 'ACTIVE' }))}
                                                className={`px-4 py-2 transition-colors ${pushForm.status === 'ACTIVE' ? 'bg-green-100 text-green-800' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                                            >
                                                Active
                                            </button>
                                        </div>
                                        {pushForm.status === 'PAUSED' && (
                                            <p className="text-xs text-amber-700">Recommended — review in Meta before going live</p>
                                        )}
                                    </div>
                                </div>
                            </div>

                            <div className="px-6 py-4 border-t border-gray-200 flex gap-3">
                                <button
                                    onClick={resetPushModal}
                                    className="flex-1 px-4 py-2.5 bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 font-medium text-sm"
                                >
                                    Cancel
                                </button>
                                <button
                                    onClick={handlePushToMeta}
                                    disabled={(() => {
                                        const selectedAdset = adSets.find(a => a.id === pushForm.adset_id);
                                        const isLeadGen = selectedAdset?.campaign?.objective === 'OUTCOME_LEADS';
                                        return (
                                            !pushForm.adset_id ||
                                            !pushForm.page_id ||
                                            // adset_id updates synchronously on an ad-set switch, before that
                                            // ad set's own Page list finishes loading — this closes the window
                                            // where Push stays clickable with a still-previous-ad-set's page_id
                                            // (code-auditor pre-push review, HIGH).
                                            !pages.some(p => p.id === pushForm.page_id) ||
                                            !pushForm.image_url ||
                                            (isLeadGen ? !pushForm.lead_form_id : !pushForm.website_url) ||
                                            pushLoading
                                        );
                                    })()}
                                    className="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 text-white rounded-lg font-semibold text-sm disabled:opacity-40 disabled:cursor-not-allowed"
                                    style={{ backgroundColor: '#2D2463' }}
                                >
                                    {pushLoading ? (
                                        <><RefreshCw size={14} className="animate-spin" />Pushing to Meta…</>
                                    ) : (
                                        <>Push to Meta</>
                                    )}
                                </button>
                            </div>
                        </>
                    )}
                </div>
            </div>
        )}
        </>
    );
}
