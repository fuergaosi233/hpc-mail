import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { CLAUDE_ACCOUNT_STATUSES, type ClaudeAccountStatus, type MailboxClaudeStatus } from '@hpc-mail/shared';
import { queryKeys } from '@/api/query-keys';
import { mailboxApi } from '@/api/resources';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { FilterChip } from '@/components/ui/filter-chip';
import { formatDateTime } from '@/lib/format';

/** 每个邮箱都假定会注册 Claude：没收到官方来信即「待注册」 */
export const CLAUDE_STATUS_META: Record<ClaudeAccountStatus, { label: string; tone: BadgeTone; hint: string }> = {
  pending: { label: '待注册', tone: 'neutral', hint: '还没收到 Claude 官方来信' },
  signing_in: { label: '注册中', tone: 'caution', hint: '只收到登录链接等官方来信，还没有欢迎信' },
  registered: { label: '已注册', tone: 'accent', hint: '收到欢迎信、Claude 产品邮件或团队邀请' },
  paid: { label: '已付费', tone: 'positive', hint: '收到 Anthropic 收据、订阅确认或席位升级' },
  on_hold: { label: '已暂停', tone: 'caution', hint: '收到访问暂停或扣款失败通知，之后没有新的付款' },
  suspended: { label: '已封号', tone: 'critical', hint: '收到账号封禁通知' },
};

/** 地址（小写）→ Claude 阶段；查询未完成时为 undefined，缺席的地址按 pending 处理 */
export function useClaudeStatus(all = false) {
  const query = useQuery({
    queryKey: queryKeys.mailboxes.claudeStatus(all ? 'all' : 'mine'),
    queryFn: () => mailboxApi.claudeStatus(all),
    staleTime: 60_000,
  });
  const byAddress = useMemo(
    () => (query.data ? new Map(query.data.map((row) => [row.address.toLowerCase(), row])) : undefined),
    [query.data],
  );
  return { ...query, byAddress };
}

export function claudeStatusOf(byAddress: Map<string, MailboxClaudeStatus> | undefined, address: string): ClaudeAccountStatus | undefined {
  if (!byAddress) return undefined;
  return byAddress.get(address.toLowerCase())?.status ?? 'pending';
}

function describe(info: MailboxClaudeStatus | undefined, status: ClaudeAccountStatus): string {
  const lines = [`${CLAUDE_STATUS_META[status].hint}（根据历史来信判定）`];
  if (info?.paid && status === 'suspended') lines.push('封号前已付费');
  if (info?.firstSeenAt) lines.push(`首封官方来信：${formatDateTime(info.firstSeenAt)}`);
  if (info?.suspendedAt) lines.push(`封号通知：${formatDateTime(info.suspendedAt)}`);
  if (info?.team) lines.push(`团队：${info.team}`);
  if (info?.plan) lines.push(`套餐：${info.plan}`);
  if (info?.lastPaidAt) lines.push(`最近付款：${formatDateTime(info.lastPaidAt)}`);
  if (info?.holdAt) lines.push(`暂停/扣款失败：${formatDateTime(info.holdAt)}`);
  if (info?.nextRenewalAt) lines.push(`下次续费（按月推算）：${formatDateTime(info.nextRenewalAt)}`);
  if (info?.lastSubject) lines.push(`最近来信：${info.lastSubject}${info.lastMailAt ? `（${formatDateTime(info.lastMailAt)}）` : ''}`);
  return lines.join('\n');
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 续费日：按月推算；已过而没有新收据时标为逾期（可能没续费） */
export function renewalText(nextRenewalAt: string, now = Date.now()): { text: string; overdue: boolean } {
  const at = new Date(nextRenewalAt);
  const date = `${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
  const days = Math.ceil((at.getTime() - now) / DAY_MS);
  if (days < 0) return { text: `${date} 续费已过 ${-days} 天`, overdue: true };
  return { text: days === 0 ? `${date} 今天续费` : `${date} 续费（${days} 天后）`, overdue: false };
}

export function ClaudeStatusBadge({ byAddress, address }: { byAddress: Map<string, MailboxClaudeStatus> | undefined; address: string }) {
  const status = claudeStatusOf(byAddress, address);
  if (!status) return <span className="text-ink-tertiary">…</span>;
  const info = byAddress?.get(address.toLowerCase());
  const meta = CLAUDE_STATUS_META[status];
  const renewal = info?.nextRenewalAt ? renewalText(info.nextRenewalAt) : null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Badge tone={meta.tone} title={describe(info, status)} aria-label={`Claude ${meta.label}`}>
        {meta.label}
        {info?.plan && (status === 'paid' || status === 'on_hold') && <span>{info.plan}</span>}
        {status === 'suspended' && info?.paid && <span className="opacity-70">·付费</span>}
      </Badge>
      {renewal && (
        <span className={renewal.overdue ? 'text-xs text-caution' : 'text-xs text-ink-tertiary'} title="按最近一次付款加一个月推算">
          {renewal.text}
        </span>
      )}
    </span>
  );
}

/** 按 Claude 阶段计数并筛选；value 为 null 表示全部 */
export function ClaudeStatusFilter({
  addresses,
  byAddress,
  value,
  onChange,
}: {
  addresses: string[];
  byAddress: Map<string, MailboxClaudeStatus> | undefined;
  value: ClaudeAccountStatus | null;
  onChange: (value: ClaudeAccountStatus | null) => void;
}) {
  const counts = useMemo(() => {
    const result = Object.fromEntries(CLAUDE_ACCOUNT_STATUSES.map((status) => [status, 0])) as Record<ClaudeAccountStatus, number>;
    if (byAddress) for (const address of addresses) result[claudeStatusOf(byAddress, address)!] += 1;
    return result;
  }, [addresses, byAddress]);
  if (!byAddress) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2" role="group" aria-label="按 Claude 账号状态筛选">
      <span className="text-sm text-ink-secondary">Claude 账号</span>
      <FilterChip active={value === null} onClick={() => onChange(null)}>
        全部 {addresses.length}
      </FilterChip>
      {CLAUDE_ACCOUNT_STATUSES.map((status) => (
        <FilterChip
          key={status}
          active={value === status}
          title={CLAUDE_STATUS_META[status].hint}
          onClick={() => onChange(value === status ? null : status)}
        >
          {CLAUDE_STATUS_META[status].label} {counts[status]}
        </FilterChip>
      ))}
    </div>
  );
}
