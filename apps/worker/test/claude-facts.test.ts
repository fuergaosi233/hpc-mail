import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import type { MailboxClaudeStatus } from '@hpc-mail/shared';
import { createApp } from '../src/app.js';
import { createDb } from '../src/db/client.js';
import { claudeAddressFacts, mailboxes, messages, users } from '../src/db/schema.js';
import { addMonthUtc, harvestRecentClaudeFacts, harvestSql, teamFromInvite } from '../src/services/claude-facts.js';
import { signToken } from '../src/lib/jwt.js';
import { releaseMailbox } from '../src/services/mailbox.js';
import { createSession } from '../src/services/session.js';
import { updateSettings } from '../src/services/setting.js';
import { purgeMatchingMessages } from '../src/services/message-lifecycle.js';
import { runScheduled } from '../src/services/scheduled.js';

const db = createDb(env);
const HOUR = 60 * 60 * 1000;
let sequence = 0;

/** 同一文件内用例共享 D1：每个用例用独立域名 */
function domainOf() {
  return `facts-${++sequence}.test`;
}

async function receive(address: string, fromAddress: string, subject: string, extra: Partial<typeof messages.$inferInsert> = {}) {
  return (await db.insert(messages).values({
    address, domain: address.split('@')[1]!, direction: 'inbound', status: 'received', fromAddress, subject, ...extra,
  }).returning().get())!;
}

async function factsOf(domain: string) {
  const rows = await db.select().from(claudeAddressFacts).where(eq(claudeAddressFacts.domain, domain)).all();
  return Object.fromEntries(rows.map((row) => [row.address.split('@')[0]!, row]));
}

describe('Claude 地址事实归纳', () => {
  it('只认官方发件人：欢迎信、收据、订阅确认、封号信与产品邮件算账号，魔法链接、仿冒与站内互投不算', async () => {
    const domain = domainOf();
    const suspendedAt = new Date(Date.now() - 10 * 60 * 1000);
    await receive(`welcome@${domain}`, 'no-reply@email.claude.com', 'Welcome to Claude. Let’s get you set up.');
    await receive(`paid@${domain}`, 'invoice+statements@mail.anthropic.com', 'Your receipt from Anthropic, PBC #2002-6773-4161');
    await receive(`paid@${domain}`, 'no-reply-abc@mail.anthropic.com', 'Your account has been suspended', { createdAt: suspendedAt });
    await receive(`plan@${domain}`, 'No-Reply-XYZ@Mail.Anthropic.com', 'Your Max subscription is confirmed');
    await receive(`drip@${domain}`, 'no-reply@email.claude.com', 'Claude Code is included in your plan');
    await receive(`link@${domain}`, 'no-reply-q1@mail.anthropic.com', 'Your secure link to Claude.ai is here | 2026-10-12');
    await receive(`fake@${domain}`, 'support@anthropic-fake.test', 'Your account has been suspended');
    await receive(`internal@${domain}`, 'no-reply@email.claude.com', 'Welcome to Claude', { sendChannel: 'internal' });

    expect(await harvestRecentClaudeFacts(env, 0)).toBeGreaterThanOrEqual(4);
    const facts = await factsOf(domain);
    expect(Object.keys(facts).sort()).toEqual(['drip', 'paid', 'plan', 'welcome']);
    expect(facts.welcome).toMatchObject({ paid: false, suspended: false, suspendedAt: null });
    expect(facts.paid).toMatchObject({ paid: true, suspended: true });
    expect(facts.paid!.suspendedAt!.getTime()).toBe(suspendedAt.getTime());
    expect(facts.plan).toMatchObject({ paid: true, suspended: false });
    expect(facts.drip).toMatchObject({ paid: false, suspended: false });
  });

  it('重复归纳幂等；标志只增不减，邮件没了统计仍在', async () => {
    const domain = domainOf();
    const ban = await receive(`a@${domain}`, 'no-reply@mail.anthropic.com', 'Your account has been suspended');
    await harvestRecentClaudeFacts(env, 0);
    await harvestRecentClaudeFacts(env, 0);
    await db.delete(messages).where(eq(messages.id, ban.id));
    await receive(`a@${domain}`, 'no-reply@email.claude.com', 'Welcome to Claude Code');
    await harvestRecentClaudeFacts(env, 0);
    const facts = await factsOf(domain);
    expect(facts.a).toMatchObject({ suspended: true, paid: false });
    expect(facts.a!.firstSeenAt.getTime()).toBe(ban.createdAt.getTime());
  });

  it('5 分钟定时任务只扫最近 1 小时，更早的留给每日补扫', async () => {
    const domain = domainOf();
    await receive(`recent@${domain}`, 'no-reply@email.claude.com', 'Welcome to Claude');
    await receive(`old@${domain}`, 'no-reply@email.claude.com', 'Welcome to Claude', { createdAt: new Date(Date.now() - 2 * HOUR) });
    await runScheduled(env, false);
    expect(Object.keys(await factsOf(domain))).toEqual(['recent']);
    await runScheduled(env, true);
    expect(Object.keys(await factsOf(domain)).sort()).toEqual(['old', 'recent']);
  });

  it('永久删除与释放并清空历史：删除前同一批次先归纳，统计不丢', async () => {
    const domain = domainOf();
    const trashed = await receive(`trash@${domain}`, 'no-reply@mail.anthropic.com', 'Your account has been suspended',
      { deletedAt: new Date(), createdAt: new Date(Date.now() - 5 * HOUR) });
    expect(await purgeMatchingMessages(env, sql`${messages.id} = ${trashed.id}`)).toBe(1);
    expect(await db.select().from(messages).where(eq(messages.id, trashed.id)).get()).toBeUndefined();

    const owner = (await db.insert(users).values({ username: `facts-owner-${sequence}`, role: 'admin', passwordHash: 'x', authVersionMigrated: true }).returning().get())!;
    const box = (await db.insert(mailboxes).values({ userId: owner.id, domain, address: `kept@${domain}` }).returning().get())!;
    await receive(`kept@${domain}`, 'invoice+statements@mail.anthropic.com', 'Your receipt from Anthropic, PBC #1',
      { createdAt: new Date(Date.now() - 5 * HOUR) });
    expect((await releaseMailbox(env, owner.id, box.id, true, true)).deletedMessages).toBe(1);

    const facts = await factsOf(domain);
    expect(facts.trash).toMatchObject({ suspended: true });
    expect(facts.kept).toMatchObject({ paid: true, suspended: false });
  });

  it('归纳语句走 created_at 与 purge_token 索引，不全表扫描 messages', async () => {
    const window = await env.db.prepare(`EXPLAIN QUERY PLAN ${harvestSql('created_at >= ?', 'idx_messages_created_id')}`).bind(0).all<{ detail: string }>();
    const windowPlan = window.results.map((row) => row.detail).join(' | ');
    expect(windowPlan).toMatch(/idx_messages_created_id/);
    expect(windowPlan).not.toMatch(/SCAN messages\b/);
    const purge = await env.db.prepare(`EXPLAIN QUERY PLAN ${harvestSql('purge_token = ?', 'idx_messages_purge_token')}`).bind('t').all<{ detail: string }>();
    const purgePlan = purge.results.map((row) => row.detail).join(' | ');
    expect(purgePlan).toMatch(/idx_messages_purge_token/);
    expect(purgePlan).not.toMatch(/SCAN messages\b/);
  });
});

describe('GET /api/mailboxes/claude-status', () => {
  const app = createApp();
  async function login(role: 'admin' | 'user') {
    const user = (await db.insert(users).values({ username: `status-${role}-${++sequence}`, role, passwordHash: 'x', authVersionMigrated: true }).returning().get())!;
    const sid = await createSession(env, user.id);
    return { ...user, jwt: await signToken(env.jwt_secret, { sub: user.id, sid, epoch: 0, uepoch: 0 }) };
  }
  async function get(path: string, token: string) {
    const ctx = createExecutionContext();
    const response = await app.request(`/api${path}`, { headers: { Authorization: `Bearer ${token}` } }, env, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  }

  it('按官方来信给出每个邮箱的阶段，实时生效并合并已删邮件留下的事实；普通用户只看自己的', async () => {
    await updateSettings(env, { security: { require2fa: false } });
    const domain = domainOf();
    const owner = await login('user');
    const other = await login('user');
    const admin = await login('admin');
    const claim = (userId: number, local: string) => db.insert(mailboxes).values({ userId, domain, address: `${local}@${domain}` });
    for (const local of ['fresh', 'link', 'welcome', 'paid', 'banned', 'purged', 'member', 'seat', 'held', 'resumed']) await claim(owner.id, local);
    await claim(other.id, 'theirs');

    const banAt = new Date(Date.now() - 30 * 60 * 1000);
    await receive(`link@${domain}`, 'no-reply-q1@mail.anthropic.com', 'Your secure link to Claude.ai is here');
    await receive(`link@${domain}`, 'support@anthropic-fake.test', 'Welcome to Claude');
    await receive(`welcome@${domain}`, 'no-reply@email.claude.com', 'Welcome to Claude Code');
    await receive(`paid@${domain}`, 'no-reply@email.claude.com', 'Welcome to Claude', { createdAt: new Date(Date.now() - 2 * HOUR) });
    const confirmedAt = new Date(Date.UTC(2026, 0, 31, 8));
    const paidAt = new Date(Date.now() - HOUR);
    await receive(`paid@${domain}`, 'no-reply@mail.anthropic.com', 'Your Max subscription is confirmed', { createdAt: confirmedAt });
    await receive(`paid@${domain}`, 'invoice+statements@mail.anthropic.com', 'Your receipt from Anthropic, PBC #9', { createdAt: paidAt });
    await receive(`paid@${domain}`, 'no-reply@email.claude.com', 'Claude Code is included in your plan', { createdAt: new Date(Date.now() - 2 * HOUR) });
    await receive(`banned@${domain}`, 'invoice+statements@mail.anthropic.com', 'Your receipt from Anthropic, PBC #1', { createdAt: new Date(Date.now() - HOUR) });
    await receive(`banned@${domain}`, 'no-reply@mail.anthropic.com', 'Your account has been suspended', { createdAt: banAt });
    // Team 成员：邀请 → 已注册；席位升级 → 已付费；之后访问暂停/扣款失败 → 已暂停；暂停后又付款 → 恢复已付费
    await receive(`member@${domain}`, 'no-reply@mail.anthropic.com', 'You’re invited to join U Nus on Claude', { createdAt: new Date(Date.now() - 3 * HOUR) });
    await receive(`member@${domain}`, 'no-reply-q1@mail.anthropic.com', 'Your secure link to Claude is here | 2026-12-01 10:00:00');
    const seatAt = new Date(Date.now() - 2 * HOUR);
    await receive(`seat@${domain}`, 'no-reply@mail.anthropic.com', "You're invited to join Sjsu on Claude", { createdAt: new Date(Date.now() - 3 * HOUR) });
    await receive(`seat@${domain}`, 'no-reply@mail.anthropic.com', 'Your seat was upgraded', { createdAt: seatAt });
    await receive(`held@${domain}`, 'no-reply@mail.anthropic.com', 'Your seat was upgraded', { createdAt: new Date(Date.now() - 3 * HOUR) });
    await receive(`held@${domain}`, 'no-reply@mail.anthropic.com', 'Your access to Claude is on hold', { createdAt: seatAt });
    await receive(`resumed@${domain}`, 'no-reply@mail.anthropic.com', '$30.00 payment to Anthropic, PBC was unsuccessful again', { createdAt: new Date(Date.now() - 3 * HOUR) });
    await receive(`resumed@${domain}`, 'invoice+statements@mail.anthropic.com', 'Your receipt from Anthropic, PBC #2', { createdAt: seatAt });
    await receive(`theirs@${domain}`, 'no-reply@email.claude.com', 'Welcome to Claude');
    // 邮件已永久删除，只剩 cron 归纳的事实
    await db.insert(claudeAddressFacts).values({ address: `purged@${domain}`, domain, paid: true, suspended: true, firstSeenAt: banAt, suspendedAt: banAt });

    const response = await get('/mailboxes/claude-status', owner.jwt);
    expect(response.status).toBe(200);
    const rows = (await response.json() as { data: MailboxClaudeStatus[] }).data;
    const byLocal = Object.fromEntries(rows.map((row) => [row.address.split('@')[0]!, row]));
    expect(Object.keys(byLocal).sort()).toEqual(['banned', 'held', 'link', 'member', 'paid', 'purged', 'resumed', 'seat', 'welcome']);
    expect(byLocal.member).toMatchObject({ status: 'registered', team: 'U Nus', plan: 'Team', nextRenewalAt: null });
    expect(byLocal.seat).toMatchObject({ status: 'paid', team: 'Sjsu', plan: 'Team Premium', lastPaidAt: seatAt.toISOString(),
      nextRenewalAt: new Date(addMonthUtc(seatAt.getTime())).toISOString() });
    expect(byLocal.held).toMatchObject({ status: 'on_hold', plan: 'Team Premium', holdAt: seatAt.toISOString() });
    expect(byLocal.resumed).toMatchObject({ status: 'paid', lastPaidAt: seatAt.toISOString() });
    expect(byLocal.link).toMatchObject({ status: 'signing_in', paid: false, lastSubject: 'Your secure link to Claude.ai is here' });
    expect(byLocal.welcome).toMatchObject({ status: 'registered', paid: false, suspendedAt: null });
    expect(byLocal.paid).toMatchObject({ status: 'paid', paid: true, plan: 'Max', lastSubject: 'Your receipt from Anthropic, PBC #9',
      lastPaidAt: paidAt.toISOString(), nextRenewalAt: new Date(addMonthUtc(paidAt.getTime())).toISOString() });
    expect(byLocal.welcome).toMatchObject({ plan: null, lastPaidAt: null, nextRenewalAt: null });
    expect(byLocal.banned).toMatchObject({ nextRenewalAt: null });
    expect(byLocal.banned).toMatchObject({ status: 'suspended', paid: true, suspendedAt: banAt.toISOString(), lastSubject: 'Your account has been suspended' });
    expect(byLocal.purged).toMatchObject({ status: 'suspended', paid: true, lastMailAt: null, lastSubject: null, suspendedAt: banAt.toISOString() });

    const all = (await (await get('/mailboxes/claude-status?all=1', admin.jwt)).json() as { data: MailboxClaudeStatus[] }).data;
    expect(all.find((row) => row.address === `theirs@${domain}`)).toMatchObject({ status: 'registered' });
    expect((await get('/mailboxes/claude-status?all=1', owner.jwt)).status).toBe(403);
  });
});

describe('按月续费日推算', () => {
  it('加一个日历月，月末对齐到下月最后一天', () => {
    const iso = (ms: number) => new Date(ms).toISOString();
    expect(iso(addMonthUtc(Date.UTC(2026, 0, 31, 8)))).toBe('2026-02-28T08:00:00.000Z');
    expect(iso(addMonthUtc(Date.UTC(2028, 0, 30)))).toBe('2028-02-29T00:00:00.000Z');
    expect(iso(addMonthUtc(Date.UTC(2026, 11, 3, 1, 2, 3)))).toBe('2027-01-03T01:02:03.000Z');
  });
});

it('团队名取自邀请主题，两种引号都认', () => {
  expect(teamFromInvite('You’re invited to join U Nus on Claude')).toBe('U Nus');
  expect(teamFromInvite("You're invited to join nvverse on Claude")).toBe('nvverse');
  expect(teamFromInvite(null)).toBeNull();
});
