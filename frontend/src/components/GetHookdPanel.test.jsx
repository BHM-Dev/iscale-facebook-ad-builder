import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import GetHookdPanel from './GetHookdPanel';

const { authFetch, toast } = vi.hoisted(() => ({
    authFetch: vi.fn(),
    toast: { showError: vi.fn(), showWarning: vi.fn() },
}));
vi.mock('../lib/facebookApi', () => ({ authFetch }));
vi.mock('../context/ToastContext', () => ({ useToast: () => toast }));

const first = { id: 1, brand_name: 'Coverage Co', headline: 'Compare plans', body: 'Insurance for small shops', format: 'image' };
const second = { id: 2, brand_name: 'Home Co', headline: 'Replace old gutters', body: 'Gutter installation', format: 'video' };
const reply = (json, status = 200) => ({ status, ok: status === 200, json: async () => json });

function renderPanel() {
    return render(<MemoryRouter><GetHookdPanel /></MemoryRouter>);
}

describe('GetHookd saved ads', () => {
    beforeEach(() => authFetch.mockReset());

    it('loads saves in one request and filters across loaded pages without duplicates', async () => {
        authFetch.mockResolvedValueOnce(reply({ ads: [first], total: 25 }));
        authFetch.mockResolvedValueOnce(reply({ ads: [first, second], total: 25 }));
        renderPanel();

        expect(await screen.findByText('Compare plans')).toBeInTheDocument();
        expect(authFetch).toHaveBeenCalledTimes(1);
        expect(authFetch.mock.calls[0][0]).toMatch(/\/gethookd\/saved$/);
        const search = screen.getByRole('searchbox', { name: 'Search loaded ads' });
        fireEvent.change(search, { target: { value: 'Coverage shops' } });
        expect(screen.getByText('Compare plans')).toBeInTheDocument();
        fireEvent.change(search, { target: { value: 'gutter installation' } });
        expect(screen.getByText('No matching ads in the pages loaded so far.')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Load more saved ads' }));
        expect(await screen.findByText('Replace old gutters')).toBeInTheDocument();
        expect(screen.getByText('1 of 2 loaded')).toBeInTheDocument();
        expect(authFetch.mock.calls[1][0]).toMatch(/\/gethookd\/saved\?page=2$/);
        expect(screen.queryByRole('button', { name: 'Load more saved ads' })).not.toBeInTheDocument();
        fireEvent.change(search, { target: { value: '' } });
        fireEvent.change(screen.getByRole('combobox', { name: 'Ad format' }), { target: { value: 'image' } });
        expect(screen.getByText('Compare plans')).toBeInTheDocument();
        expect(screen.queryByText('Replace old gutters')).not.toBeInTheDocument();
    });

    it('keeps saved ads visible and retries the same page after a fetch error', async () => {
        authFetch.mockResolvedValueOnce(reply({ ads: [first], total: 25 }));
        authFetch.mockResolvedValueOnce(reply({ detail: 'Try again in a minute' }, 429));
        authFetch.mockResolvedValueOnce(reply({ ads: [second], total: 25 }));
        renderPanel();
        fireEvent.click(await screen.findByRole('button', { name: 'Load more saved ads' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Try again in a minute');
        expect(screen.getByText('Compare plans')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(await screen.findByText('Replace old gutters')).toBeInTheDocument();
        expect(authFetch.mock.calls[1][0]).toEqual(authFetch.mock.calls[2][0]);
    });

    it('checks connection status only when the initial saved request is unavailable', async () => {
        authFetch.mockResolvedValueOnce(reply({}, 503));
        authFetch.mockResolvedValueOnce(reply({ connected: false }));
        renderPanel();
        expect(await screen.findByText(/GetHookd isn't connected yet/)).toBeInTheDocument();
        expect(authFetch.mock.calls[1][0]).toMatch(/\/gethookd\/status$/);
        expect(screen.queryByRole('textbox', { name: 'GetHookd ad link' })).not.toBeInTheDocument();
    });

    it('discards a reference that finishes after the user leaves Research', async () => {
        let finishReference;
        authFetch.mockResolvedValueOnce(reply({ ads: [first, second], total: 2 }));
        authFetch.mockImplementationOnce(() => new Promise(resolve => { finishReference = resolve; }));
        const { unmount } = renderPanel();
        fireEvent.click((await screen.findAllByRole('button', { name: 'Build like this' }))[0]);
        expect(screen.getByRole('button', { name: 'Build like this' })).toBeDisabled();
        const { signal } = authFetch.mock.calls[1][1];
        unmount();
        expect(signal.aborted).toBe(true);
        await act(async () => { finishReference(reply({ headline: first.headline })); });
        expect(localStorage.setItem).not.toHaveBeenCalled();
    });
});
