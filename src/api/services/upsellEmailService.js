'use strict';

// Daily "upgrade" email for people on the free trial.
//
// Every hour the server picks free-trial users who haven't had one in the last
// 23 hours, claims them in the database (so two server instances never send
// the same email twice), and sends each one email. Each email has a one-click
// unsubscribe link; people who unsubscribe are never emailed again.
//
// Turn it off with UPSELL_EMAILS_ENABLED=false. It only sends in production
// with SMTP configured (SMTP_PASS); otherwise it does nothing.

const crypto = require('crypto');
const { canSendEmail, sendEmail } = require('./emailService');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BATCH = 50;

function appUrl() {
  return (process.env.APP_URL || 'https://nexgenaistudy.com').replace(/\/+$/, '');
}

function secret() {
  return process.env.UNSUBSCRIBE_SECRET || process.env.JWT_SECRET || '';
}

// Signed token so an unsubscribe link only works for its own user.
function unsubscribeToken(userId) {
  return crypto.createHmac('sha256', secret()).update('upsell-unsub:' + userId).digest('hex').slice(0, 32);
}

function verifyUnsubscribeToken(userId, token) {
  if (!userId || !token || !secret()) return false;
  const expected = Buffer.from(unsubscribeToken(userId));
  const given = Buffer.from(String(token));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

function unsubscribeUrl(userId) {
  return `${appUrl()}/api/email/unsubscribe?u=${encodeURIComponent(userId)}&t=${unsubscribeToken(userId)}`;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// One theme per day, so the daily email isn't the same message every time.
const THEMES = [
  {
    subject: 'Make the most of NexGen Study',
    headline: 'Study without the daily limit',
    intro: 'Your free plan includes 3 generations a day. Scholar removes the limit, so you can turn every lecture, reading and revision session into notes, flashcards and practice.',
  },
  {
    subject: 'STEM Education and Nursing & Medicine are waiting for you',
    headline: 'Unlock STEM and Nursing & Medicine',
    intro: 'Step-by-step STEM problem solving, proofs and lab design, plus pharmacology, care plans and NCLEX/OSCE prep, are included in Scholar and Researcher.',
  },
  {
    subject: 'Turn your notes into real slide decks',
    headline: 'Presentations you can hand in',
    intro: 'Scholar builds real PowerPoint (.pptx) files from your topic or notes, ready to edit and present.',
  },
  {
    subject: 'Critique grounded in your own documents',
    headline: 'Meet NexGen Notebook',
    intro: 'On the Researcher plan, upload your papers and drafts and get analysis and recommendations based only on your content.',
  },
  {
    subject: 'Your study partner, without limits',
    headline: 'Everything in one calm workspace',
    intro: 'Notes, essays, research, flashcards, citations and slides, all saved to your History so you can come back to them. Upgrade to use it as much as you need.',
  },
];

function trialLine(user, now) {
  if (!user.trialEndsAt) return '';
  const left = Math.ceil((new Date(user.trialEndsAt).getTime() - now) / DAY);
  if (left > 1) return `You have ${left} days left on your free trial.`;
  if (left === 1) return 'Your free trial ends tomorrow.';
  return 'Your free trial has ended. Upgrade to keep studying with NexGen Study.';
}

function buildEmail(user, now = Date.now()) {
  const days = Math.max(0, Math.floor((now - new Date(user.createdAt).getTime()) / DAY));
  const theme = THEMES[days % THEMES.length];
  const first = (user.fullName || '').trim().split(/\s+/)[0] || 'there';
  const cta = `${appUrl()}/?upgrade=1`;
  const unsub = unsubscribeUrl(user.id);
  const status = trialLine(user, now);

  const benefits = [
    ['Unlimited generations', 'No daily cap on notes, essays, research or flashcards.'],
    ['STEM Education and Nursing & Medicine', 'Two specialist tools, not included in the free plan.'],
    ['Real .pptx presentations', 'Slide decks you can open and edit in PowerPoint.'],
    ['Longer, deeper answers', 'More room for detail than the free plan.'],
    ['NexGen Notebook (Researcher)', 'Critique and analysis grounded in your own documents.'],
  ];

  const html = `<!doctype html><html><body style="margin:0;background:#F3F8FC;font-family:Arial,Helvetica,sans-serif;color:#001A30">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
  <div style="background:#001A30;border-radius:14px 14px 0 0;padding:22px 28px">
    <div style="color:#FFFFFF;font-size:18px;font-weight:700;letter-spacing:.02em">NexGen <span style="color:#00C8FF">Study</span></div>
    <div style="color:#8FC3DA;font-size:11px;letter-spacing:.2em;margin-top:2px">CORVERXIS TECHNOLOGIES</div>
  </div>
  <div style="background:#FFFFFF;border:1px solid #DCEBF3;border-top:0;border-radius:0 0 14px 14px;padding:28px">
    <p style="margin:0 0 6px;font-size:15px">Hi ${esc(first)},</p>
    <h1 style="margin:0 0 12px;font-size:24px;line-height:1.25">${esc(theme.headline)}</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#1D3D52">${esc(theme.intro)}</p>
    ${status ? `<p style="margin:0 0 18px;padding:10px 14px;background:#E8F6FC;border-radius:8px;font-size:14px;color:#00739A;font-weight:700">${esc(status)}</p>` : ''}
    <p style="margin:0 0 8px;font-size:14px;font-weight:700">What you get when you upgrade</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin:0 0 20px">
      ${benefits.map(([t, d]) => `<tr><td style="vertical-align:top;padding:5px 10px 5px 0;color:#00A6D6;font-weight:700">&#10003;</td><td style="padding:5px 0;font-size:14px;line-height:1.5"><b>${esc(t)}</b><br><span style="color:#42647A">${esc(d)}</span></td></tr>`).join('')}
    </table>
    <p style="margin:0 0 6px;font-size:14px;color:#1D3D52"><b>Scholar</b> $29/month &middot; <b>Researcher</b> $59/month &middot; cancel anytime</p>
    <a href="${cta}" style="display:inline-block;margin:14px 0 4px;background:#00C8FF;color:#001A30;padding:13px 26px;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px">Upgrade now</a>
  </div>
  <p style="font-size:12px;line-height:1.6;color:#5F7F93;margin:18px 4px 0">
    You're receiving this because you have a free NexGen Study account.
    <a href="${unsub}" style="color:#00739A">Unsubscribe from upgrade emails</a>.<br>
    Corverxis Technologies Ltd &middot; support@corverxis.com
  </p>
</div></body></html>`;

  const text = [
    `Hi ${first},`, '', theme.headline, '', theme.intro, '', status, '',
    'What you get when you upgrade:',
    ...benefits.map(([t, d]) => `- ${t}: ${d}`), '',
    'Scholar $29/month, Researcher $59/month, cancel anytime.',
    `Upgrade: ${cta}`, '',
    `Unsubscribe from upgrade emails: ${unsub}`,
    'Corverxis Technologies Ltd - support@corverxis.com',
  ].join('\n');

  return {
    to: user.email,
    subject: theme.subject,
    html, text,
    headers: {
      'List-Unsubscribe': `<${unsub}>, <mailto:support@corverxis.com?subject=unsubscribe>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}

// Claims up to BATCH due users by stamping lastUpsellEmailAt first, so a
// second instance (or an overlapping run) skips them.
async function claimDueUsers(prisma) {
  return prisma.$queryRawUnsafe(`
    UPDATE "User" SET "lastUpsellEmailAt" = NOW()
    WHERE id IN (
      SELECT id FROM "User"
      WHERE plan::text = 'TRIAL'
        AND "deletedAt" IS NULL
        AND "deletionRequestedAt" IS NULL
        AND "upsellOptOut" = false
        AND "createdAt" < NOW() - INTERVAL '20 hours'
        AND ("lastUpsellEmailAt" IS NULL OR "lastUpsellEmailAt" < NOW() - INTERVAL '23 hours')
      ORDER BY "lastUpsellEmailAt" NULLS FIRST
      LIMIT ${BATCH}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING id, email, "fullName", "trialEndsAt", "createdAt"
  `);
}

let running = false;

async function runOnce(prisma) {
  if (running) return { sent: 0, failed: 0 };
  running = true;
  let sent = 0, failed = 0;
  try {
    for (let round = 0; round < 40; round++) {
      const users = await claimDueUsers(prisma);
      if (!users.length) break;
      for (const user of users) {
        try {
          await sendEmail(buildEmail(user));
          sent++;
        } catch (err) {
          failed++;
          console.warn('[upsell] send failed for user', user.id, err.message);
        }
      }
    }
  } catch (err) {
    console.error('[upsell] run failed:', err.message);
  } finally {
    running = false;
  }
  if (sent || failed) console.log(`[upsell] daily upgrade emails: ${sent} sent, ${failed} failed`);
  return { sent, failed };
}

function startUpsellScheduler(getPrisma) {
  if (process.env.UPSELL_EMAILS_ENABLED === 'false') {
    console.log('[upsell] daily upgrade emails are turned off (UPSELL_EMAILS_ENABLED=false).');
    return;
  }
  if (!canSendEmail()) {
    console.log('[upsell] daily upgrade emails are idle: they send only in production with SMTP_PASS set.');
    return;
  }
  if (!secret()) {
    console.warn('[upsell] daily upgrade emails are off: set JWT_SECRET or UNSUBSCRIBE_SECRET for unsubscribe links.');
    return;
  }
  const tick = () => runOnce(getPrisma());
  setTimeout(tick, 2 * 60 * 1000);           // first run a couple of minutes after start-up
  setInterval(tick, HOUR).unref();
  console.log('[upsell] daily upgrade emails scheduled (checked hourly).');
}

module.exports = { startUpsellScheduler, runOnce, buildEmail, verifyUnsubscribeToken, unsubscribeUrl };
