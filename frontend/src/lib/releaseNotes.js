// "What's new" entries (Steve, 2026-11-11). Newest first. Shown three ways: once at login (WhatsNewModal),
// all of them on /whats-new (sidebar), and, for `hint: true`, as a one-time note on the page in `path` for
// HINT_DAYS after `date`. Add an entry in the same commit as any change the buyers will notice. Plain language,
// one or two sentences, say where to find it. `id` must only ever increase. Use `hint` only for changes to
// something they do day to day.
export const RELEASE_NOTES = [
    {
        id: 22,
        date: '2026-12-23',
        path: '/facebook-campaigns',
        title: 'Unlock a stuck launch without its original tab',
        body: 'If more than one partial launch is locked on an ad account, the launch screen now lists each one with its ads, campaign and ad set. Check one in Ads Manager, then click "Reconciled — unlock". You no longer need the tab that started it. After a partial failure, the summary also points you to the step that\'s actually safe next.',
    },
    {
        id: 21,
        date: '2026-12-22',
        path: '/facebook-campaigns',
        title: 'Launch summary names ads Meta created but we didn\'t save',
        body: 'If a launch partly fails, the summary now also lists any ad that was created in Meta but didn\'t save in the Ad Builder, with its Ad ID and ad set ID. It may already be live, so check its status in Ads Manager, and don\'t launch it twice.',
    },
    {
        id: 20,
        date: '2026-12-22',
        path: '/auto-pause-rules',
        title: 'Rules say why they didn\'t act',
        body: 'On Auto-Pause Rules, each rule\'s "Last checked" line now says when the last check skipped it and why: outside its schedule, spend below the minimum, no data yet, or the ad set already paused. The schedule settings also name the ad account\'s timezone and the time there now.',
    },
    {
        id: 19,
        date: '2026-12-22',
        path: '/auto-pause-rules',
        hint: true,
        title: 'Rules can watch today\'s spend, and take decimals',
        body: 'When you add or edit a rule, pick "Judge on": Today so far, Last 3 days or Last 7 days. Last 7 days is still the default; it doesn\'t see today, so a blowup this morning isn\'t caught until tomorrow. Thresholds now take decimals, like ROAS 1.5 or CTR 0.5.',
    },
    {
        id: 18,
        date: '2026-12-02',
        path: '/auto-pause-rules',
        hint: true,
        title: 'Rules can run on a schedule',
        body: 'When you add or edit a rule, tick "Run on a schedule". It starts at 9 AM to 5 PM, every day, in the ad account\'s timezone; change the hours and days as you need. Outside them the rule does nothing, so spend isn\'t protected then.',
    },
    {
        id: 17,
        date: '2026-12-01',
        path: '/ad-remix',
        title: 'Pushing to Meta twice can\'t make a second ad',
        body: 'On Build New Ad, retrying a push to Meta or reopening the push window while one is running no longer creates a duplicate ad.',
    },
    {
        id: 16,
        date: '2026-11-30',
        path: '/facebook-campaigns',
        title: 'Failed ads listed by name',
        body: 'If some ads in a launch fail, the launch summary names each one with Meta\'s reason and counts any that weren\'t attempted.',
    },
    {
        id: 15,
        date: '2026-11-30',
        path: '/campaign-performance',
        title: 'HELOC and Home Equity show revenue',
        body: 'Those ad accounts\' rows on Campaign Performance now show revenue, so ROAS and profit fill in.',
    },
    {
        id: 14,
        date: '2026-11-30',
        path: '/campaign-performance',
        hint: true,
        title: 'Campaign Performance opens on live or spent ad sets',
        body: 'Paused ad sets with no spend in the date range are hidden. Clear the "Active or spent" chip to show them; search still finds everything. The budget total counts active ad sets only, and the Brand column is gone.',
    },
    {
        id: 13,
        date: '2026-11-19',
        path: '/campaign-performance',
        title: 'Max CPL uses the last 7 days',
        body: 'Max CPL is now based on the last 7 full days of revenue per lead (was 30), so it follows payout changes faster. Over/under counts can shift when payouts change.',
    },
    {
        id: 12,
        date: '2026-11-18',
        path: '/research',
        title: 'Your GetHookd saved ads are on Research',
        body: 'Research opens on "From GetHookd": pick a saved ad, or paste a GetHookd link, and click "Build like this" to start a new ad from it. The older tools are under "More research tools".',
    },
    {
        id: 11,
        date: '2026-11-18',
        path: '/facebook-campaigns',
        title: 'Calmer look, one less step',
        body: 'New font and neutral colors. Launch Ads remembers the ad account you used last, skips the Account page and shows "Launching into <account>" at the top. Check it before you launch; Back still reaches the Account page.',
    },
    {
        id: 10,
        date: '2026-11-17',
        title: 'Send feedback from any page',
        body: '"Send feedback" at the bottom of the sidebar goes straight to Steve, with the page you were on.',
    },
    {
        id: 9,
        date: '2026-11-17',
        path: '/facebook-campaigns',
        title: 'Drive copy matches by file name',
        body: 'Copy in a Drive folder\'s doc attaches to the media file it names. A file the doc doesn\'t name gets no copy instead of a guess, and you type its headline and text before it can launch.',
    },
    {
        id: 8,
        date: '2026-11-17',
        path: '/facebook-campaigns',
        title: 'Warnings before an unusually big launch',
        body: 'A budget far above the account\'s usual, or a launch adding more than half its daily spend, asks you to confirm. A Commercial launch on a Page other than DailyInsurance.news offers a one-click switch. The Drive review shows a feed-style preview.',
    },
    {
        id: 7,
        date: '2026-11-14',
        path: '/facebook-campaigns',
        title: 'Confirm before launching into a live campaign',
        body: 'When you add ads or a new ad set to a campaign that is Active in Meta, tick "Yes, deliver now" above the Launch button first. Those ads start spending the moment they are created. Paused, scheduled and brand-new campaigns are unchanged.',
    },
    {
        id: 6,
        date: '2026-11-11',
        path: '/pnl',
        title: 'Profit/Loss by campaign',
        body: 'Profit/Loss now reads left to right as revenue − spend − costs = net profit. Below it, a "By campaign" table (All ad accounts) shows spend, revenue and gross profit for Commercial Insurance, Auto Insurance and Trusted Home Service, with monthly costs beside it. Rows with an arrow open to show each ad account.',
    },
    {
        id: 5,
        date: '2026-11-10',
        path: '/facebook-campaigns',
        title: 'Winners in the Drive picker',
        body: 'Proven creatives now carry an amber "Winner #N" badge with estimated profit when you pick from Drive. Use the "Winners" button next to "Launch ready" to see just those, across every folder.',
    },
    {
        id: 4,
        date: '2026-11-10',
        path: '/campaign-performance',
        title: 'Winning ads tab',
        body: 'Campaign Performance has a new "Winning ads" tab ranking individual creatives by estimated profit (10+ leads). Group by Concept to see which message works across niches. "Relaunch" opens Launch Ads with that Drive file selected; you pick the ad set.',
    },
    {
        id: 3,
        date: '2026-11-10',
        path: '/campaign-performance',
        title: 'Budget-raise suggestions',
        body: 'The Proposals panel on Campaign Performance suggests +20% budget raises for ad sets profitable over the last 7 days. Approve applies it after a live check in Meta; Dismiss records why.',
    },
    {
        id: 2,
        date: '2026-11-08',
        path: '/facebook-campaigns',
        title: 'Names fill themselves in',
        body: 'On Launch Ads, pick Wave and Niche (campaign) and type the Angle (ad set): campaign, ad set and ad names build in your format. Drive files already named like WW8-FUN-02-... become the ad name as-is. You can still type over any name.',
    },
    {
        id: 1,
        date: '2026-11-07',
        path: '/campaign-performance',
        title: 'Campaign Performance, table first',
        body: 'Yesterday\'s close is one line at the top (Details for the full card). The line above the table shows how many ad sets are over and under Max CPL, with spend; click a count to filter. Compass and Intelligence are tabs.',
    },
];

export const LATEST_RELEASE_ID = RELEASE_NOTES.reduce((max, note) => Math.max(max, note.id), 0);

// First visit with nothing recorded: only show what shipped in the last two weeks, not the whole history.
export const FIRST_VISIT_DAYS = 14;

export function notesToShow(lastSeenId, today = new Date()) {
    if (lastSeenId != null) return RELEASE_NOTES.filter(note => note.id > lastSeenId);
    const cutoff = new Date(today.getTime() - FIRST_VISIT_DAYS * 24 * 60 * 60 * 1000);
    return RELEASE_NOTES.filter(note => new Date(`${note.date}T12:00:00Z`) >= cutoff);
}

// Hints: a one-time note on a page about a recent change to it.
export const HINT_DAYS = 21;

const dayNumber = iso => Math.floor(Date.parse(`${iso}T12:00:00Z`) / 86400000);
const localIso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// Newest hint for this page that isn't dismissed and shipped within HINT_DAYS.
export function hintForPath(pathname, dismissedIds = [], today = new Date()) {
    const todayNum = dayNumber(localIso(today));
    const dismissed = new Set(dismissedIds);
    return RELEASE_NOTES
        .filter(note => note.hint && note.path === pathname && !dismissed.has(note.id))
        .filter(note => { const age = todayNum - dayNumber(note.date); return age >= 0 && age <= HINT_DAYS; })
        .sort((a, b) => b.id - a.id)[0] || null;
}
