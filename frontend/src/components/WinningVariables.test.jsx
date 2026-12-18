import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WinningVariables from './WinningVariables';

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock('../lib/facebookApi', () => ({ authFetch }));

const reply = (json, status = 200) => ({ status, ok: status === 200, json: async () => json });
const base = {
  dimension: 'format', total_spend: 1600, known_spend: 1500, coverage: 0.9375, max_cpl_available: true,
  date_from: '2026-12-01', date_to: '2026-12-14',
  unknown: { creatives: 1, spend: 100, leads: 1, names: ['Abel Test Ad'] }, min_leads: 10,
  concentration: { value: 'Image', share: 0.7, spend: 1050, exposure: 315, drop: 0.3 },
  rows: [
    { value: 'Image', creatives: 3, concepts: 3, spend: 1050, share: 0.7, leads: 40, cpl: 26.25, est_profit: 470, est_partial: false, enough_data: true },
    { value: 'Video', creatives: 1, concepts: 1, spend: 450, share: 0.3, leads: 4, cpl: 112.5, est_profit: -300, est_partial: true, enough_data: false },
  ],
};
const props = { adAccountId: 'act_1', datePreset: 'last_14d', minLeads: 10 };

describe('WinningVariables', () => {
  beforeEach(() => authFetch.mockReset());

  it('asks for the format dimension with the account, range and floor', async () => {
    authFetch.mockResolvedValueOnce(reply(base));
    render(<WinningVariables {...props} />);
    await screen.findByRole('cell', { name: /^Image/ });
    const url = authFetch.mock.calls[0][0];
    expect(url).toContain('/winners/variables?');
    expect(url).toContain('ad_account_id=act_1');
    expect(url).toContain('dimension=format');
    expect(url).toContain('min_leads=10');
    expect(url).toContain('date_preset=last_14d');
  });

  it('sends explicit dates, not the preset, for a custom range', async () => {
    authFetch.mockResolvedValueOnce(reply(base));
    render(<WinningVariables {...props} datePreset="custom" dateFrom="2026-12-01" dateTo="2026-12-14" />);
    await screen.findByRole('cell', { name: /^Image/ });
    const url = authFetch.mock.calls[0][0];
    expect(url).toContain('date_from=2026-12-01');
    expect(url).toContain('date_to=2026-12-14');
    expect(url).not.toContain('date_preset');
  });

  it('shows coverage, the concentration warning with dollar exposure, and the unknown bucket', async () => {
    authFetch.mockResolvedValueOnce(reply(base));
    render(<WinningVariables {...props} />);
    expect(await screen.findByText(/93.7% of spend has a format tag/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('70%');
    expect(screen.getByRole('status')).toHaveTextContent('$315');
    expect(screen.getByRole('status')).not.toHaveTextContent(/second format|consider/i);
    expect(screen.getByText('Format unknown')).toBeInTheDocument();
    expect(screen.getByText(/1 creative with no image\/video tag or file type/)).toBeInTheDocument();
    expect(screen.getByText(/Abel Test Ad/)).toBeInTheDocument();
  });

  it('never gives an under-floor format a profit verdict', async () => {
    authFetch.mockResolvedValueOnce(reply(base));
    render(<WinningVariables {...props} />);
    await screen.findByText('Video');
    expect(screen.getByText(/under the 10-lead floor \(4 leads\)/)).toBeInTheDocument();
    expect(screen.queryByText('-$300')).not.toBeInTheDocument();
    expect(screen.queryByText(/−\$300/)).not.toBeInTheDocument();
  });

  it('shows no profit when the user lacks revenue permission (null from the API)', async () => {
    authFetch.mockResolvedValueOnce(reply({ ...base, concentration: null, rows: [{ ...base.rows[0], est_profit: null }] }));
    render(<WinningVariables {...props} />);
    await screen.findByRole('cell', { name: /^Image/ });
    expect(screen.queryByText('$470')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('says why profit is blank for a user without P&L access', async () => {
    authFetch.mockResolvedValueOnce(reply({ ...base, concentration: null, profit_hidden: true, rows: [{ ...base.rows[0], est_profit: null, profit_per_dollar: null }] }));
    render(<WinningVariables {...props} />);
    expect(await screen.findByText(/Profit is hidden/)).toBeInTheDocument();
  });

  it('discloses what a partial estimate leaves out and shows profit per dollar', async () => {
    authFetch.mockResolvedValueOnce(reply({ ...base, concentration: null, rows: [{ ...base.rows[0], est_partial: true, unestimated_spend: 120, profit_per_dollar: 0.448 }] }));
    render(<WinningVariables {...props} />);
    expect(await screen.findByText(/excludes \$120 with no revenue-per-lead/)).toBeInTheDocument();
    expect(screen.getByText('$0.45')).toBeInTheDocument();
  });

  it('shows the server message and a retry when the load fails', async () => {
    authFetch.mockResolvedValueOnce(reply({ detail: 'Could not load creative variables right now.' }, 502));
    render(<WinningVariables {...props} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load creative variables right now.');
    authFetch.mockResolvedValueOnce(reply(base));
    screen.getByText('Retry').click();
    await waitFor(() => expect(screen.getByRole('cell', { name: /^Image/ })).toBeInTheDocument());
  });
});
