import { describe, expect, it } from 'vitest';
import { parseApiError, validateRuleNumbers, ruleNumbersForPayload, lookbackShort, accountTimezoneText } from './autoPauseRules';

describe('auto-pause rule helpers', () => {
  it('formats string, object, and validation errors', () => {
    expect(parseApiError({ detail: 'Nope' })).toBe('Nope');
    expect(parseApiError({ detail: { message: 'Too large' } })).toBe('Too large');
    expect(parseApiError({ detail: [{ loc: ['body', 'threshold'], msg: 'invalid' }] })).toBe('invalid (threshold)');
  });

  it('rejects unsafe or incomplete rule numbers', () => {
    expect(validateRuleNumbers({ metric: 'cpl', threshold: '', min_spend: 20, action: 'pause' })).toMatch(/threshold/i);
    expect(validateRuleNumbers({ metric: 'ctr', threshold: 101, min_spend: 20, action: 'pause' })).toMatch(/at most 100/i);
    expect(validateRuleNumbers({ metric: 'cpl', threshold: 50, min_spend: 0, action: 'pause' })).toMatch(/at least \$1/i);
    expect(validateRuleNumbers({ metric: 'cpl', threshold: 50, min_spend: 0, action: 'notify' })).toBeNull();
    expect(validateRuleNumbers({ metric: 'cpl', threshold: 50, min_spend: 20, action: 'increase_budget', budget_adjust_pct: 20 })).toBeNull();
    expect(validateRuleNumbers({ metric: 'cpl', threshold: 50, min_spend: 20, action: 'increase_budget', budget_adjust_pct: 20.5 })).toMatch(/whole number/i);
  });

  it('accepts decimal thresholds up to 2 places; min_spend stays whole dollars', () => {
    expect(validateRuleNumbers({ metric: 'cpl', threshold: '12.5', min_spend: 20, action: 'pause' })).toBeNull();
    expect(validateRuleNumbers({ metric: 'roas', threshold: '1.5', min_spend: 20, action: 'pause' })).toBeNull();
    expect(validateRuleNumbers({ metric: 'ctr', threshold: '0.5', min_spend: 20, action: 'pause' })).toBeNull();
    expect(validateRuleNumbers({ metric: 'cpl', threshold: '12.25', min_spend: 20, action: 'pause' })).toBeNull();
    expect(validateRuleNumbers({ metric: 'cpl', threshold: '12.255', min_spend: 20, action: 'pause' })).toMatch(/2 decimal/i);
    expect(validateRuleNumbers({ metric: 'roas', threshold: '0', min_spend: 20, action: 'pause' })).toMatch(/above 0/i);
    expect(validateRuleNumbers({ metric: 'roas', threshold: 'abc', min_spend: 20, action: 'pause' })).toMatch(/threshold/i);
    expect(validateRuleNumbers({ metric: 'cpl', threshold: 50, min_spend: '1.5', action: 'pause' })).toMatch(/whole number/i);
    expect(validateRuleNumbers({ metric: 'cpl', threshold: 50, min_spend: '', action: 'notify' })).toBeNull();
    expect(validateRuleNumbers({ metric: 'cpl', threshold: 50, min_spend: '', action: 'pause' })).toMatch(/at least \$1/i);
  });

  it('labels lookbacks, defaulting to last 7 days', () => {
    expect(lookbackShort('today')).toBe('today');
    expect(lookbackShort('last_3d')).toBe('last 3 days');
    expect(lookbackShort(undefined)).toBe('last 7 days');
  });

  it('sends numbers, never strings, and 0 for an empty notify min_spend', () => {
    expect(ruleNumbersForPayload({ threshold: '50', min_spend: '20', budget_adjust_pct: '20' }, true)).toEqual({ threshold: 50, min_spend: 20, budget_adjust_pct: 20 });
    expect(ruleNumbersForPayload({ threshold: '1.5', min_spend: '20' }, false).threshold).toBe(1.5);
    expect(ruleNumbersForPayload({ threshold: '50', min_spend: '', budget_adjust_pct: '20' }, false)).toEqual({ threshold: 50, min_spend: 0, budget_adjust_pct: null });
  });
});

describe('accountTimezoneText', () => {
  const now = new Date('2026-12-22T15:05:00Z');
  it('falls back to generic copy while loading or when nothing could be read', () => {
    expect(accountTimezoneText([], now)).toBe("In the ad account's timezone.");
    expect(accountTimezoneText([null], now)).toBe("In the ad account's timezone.");
  });
  it('names one timezone and the time there now', () => {
    expect(accountTimezoneText(['America/New_York'], now)).toBe("In the ad account's timezone, America/New_York (it's Tue 10:05 AM there now).");
    expect(accountTimezoneText(['America/New_York', 'America/New_York'], now)).toContain('America/New_York (it');
  });
  it('lists several timezones, and says when one could not be read', () => {
    expect(accountTimezoneText(['America/New_York', 'America/Los_Angeles'], now)).toBe("Each rule uses its own ad account's timezone: America/New_York, America/Los_Angeles.");
    expect(accountTimezoneText(['America/New_York', null], now)).toBe("Each rule uses its own ad account's timezone: America/New_York, plus one that couldn't be read.");
  });
  it('survives a timezone name the browser does not know', () => {
    expect(accountTimezoneText(['Not/AZone'], now)).toBe("In the ad account's timezone, Not/AZone.");
  });
});
