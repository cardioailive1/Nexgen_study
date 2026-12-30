'use strict';

// One-click unsubscribe for the daily upgrade email.
// GET shows a confirmation page; POST is the mail apps' one-click unsubscribe
// (List-Unsubscribe-Post). Both just set "upsellOptOut" for that user.

const express = require('express');
const { verifyUnsubscribeToken } = require('../services/upsellEmailService');

const router = express.Router();

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} | NexGen Study</title></head>
<body style="margin:0;background:#001A30;color:#EAF6FC;font-family:Arial,Helvetica,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center">
<main style="max-width:440px;padding:32px;text-align:center">
<div style="font-size:18px;font-weight:700">NexGen <span style="color:#00C8FF">Study</span></div>
<h1 style="font-size:24px;margin:22px 0 10px">${title}</h1>
<p style="font-size:15px;line-height:1.6;color:#C9E4F0">${body}</p>
<p style="margin-top:26px"><a href="/" style="color:#00C8FF">Back to NexGen Study</a></p>
</main></body></html>`;
}

async function optOut(req) {
  const userId = String(req.query.u || '');
  const token = String(req.query.t || '');
  if (!verifyUnsubscribeToken(userId, token)) return false;
  await req.prisma.$executeRawUnsafe(
    `UPDATE "User" SET "upsellOptOut" = true, "updatedAt" = NOW() WHERE id = $1`, userId
  );
  return true;
}

router.get('/unsubscribe', async (req, res, next) => {
  try {
    const ok = await optOut(req);
    res.status(ok ? 200 : 400).type('html').send(ok
      ? page('You\'re unsubscribed', 'You won\'t get upgrade emails from NexGen Study any more. Account emails, such as password resets, still arrive.')
      : page('Link not valid', 'This unsubscribe link isn\'t valid. Reply to any of our emails or write to support@corverxis.com and we\'ll remove you.'));
  } catch (err) { next(err); }
});

router.post('/unsubscribe', async (req, res, next) => {
  try {
    const ok = await optOut(req);
    res.status(ok ? 200 : 400).json({ unsubscribed: ok });
  } catch (err) { next(err); }
});

module.exports = router;
