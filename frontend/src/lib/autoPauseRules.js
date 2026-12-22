export const RULE_WARN_ABOVE = { cpl: 500, cpa: 500, ctr: 20, roas: 10 };
export const RULE_CAPS = { cpl: 10000, cpa: 10000, ctr: 100, roas: 20 };

export { parseApiError } from './apiErrors';

export const validateRuleNumbers = ({ metric, threshold, min_spend, action, budget_adjust_pct }) => {
  const value = Number(threshold);
  const spend = Number(min_spend);
  const cap = RULE_CAPS[metric] || 10000;
  // Threshold may be a decimal (ROAS 1.5, CTR 0.5) up to 2 places; min_spend stays whole dollars (integer on the server).
  if (threshold === '' || threshold == null || !Number.isFinite(value) || value <= 0 || value > cap) return `Threshold must be a number above 0 and at most ${cap}.`;
  if (Math.abs(Math.round(value * 100) - value * 100) > 1e-6) return 'Threshold can have at most 2 decimal places.';
  if (min_spend === '' || min_spend == null) return action === 'notify' ? null : 'Minimum spend must be at least $1 for this action.';
  if (!Number.isInteger(spend) || spend < 0) return 'Minimum spend must be a whole number of dollars.';
  if (spend < 1 && action !== 'notify') return 'Minimum spend must be at least $1 for this action.';
  if (['increase_budget', 'decrease_budget', 'increase_bid', 'decrease_bid'].includes(action)) {
    const pct = Number(budget_adjust_pct);
    if (!Number.isInteger(pct) || pct < 1 || pct > 100) return 'Adjustment percentage must be a whole number from 1 to 100.';
  }
  return null;
};

// Form inputs hold strings; the API wants numbers. An empty notify min_spend becomes 0.
export const ruleNumbersForPayload = ({ threshold, min_spend, budget_adjust_pct }, sendPercent) => ({
  threshold: Number(threshold),
  min_spend: min_spend === '' || min_spend == null ? 0 : Number(min_spend),
  budget_adjust_pct: sendPercent ? Number(budget_adjust_pct) : null,
});

// Which insights window a rule is judged on. Meta's last_3d/last_7d exclude today.
export const LOOKBACK_OPTIONS = [
  { value: 'today', label: 'Today so far', short: 'today' },
  { value: 'last_3d', label: 'Last 3 days (not today)', short: 'last 3 days' },
  { value: 'last_7d', label: 'Last 7 days (not today)', short: 'last 7 days' },
];
export const DEFAULT_LOOKBACK = 'last_7d';
export const lookbackShort = (value) => (LOOKBACK_OPTIONS.find(o => o.value === value) || LOOKBACK_OPTIONS[2]).short;

// Time-window form copy (2026-12-22): name the clock the schedule runs on. `zones` has one entry per
// distinct ad account of the targets: its Meta timezone name, or null if it couldn't be read.
function nowIn(tz, now) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(now);
  } catch {
    return null;
  }
}

export function accountTimezoneText(zones = [], now = new Date()) {
  const known = [...new Set(zones.filter(Boolean))];
  if (!known.length) return "In the ad account's timezone.";
  if (known.length === 1 && zones.every(Boolean)) {
    const t = nowIn(known[0], now);
    return `In the ad account's timezone, ${known[0]}${t ? ` (it's ${t} there now)` : ''}.`;
  }
  const unread = zones.some(z => !z) ? ', plus one that couldn\'t be read' : '';
  return `Each rule uses its own ad account's timezone: ${known.join(', ')}${unread}.`;
}
