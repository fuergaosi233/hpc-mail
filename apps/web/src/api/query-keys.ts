import type { ListMessagesQuery } from '@hpc-mail/shared';
import type { QueryClient } from '@tanstack/react-query';

/** 集中式 query key 注册表：前缀分层，失效时按前缀 invalidate。 */
export const queryKeys = {
  config: ['config', 'public'] as const,
  domains: ['domains', 'visible'] as const,
  notifyPrefs: ['notify-prefs'] as const,
  notificationHealth: ['notification-health'] as const,
  session: ['session'] as const,
  sessionForRevision: (revision: number) => ['session', revision] as const,

  mailboxes: {
    root: ['mailboxes'] as const,
    list: (scope: 'mine' | 'all') => ['mailboxes', 'list', scope] as const,
    /** 每个邮箱的 Claude 账号阶段（根据官方来信判定） */
    claudeStatus: (scope: 'mine' | 'all') => ['mailboxes', 'claude-status', scope] as const,
    availability: (localPart: string, domain: string) =>
      ['mailboxes', 'availability', domain, localPart] as const,
    shared: ['mailboxes', 'shared'] as const,
    shares: ['mailboxes', 'shares'] as const,
    shareUsers: (q: string, excludeUserId?: number) => ['mailboxes', 'share-users', q, excludeUserId] as const,
    /** 管理员按 id 读单个邮箱；挂在 mailboxes 下，所有权变化时随 root 一起失效 */
    adminDetail: (id: number) => ['mailboxes', 'admin-detail', id] as const,
  },

  messages: {
    root: ['messages'] as const,
    lists: ['messages', 'list'] as const,
    list: (filters: Partial<ListMessagesQuery>) => ['messages', 'list', filters] as const,
    details: ['messages', 'detail'] as const,
    detail: (id: number, view?: { scope?: string; userId?: number }) =>
      ['messages', 'detail', id, view] as const,
    thread: (id: number, view?: { scope?: string; userId?: number }) =>
      ['messages', 'thread', id, view] as const,
    unreadCount: ['messages', 'unread-count'] as const,
    /** 往来联系人（写信收件人自动补全） */
    contacts: ['messages', 'contacts'] as const,
  },

  apiKeys: {
    root: ['api-keys'] as const,
    list: (scope: 'mine' | 'admin') => ['api-keys', 'list', scope] as const,
  },

  /** 托管域名：我拥有的与共享给我的；管理员查看他人域名的详情也挂在这里 */
  hostedDomains: {
    root: ['hosted-domains'] as const,
    list: ['hosted-domains', 'list'] as const,
    detail: (id: number) => ['hosted-domains', 'detail', id] as const,
    members: (id: number) => ['hosted-domains', 'members', id] as const,
    dnsRecords: (id: number) => ['hosted-domains', 'dns-records', id] as const,
  },

  admin: {
    users: ['admin', 'users'] as const,
    userSearch: (q: string, excludeUserId?: number) => ['admin', 'users', 'search', q, excludeUserId] as const,
    settings: ['admin', 'settings'] as const,
    invites: ['admin', 'invites'] as const,
    domainStatus: (domain: string) => ['admin', 'domain-status', domain] as const,
    domainClaudeStats: ['admin', 'domain-claude-stats'] as const,
    mailboxShares: ['admin', 'mailbox-shares'] as const,
    mailboxSharesOf: (mailboxId: number) => ['admin', 'mailbox-shares', mailboxId] as const,
    hostedDomains: ['admin', 'hosted-domains'] as const,
    hostedDomainList: (filters: { status?: string; q?: string }) => ['admin', 'hosted-domains', filters] as const,
    hostedDomainsHealth: ['admin', 'hosted-domains-health'] as const,

    /** 代理池：库存、统计、绑定、按地址批量查询；写操作后按 proxiesRoot 前缀整体失效 */
    proxiesRoot: ['admin', 'proxies'] as const,
    proxies: (filters: Record<string, unknown>) => ['admin', 'proxies', 'list', filters] as const,
    proxyStats: ['admin', 'proxies', 'stats'] as const,
    proxyBindings: (filters: Record<string, unknown>) => ['admin', 'proxies', 'bindings', filters] as const,
    proxyLookup: (addresses: readonly string[]) => ['admin', 'proxies', 'lookup', addresses] as const,

    /** 1024proxy 采购 */
    proxy1024Root: ['admin', 'proxy-1024'] as const,
    proxy1024Status: ['admin', 'proxy-1024', 'status'] as const,
    proxy1024Catalogue: ['admin', 'proxy-1024', 'catalogue'] as const,
    proxy1024SubUsers: ['admin', 'proxy-1024', 'sub-users'] as const,
    proxyOrdersRoot: ['admin', 'proxy-1024', 'orders'] as const,
    proxyOrders: (filters: Record<string, unknown>) => ['admin', 'proxy-1024', 'orders', 'list', filters] as const,
    proxyOrder: (id: number) => ['admin', 'proxy-1024', 'orders', 'detail', id] as const,

    /** Spaceship 域名采购 */
    domainPurchasesRoot: ['admin', 'domain-purchases'] as const,
    domainPurchaseStatus: ['admin', 'domain-purchases', 'status'] as const,
    domainBatches: (filters: Record<string, unknown>) => ['admin', 'domain-purchases', 'batches', filters] as const,
    domainBatch: (id: number) => ['admin', 'domain-purchases', 'batch', id] as const,
  },

  /** 我认领的地址绑定的代理（/api/proxies/mine）；不进 boot-prefetch */
  myProxies: ['proxies', 'mine'] as const,
} as const;

/** Ownership changes affect visibility, counts and administration together. Drop old private mail first. */
export function invalidateMailboxOwnership(client: QueryClient): void {
  void client.resetQueries({ queryKey: queryKeys.messages.root });
  for (const queryKey of [queryKeys.mailboxes.root, queryKeys.admin.users, queryKeys.admin.mailboxShares]) {
    void client.invalidateQueries({ queryKey });
  }
}
