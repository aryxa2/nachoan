const express = require('express');
const router = express.Router();
const getDb = require('../lib/db');
const { calculateCart } = require('../lib/cart');
const { findOrderByToken } = require('../lib/orders');

// Same-origin proxy for Google Drive product/bundle/carousel images (cached at Edge CDN)
router.get('/image/drive/:fileId', async (req, res) => {
  const { fileId } = req.params;
  if (!fileId || !/^[a-zA-Z0-9_-]{8,80}$/.test(fileId)) {
    return res.status(400).send('Invalid image ID');
  }

  const candidates = [
    `https://lh3.googleusercontent.com/d/${encodeURIComponent(fileId)}=w1000`,
    `https://drive.google.com/thumbnail?id=${encodeURIComponent(fileId)}&sz=w1000`,
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=view`
  ];

  for (const targetUrl of candidates) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const upstream = await fetch(targetUrl, {
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'User-Agent': 'Mozilla/5.0 (compatible; NachoanImageProxy/1.0)'
        }
      });
      if (!upstream.ok) continue;
      const contentType = upstream.headers.get('content-type') || '';
      if (!contentType.toLowerCase().startsWith('image/')) continue;

      const buf = Buffer.from(await upstream.arrayBuffer());
      if (buf.length === 0) continue;

      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=31536000, s-maxage=31536000, immutable');
      return res.send(buf);
    } catch (_) {
      // Try next candidate
    } finally {
      clearTimeout(timer);
    }
  }

  return res.redirect(302, '/images/products/beefy-nacho.jpg');
});

// Polling endpoint for live order status
router.get('/order/:token/status', async (req, res) => {
  const { token } = req.params;
  const db = getDb();

  const order = await findOrderByToken(token, req, res);

  if (!order) {
    return res.status(404).json({ success: false, message: 'Pesanan tidak ditemukan' });
  }

  // Also check latest payment submission note/status
  const latestSubmission = db.prepare(`
    SELECT status, reviewer_note, reviewed_at 
    FROM payment_submissions 
    WHERE order_id = (SELECT id FROM orders WHERE access_token = ?)
    ORDER BY version DESC LIMIT 1
  `).get(token);

  res.json({
    success: true,
    order_number: order.order_number,
    order_status: order.order_status,
    payment_status: order.payment_status,
    updated_at: order.updated_at,
    submission: latestSubmission || null
  });
});

// Cart & promo calculation endpoint
router.post('/cart/validate', async (req, res) => {
  try {
    const { items = [], promoCode = null, method = 'pickup', zoneId = null } = req.body;
    const sheets = require('../lib/sheets');
    try {
      await sheets.syncCatalogFromAppsScriptIfVercel();
    } catch (e) {}

    let result = calculateCart(items, { promoCode, method, zoneId });
    if (!result.valid && Array.isArray(items) && items.length > 0) {
      try {
        await sheets.syncCatalogFromAppsScriptIfVercel(true);
        result = calculateCart(items, { promoCode, method, zoneId });
      } catch (e) {}
    }
    res.json({ success: true, data: result });
  } catch (err) {
    console.error('Cart calculation error:', err);
    res.status(500).json({ success: false, message: 'Gagal menghitung keranjang.' });
  }
});

module.exports = router;
