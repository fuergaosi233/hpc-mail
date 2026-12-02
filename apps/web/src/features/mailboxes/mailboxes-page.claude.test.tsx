import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { Mailbox, MailboxClaudeStatus, SessionUser } from '@hpc-mail/shared';
import { CurrentUserContext } from '@/lib/use-session';

const box = (id: number, local: string): Mailbox =>
  ({ id, address: `${local}@example.com`, domain: 'example.com', userId: 1, displayName: '', messageCount: 1, createdAt: '2026-12-01T00:00:00Z' });
const status = (local: string, value: MailboxClaudeStatus['status'], extra: Partial<MailboxClaudeStatus> = {}): MailboxClaudeStatus =>
  ({ address: `${local}@Example.com`, status: value, paid: false, firstSeenAt: null, suspendedAt: null, lastMailAt: null, lastSubject: null, plan: null, team: null, lastPaidAt: null, holdAt: null, nextRenewalAt: null, ...extra });
const mocks = vi.hoisted(() => ({ claudeStatus: vi.fn() }));
vi.mock('./use-my-proxies', () => ({ useMyProxies: () => ({ byAddress: new Map() }) }));
vi.mock('@/api/resources', () => ({ mailboxApi: { claudeStatus: mocks.claudeStatus } }));
vi.mock('@/lib/use-config', () => ({ useDomains: () => ({ data: ['example.com'] }) }));
vi.mock('./use-mailboxes', () => ({
  useSharedMailboxesQuery: () => ({ data: [], isLoading: false, isError: false }),
  useMailboxesQuery: () => ({ data: [box(1, 'fresh'), box(2, 'link'), box(3, 'paid'), box(4, 'banned'), box(5, 'late'), box(6, 'held')], isLoading: false, isError: false }),
}));
import { MailboxesPage } from './mailboxes-page';

const user: SessionUser = { id: 1, username: 'me', role: 'user', createdAt: '', avatarUrl: null, twoFactorEnabled: false };

describe('我的邮箱：Claude 账号状态', () => {
  it('每个邮箱都显示阶段（没有官方来信即待注册），可按阶段筛选', async () => {
    mocks.claudeStatus.mockResolvedValue([
      status('link', 'signing_in', { lastSubject: 'Your secure link to Claude.ai is here' }),
      status('paid', 'paid', { paid: true, plan: 'Max', lastPaidAt: '2026-11-20T00:00:00Z', nextRenewalAt: new Date(Date.now() + 5.5 * 86400000).toISOString() }),
      status('late', 'paid', { paid: true, nextRenewalAt: new Date(Date.now() - 2.5 * 86400000).toISOString() }),
      status('held', 'on_hold', { paid: true, plan: 'Team Premium', team: 'U Nus', holdAt: '2026-12-01T00:00:00Z' }),
      status('banned', 'suspended', { paid: true, suspendedAt: '2026-12-02T00:00:00Z' }),
    ]);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><CurrentUserContext.Provider value={user}><MemoryRouter><MailboxesPage /></MemoryRouter></CurrentUserContext.Provider></QueryClientProvider>);

    const row = (local: string) => screen.getByRole('link', { name: `${local}@example.com` }).closest('tr')!;
    expect(await within(row('fresh')).findByText('待注册')).toBeInTheDocument();
    expect(within(row('link')).getByText('注册中').closest('[title]')!.getAttribute('title')).toContain('Your secure link to Claude.ai is here');
    expect(within(row('paid')).getByLabelText('Claude 已付费')).toHaveTextContent('已付费Max');
    expect(within(row('paid')).getByText(/续费（6 天后）/)).toBeInTheDocument();
    expect(within(row('late')).getByText(/续费已过 2 天/)).toHaveClass('text-caution');
    const held = within(row('held')).getByLabelText('Claude 已暂停');
    expect(held).toHaveTextContent('已暂停Team Premium');
    expect(held.getAttribute('title')).toContain('团队：U Nus');
    expect(within(row('banned')).getByLabelText('Claude 已封号')).toHaveTextContent('已封号·付费');
    expect(mocks.claudeStatus).toHaveBeenCalledWith(false);

    fireEvent.click(screen.getByRole('button', { name: '已封号 1' }));
    expect(screen.queryByRole('link', { name: 'fresh@example.com' })).toBeNull();
    expect(screen.getByRole('link', { name: 'banned@example.com' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '待注册 1' }));
    expect(screen.getByRole('link', { name: 'fresh@example.com' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'banned@example.com' })).toBeNull();
    client.clear();
  });
});
