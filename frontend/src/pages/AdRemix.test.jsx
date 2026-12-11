import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import GetHookdPanel from '../components/GetHookdPanel';
import AdRemix from './AdRemix';

const { authFetch, brands, customerProfiles, toast } = vi.hoisted(() => ({
    authFetch: vi.fn(),
    brands: [
        { id: 'commercial', name: 'Commercial', products: [{ id: 'coverage', name: 'Coverage' }], profileIds: ['contractors'] },
        { id: 'home', name: 'Home', products: [{ id: 'gutters', name: 'Gutters' }, { id: 'roofing', name: 'Roofing' }], profileIds: ['owners', 'buyers'] },
    ],
    customerProfiles: [
        { id: 'contractors', name: 'Contractors' }, { id: 'owners', name: 'Homeowners' }, { id: 'buyers', name: 'Home buyers' },
    ],
    toast: { showError: vi.fn(), showSuccess: vi.fn(), showInfo: vi.fn(), showWarning: vi.fn() },
}));

vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ authFetch }) }));
vi.mock('../context/BrandContext', () => ({ useBrands: () => ({ brands, customerProfiles }) }));
vi.mock('../context/ToastContext', () => ({ useToast: () => toast }));
vi.mock('../lib/facebookApi', () => ({ authFetch }));

function renderFlow(path) {
    render(
        <MemoryRouter initialEntries={[path]}>
            <Routes>
                <Route path="/research" element={<GetHookdPanel />} />
                <Route path="/ad-remix" element={<AdRemix />} />
            </Routes>
        </MemoryRouter>
    );
}

describe('Research to Build New Ad', () => {
    beforeEach(() => {
        const stored = new Map();
        localStorage.getItem.mockImplementation(key => stored.get(key) ?? null);
        localStorage.setItem.mockImplementation((key, value) => stored.set(key, value));
        localStorage.removeItem.mockImplementation(key => stored.delete(key));
        sessionStorage.clear();
        authFetch.mockReset();
    });

    it('builds from the GetHookd reference on one screen with brand-scoped selections', async () => {
        const imageUrl = 'https://example.com/reference.jpg';
        const responses = {
            status: { connected: true },
            saved: { ads: [{ id: 'ad-1', headline: 'Source headline' }] },
            reference: { brand_name: 'Advertiser', headline: 'Source headline', body: 'Source body', reference_image_url: imageUrl },
            'reconstruct-from-url': { headline_remix: 'Our headline', image_generation_prompt: 'Original creative prompt' },
            adsets: [],
            'generate-image': { images: [{ url: 'https://example.com/our-ad.jpg' }] },
        };
        authFetch.mockImplementation(async url => {
            const response = responses[url.split('/').pop()];
            return response ? { ok: true, json: async () => response } : { ok: false, json: async () => ({}) };
        });
        renderFlow('/research');
        fireEvent.click(await screen.findByRole('button', { name: 'Build like this' }));

        expect(await screen.findByRole('heading', { name: 'Build from this ad' })).toBeInTheDocument();
        expect(screen.getByRole('img', { name: 'GetHookd reference creative' })).toHaveAttribute('src', imageUrl);
        expect(screen.getByLabelText(/Offer \/ Hook/)).toHaveValue('Source headline');
        expect(screen.getByLabelText(/Key Messaging/)).toHaveValue('Source body');
        const generate = screen.getByRole('button', { name: 'Generate Remix' });
        expect(generate).toBeDisabled();

        fireEvent.change(screen.getByLabelText('Brand'), { target: { value: 'commercial' } });
        expect(screen.getByLabelText('Product')).toHaveValue('coverage');
        expect(screen.getByLabelText('Audience')).toHaveValue('contractors');
        expect(generate).toBeEnabled();

        fireEvent.change(screen.getByLabelText('Brand'), { target: { value: 'home' } });
        expect(screen.getByLabelText('Product')).toHaveValue('');
        expect(screen.getByLabelText('Audience')).toHaveValue('');
        expect(generate).toBeDisabled();
        fireEvent.change(screen.getByLabelText('Product'), { target: { value: 'gutters' } });
        fireEvent.change(screen.getByLabelText('Audience'), { target: { value: 'owners' } });
        fireEvent.click(generate);

        const requests = authFetch.mock.calls.filter(([url]) => url.endsWith('/ad-remix/reconstruct-from-url'));
        expect(requests).toHaveLength(3);
        expect(JSON.parse(requests[0][1].body)).toMatchObject({
            source_image_url: imageUrl,
            brand_id: 'home',
            product_id: 'gutters',
            profile_id: 'owners',
            campaign_offer: 'Source headline',
            campaign_messaging: 'Source body',
            research_inspiration: { headline: 'Source headline', body: 'Source body' },
        });
        expect(await screen.findByRole('heading', { name: '3 Remix Variations Generated' })).toBeInTheDocument();
        fireEvent.click(screen.getAllByRole('button', { name: 'Push to Meta' })[0]);
        fireEvent.click(await screen.findByRole('button', { name: 'Generate Image with AI' }));
        expect(await screen.findByRole('img', { name: 'Ad preview' })).toHaveAttribute('src', 'https://example.com/our-ad.jpg');
        const [, imageRequest] = authFetch.mock.calls.find(([url]) => url.endsWith('/generated-ads/generate-image'));
        const imagePayload = JSON.parse(imageRequest.body);
        expect(imagePayload).toMatchObject({ imageMode: 'generate', customPrompt: 'Original creative prompt' });
        expect(imagePayload).not.toHaveProperty('productShots');
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        fireEvent.click(screen.getByRole('button', { name: 'Edit & Re-generate' }));
        fireEvent.click(screen.getByRole('button', { name: 'Back to Research' }));
        expect(await screen.findByRole('button', { name: 'Build like this' })).toBeInTheDocument();
    });
});
