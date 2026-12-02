import type { ClaudeAccountStatus, MailboxClaudeStatus } from '@hpc-mail/shared';
import type { Env } from '../types.js';

/**
 * 由官方来信归纳每个收件地址的 Claude 账号事实（claude_address_facts），供随机后缀按封号风险分配。
 *
 * 口径：只认官方发件人；欢迎信、收据、订阅确认、封号信或任意 Claude 产品邮件算账号，只有登录魔法链接的不算。
 * 归纳幂等且单调：标志只会由否变是、时间取最早，cron 窗口重叠或永久删除前补归纳都可以重复执行。
 * 依据是 MIME From 与主题，没有校验 DKIM，界面上写作「根据历史来信判定」。
 *
 * migrations/0019_claude_address_facts.sql 的一次性回填复制了同一条语句（作用范围 1 = 1），改口径时一并更新。
 */

const FROM = 'lower(from_address)';
const OFFICIAL = `(${FROM} LIKE '%@email.claude.com' OR ${FROM} LIKE '%@mail.anthropic.com'
    OR ${FROM} LIKE '%@research.anthropic.com' OR ${FROM} LIKE '%anthropic-safeguards%')`;
const SUSPENDED = `subject LIKE 'Your account has been suspended%'`;
const PAID = `(subject LIKE 'Your receipt from Anthropic%' OR subject LIKE '%subscription is confirmed%')`;
const ACCOUNT = `(${SUSPENDED} OR ${PAID} OR subject LIKE 'Welcome to Claude%' OR ${FROM} LIKE '%@email.claude.com')`;

/**
 * scope 是限定 messages 范围的 SQL 条件（含 ? 占位），由调用方绑定参数。
 * D1 没有 STAT4，规划器会为省掉 GROUP BY 排序沿其他索引扫全表，所以显式指定与 scope 对应的索引。
 */
export function harvestSql(scope: string, index: 'idx_messages_created_id' | 'idx_messages_purge_token'): string {
  return `INSERT INTO claude_address_facts (address, domain, paid, suspended, first_seen_at, suspended_at)
  SELECT address, domain, MAX(${PAID}), MAX(${SUSPENDED}), MIN(created_at), MIN(CASE WHEN ${SUSPENDED} THEN created_at END)
  FROM messages INDEXED BY ${index}
  WHERE ${scope} AND direction = 'inbound' AND send_channel <> 'internal' AND ${OFFICIAL}
  GROUP BY address HAVING MAX(${ACCOUNT}) = 1
  ON CONFLICT(address) DO UPDATE SET
    paid = MAX(claude_address_facts.paid, excluded.paid),
    suspended = MAX(claude_address_facts.suspended, excluded.suspended),
    first_seen_at = MIN(claude_address_facts.first_seen_at, excluded.first_seen_at),
    suspended_at = COALESCE(MIN(claude_address_facts.suspended_at, excluded.suspended_at),
      claude_address_facts.suspended_at, excluded.suspended_at)`;
}

/** 永久删除前归纳即将删除的邮件，与删除同一个 batch 提交 */
export function harvestPurgeStatement(env: Env, token: string): D1PreparedStatement {
  return env.db.prepare(harvestSql('purge_token = ?', 'idx_messages_purge_token')).bind(token);
}

/** 归纳 since 之后收到的邮件；cron 用重叠窗口兜住邮件到达与统计之间的间隔 */
export async function harvestRecentClaudeFacts(env: Env, sinceMs: number): Promise<number> {
  const result = await env.db.prepare(harvestSql('created_at >= ?', 'idx_messages_created_id')).bind(sinceMs).run();
  return result.meta.changes ?? 0;
}

/*
 * 展示用口径（GET /api/mailboxes/claude-status），比上面的 facts 归纳更宽：线上号多是 Claude Team 成员，
 * 信号是团队邀请、席位升级、访问暂停，而非个人订阅。facts 口径影响随机分配，保持不变。
 * 主题取自 2026-12 生产库实际来信；PostgreSQL 的 LIKE 区分大小写，引号有 ' 与 ’ 两种，用 % 跨过。
 */
const INVITE = `subject LIKE 'You%re invited to join % on Claude%'`;
const SEAT_UPGRADED = `subject LIKE 'Your seat was upgraded%'`;
const ON_HOLD = `(subject LIKE 'Your access to Claude is on hold%' OR subject LIKE '%payment to Anthropic%unsuccessful%')`;
const PAYMENT = `(${PAID} OR ${SEAT_UPGRADED})`;
const SHOWN_ACCOUNT = `(${ACCOUNT} OR ${INVITE} OR ${SEAT_UPGRADED} OR ${ON_HOLD})`;
const CONFIRMED_PLAN = `CASE WHEN subject LIKE '%Max%subscription is confirmed%' THEN 'Max'
  WHEN subject LIKE '%Team%subscription is confirmed%' THEN 'Team'
  WHEN subject LIKE '%Pro%subscription is confirmed%' THEN 'Pro' END`;

/** CASE 包一层：PostgreSQL 的 boolean 不能直接 MAX */
const flag = (condition: string) => `MAX(CASE WHEN ${condition} THEN 1 ELSE 0 END) OVER (PARTITION BY m.address)`;
const latest = (condition: string) => `MAX(CASE WHEN ${condition} THEN m.created_at END) OVER (PARTITION BY m.address)`;
/** 满足条件的最近一封的某个值 */
const latestValue = (value: string, condition: string) => `FIRST_VALUE(CASE WHEN ${condition} THEN ${value} END) OVER (PARTITION BY m.address
  ORDER BY CASE WHEN ${condition} THEN 0 ELSE 1 END, m.created_at DESC, m.id DESC ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)`;

/**
 * 每个邮箱的 Claude 账号阶段：现存官方来信实时归纳（不等 cron），再与 claude_address_facts 合并
 * （邮件被永久删除后注册/付费/封号仍在）。只读范围内邮箱的来信，走 address 索引。
 * 口径片段只引用 subject/from_address，mailboxes 没有同名列，所以不加表前缀。
 */
export async function listMailboxClaudeStatus(env: Env, scope: { userId: number } | { all: true }): Promise<MailboxClaudeStatus[]> {
  const where = 'userId' in scope ? 'mb.user_id = ?' : '1 = 1';
  const binds = 'userId' in scope ? [scope.userId] : [];
  const live = env.db.prepare(`SELECT address, subject, created_at, suspended, paid, account, seat, first_at, suspended_at,
      paid_at, hold_at, plan, invite FROM (
      SELECT m.address, m.subject, m.created_at,
        ROW_NUMBER() OVER (PARTITION BY m.address ORDER BY m.created_at DESC, m.id DESC) AS rn,
        ${flag(SUSPENDED)} AS suspended, ${flag(PAYMENT)} AS paid, ${flag(SHOWN_ACCOUNT)} AS account, ${flag(SEAT_UPGRADED)} AS seat,
        MIN(m.created_at) OVER (PARTITION BY m.address) AS first_at,
        MIN(CASE WHEN ${SUSPENDED} THEN m.created_at END) OVER (PARTITION BY m.address) AS suspended_at,
        ${latest(PAYMENT)} AS paid_at, ${latest(ON_HOLD)} AS hold_at,
        ${latestValue(CONFIRMED_PLAN, `${CONFIRMED_PLAN} IS NOT NULL`)} AS plan,
        ${latestValue('subject', INVITE)} AS invite
      FROM mailboxes mb JOIN messages m ON m.address = mb.address
      WHERE ${where} AND m.direction = 'inbound' AND m.send_channel <> 'internal' AND ${OFFICIAL}
    ) t WHERE rn = 1`).bind(...binds);
  const facts = env.db.prepare(`SELECT f.address, f.paid, f.suspended, f.first_seen_at, f.suspended_at
    FROM claude_address_facts f JOIN mailboxes mb ON mb.address = f.address WHERE ${where}`).bind(...binds);
  const [liveResult, factsResult] = await env.db.batch([live, facts]);

  const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));
  const truthy = (value: unknown) => value === true || Number(value) > 0;
  const minOf = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));
  const empty: ClaudeEvidence = { paid: false, suspended: false, account: false, seat: false, first: null, suspendedAt: null,
    last: null, subject: null, paidAt: null, holdAt: null, plan: null, team: null };
  const entries = new Map<string, ClaudeEvidence>();
  for (const row of (liveResult?.results ?? []) as Record<string, unknown>[]) {
    entries.set(String(row.address), {
      paid: truthy(row.paid), suspended: truthy(row.suspended), account: truthy(row.account), seat: truthy(row.seat),
      first: num(row.first_at), suspendedAt: num(row.suspended_at), last: num(row.created_at), subject: (row.subject as string | null) ?? null,
      paidAt: num(row.paid_at), holdAt: num(row.hold_at), plan: (row.plan as string | null) ?? null,
      team: teamFromInvite(row.invite as string | null),
    });
  }
  for (const row of (factsResult?.results ?? []) as Record<string, unknown>[]) {
    const address = String(row.address);
    const entry = entries.get(address) ?? empty;
    entries.set(address, {
      ...entry, account: true, paid: entry.paid || truthy(row.paid), suspended: entry.suspended || truthy(row.suspended),
      first: minOf(entry.first, num(row.first_seen_at)), suspendedAt: minOf(entry.suspendedAt, num(row.suspended_at)),
    });
  }
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return [...entries].map(([address, e]) => ({
    address,
    status: claudeStatusOf(e),
    paid: e.paid,
    firstSeenAt: iso(e.first),
    suspendedAt: iso(e.suspendedAt),
    lastMailAt: iso(e.last),
    lastSubject: e.subject,
    plan: e.plan ?? (e.seat ? 'Team Premium' : e.team ? 'Team' : null),
    team: e.team,
    lastPaidAt: iso(e.paidAt),
    holdAt: iso(e.holdAt),
    // 封号后不再续费；没有现存付款来信就无从推算
    nextRenewalAt: e.paidAt === null || e.suspended ? null : iso(addMonthUtc(e.paidAt)),
  }));
}

interface ClaudeEvidence {
  paid: boolean; suspended: boolean; account: boolean; seat: boolean;
  first: number | null; suspendedAt: number | null; last: number | null; subject: string | null;
  paidAt: number | null; holdAt: number | null; plan: string | null; team: string | null;
}

/** 「You’re invited to join U Nus on Claude」→ U Nus */
export function teamFromInvite(subject: string | null): string | null {
  return subject?.match(/invited to join (.+?) on Claude/)?.[1]?.trim() || null;
}

/** 暂停只看最近一次：之后又有付款（收据/席位升级）视为已恢复 */
export function claudeStatusOf(e: Pick<ClaudeEvidence, 'suspended' | 'paid' | 'account' | 'paidAt' | 'holdAt'>): Exclude<ClaudeAccountStatus, 'pending'> {
  if (e.suspended) return 'suspended';
  if (e.holdAt !== null && (e.paidAt === null || e.holdAt > e.paidAt)) return 'on_hold';
  return e.paid ? 'paid' : e.account ? 'registered' : 'signing_in';
}

/** 按月订阅：下一个续费日 = 最近一次付款加一个日历月（UTC，月末对齐：1/31 → 2/28） */
export function addMonthUtc(ms: number): number {
  const date = new Date(ms);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + 1);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, lastDay));
  return date.getTime();
}
