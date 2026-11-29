const assert = require('assert');
const http = require('http');
const app = require('../server');
const getDb = require('../lib/db');
const sheets = require('../lib/sheets');

function request(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const opts = {
      hostname: 'localhost',
      port,
      path: reqPath,
      method,
      headers: { ...headers }
    };
    let postData = null;
    if (body) {
      if (Buffer.isBuffer(body) || typeof body === 'string') {
        postData = body;
      } else {
        postData = JSON.stringify(body);
        if (!opts.headers['Content-Type']) opts.headers['Content-Type'] = 'application/json';
      }
      opts.headers['Content-Length'] = Buffer.byteLength(postData);
    }
    const req = http.request(opts, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (postData) req.write(postData);
    req.end();
  });
}

function buildMultipart(fields, fileField = null) {
  const boundary = '----NachoanBoundary' + Date.now();
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    const vals = Array.isArray(v) ? v : [v];
    for (const item of vals) {
      parts.push(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${k}"\r\n\r\n` +
        `${item}\r\n`
      );
    }
  }
  if (fileField) {
    parts.push(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fileField.name}"; filename="${fileField.filename}"\r\n` +
      `Content-Type: ${fileField.mime || 'image/jpeg'}\r\n\r\n` +
      `${fileField.content}\r\n`
    );
  }
  parts.push(`--${boundary}--\r\n`);
  return {
    body: parts.join(''),
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  };
}

async function runTests() {
  console.log('=== TESTING SERVERLESS MULTI-INSTANCE BUNDLES & HERO CAROUSEL SYNC ===\n');
  const db = getDb();

  // Snapshot original local DB state to restore cleanly after test
  const origBundles = db.prepare('SELECT * FROM bundles').all();
  const origBundleItems = db.prepare('SELECT * FROM bundle_items').all();
  const origSlides = db.prepare('SELECT * FROM hero_slides').all();
  const origSettings = db.prepare('SELECT * FROM store_settings').all();

  const server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = server.address().port;

  // Simulated Google Sheets storage (starts as LEGACY v3 Apps Script without syncCatalog!)
  let mockUseCatalogV2 = false;
  let sheetProducts = db.prepare(`
    SELECT p.id as ID, p.name as "Nama Menu", p.price as "Harga (Rp)", COALESCE(c.name, '') as Kategori,
           CASE WHEN p.available = 1 THEN 'Tersedia' ELSE 'Habis' END as "Status Ketersediaan",
           p.description as Deskripsi, p.image as "File Gambar", p.slug as Slug,
           p.category_id as CategoryID, p.spicy_levels as SpicyLevels
    FROM products p
    LEFT JOIN categories c ON p.category_id = c.id
    WHERE p.archived = 0
    ORDER BY p.id ASC
  `).all();
  let sheetBundles = null;
  let sheetSlides = null;
  let sheetSettings = null;
  let driveCounter = 1;

  sheets.setMockAppsScriptHandler(async (method, payload) => {
    if (method === 'GET' && payload.action === 'getProducts') {
      if (mockUseCatalogV2) {
        return {
          success: true,
          catalogV2: true,
          data: sheetProducts,
          bundlesSynced: sheetBundles !== null,
          bundles: sheetBundles || [],
          slidesSynced: sheetSlides !== null,
          heroSlides: sheetSlides || [],
          settingsSynced: sheetSettings !== null,
          settings: sheetSettings || {}
        };
      }
      return { success: true, data: sheetProducts };
    }

    if (method === 'POST') {
      if (payload.action === 'uploadProductImage') {
        const id = `drive_img_${driveCounter++}`;
        return {
          success: true,
          fileId: id,
          fileUrl: `https://drive.google.com/file/d/${id}/view`,
          thumbnailUrl: `https://drive.google.com/thumbnail?id=${id}&sz=w1000`
        };
      }
      if (payload.action === 'syncCatalog') {
        if (!mockUseCatalogV2) {
          // Simulate currently deployed Apps Script before redeploy!
          return { status: 400, success: false, message: 'Action tidak dikenali.' };
        }
        sheetProducts = (payload.products || []).map(p => ({
          'ID': p.id,
          'Nama Menu': p.name,
          'Harga (Rp)': p.price,
          'Kategori': p.category_name || '',
          'Status Ketersediaan': p.available === 1 ? 'Tersedia' : 'Habis',
          'Deskripsi': p.description || '',
          'File Gambar': p.image || '',
          'Slug': p.slug || '',
          'CategoryID': p.category_id !== undefined ? p.category_id : 1,
          'SpicyLevels': p.spicy_levels || ''
        }));
        sheetBundles = (payload.bundles || []).map(b => ({
          'ID': b.id,
          'Nama Paket': b.name,
          'Harga Paket (Rp)': b.price,
          'Harga Coret (Rp)': b.compare_price || '-',
          'Status Ketersediaan': b.available === 1 ? 'Tersedia' : 'Nonaktif',
          'Deskripsi': b.description || '',
          'File Gambar': b.image || '',
          'Slug': b.slug || '',
          'ComponentsJSON': JSON.stringify(b.items || [])
        }));
        sheetSlides = (payload.heroSlides || []).map(s => ({
          'ID': s.id,
          'Judul': s.title || '',
          'Caption': s.caption || '',
          'URL Gambar': s.image_url || '',
          'Link URL': s.link_url || '',
          'Urutan': s.sort_order || 0,
          'Status': s.active === 1 ? 'Aktif' : 'Nonaktif'
        }));
        sheetSettings = payload.settings || {};
        return { success: true, catalogSynced: true };
      }
      if (payload.action === 'syncProducts') {
        sheetProducts = (payload.products || []).map(p => ({
          'ID': p.id,
          'Nama Menu': p.name,
          'Harga (Rp)': p.price,
          'Kategori': p.category_name || '',
          'Status Ketersediaan': p.available === 1 ? 'Tersedia' : 'Habis',
          'Deskripsi': p.description || '',
          'File Gambar': p.image || '',
          'Slug': p.slug || '',
          'CategoryID': p.category_id !== undefined ? p.category_id : 1,
          'SpicyLevels': p.spicy_levels || ''
        }));
        return { success: true, count: sheetProducts.length };
      }
    }
    return { success: false, message: 'Unhandled mock action' };
  });

  try {
    // Login Admin
    const loginRes = await request(port, 'POST', '/admin/login', 'username=admin&password=nachoan2026', {
      'Content-Type': 'application/x-www-form-urlencoded'
    });
    assert.strictEqual(loginRes.statusCode, 302);
    const cookie = loginRes.headers['set-cookie'].map(c => c.split(';')[0]).join('; ');

    for (const mode of ['zero-redeploy-fallback', 'native-catalog-v2']) {
      mockUseCatalogV2 = (mode === 'native-catalog-v2');
      sheetProducts = sheetProducts.filter(r => !String(r.Kategori || '').startsWith('_SYS_'));
      sheetBundles = null;
      sheetSlides = null;
      sheetSettings = null;
      sheets.invalidateCatalogCache();
      console.log(`\n--- Testing Mode: ${mode} ---`);

      // 1. Admin edits Slide #3 title & caption ("Kemasan Easy to Carry")
      const editSlideMp = buildMultipart({
        title: 'Kemasan Easy to Carry',
        caption: 'Praktis dibawa ke kampus tanpa tumpah!',
        image_url: '/images/cone.jpg',
        link_url: '/menu',
        sort_order: '3',
        active: '1'
      });
      const editSlideRes = await request(port, 'POST', '/admin/carousel/3/edit', editSlideMp.body, {
        ...editSlideMp.headers,
        Cookie: cookie
      });
      assert.strictEqual(editSlideRes.statusCode, 302);

      // 2. Admin adds Slide #4 ("Choco nanan") with uploaded photo -> must get Google Drive URL!
      const addSlideMp = buildMultipart({
        title: 'Choco nanan',
        caption: 'Manis cokelat pisang keju lumer',
        link_url: '/menu',
        sort_order: '4',
        active: '1'
      }, { name: 'slide_image', filename: 'choco.jpg', content: 'fake-jpeg-bytes' });

      const addSlideRes = await request(port, 'POST', '/admin/carousel/add', addSlideMp.body, {
        ...addSlideMp.headers,
        Cookie: cookie
      });
      assert.strictEqual(addSlideRes.statusCode, 302);

      // 3. Admin creates Bundle ("bundling 1", 2x Beefy Nacho, Rp30.000) with uploaded photo
      const addBundleMp = buildMultipart({
        name: 'bundling 1',
        description: 'Paket hemat berdua Beefy Nacho',
        price: '30000',
        compare_price: '34000',
        'product_ids[]': ['1', '1'],
        'quantities[]': ['1', '1']
      }, { name: 'bundle_image', filename: 'bundle1.jpg', content: 'fake-bundle-jpeg' });

      const addBundleRes = await request(port, 'POST', '/admin/bundles/new', addBundleMp.body, {
        ...addBundleMp.headers,
        Cookie: cookie
      });
      assert.strictEqual(addBundleRes.statusCode, 302);

      // 3b. Admin saves Pick Up Point address in Settings
      const settingsParams = new URLSearchParams({
        store_name: 'NACHOAN',
        address: 'Lobby Gedung FEB Telkom University',
        phone: '+6281231777614',
        hours: 'PO Batch 2',
        instagram: '@nachoan_',
        delivery_fee: '2000'
      }).toString();
      const saveSetRes = await request(port, 'POST', '/admin/settings', settingsParams, {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie
      });
      assert.strictEqual(saveSetRes.statusCode, 302);

      // 4. SIMULATE FRESH COLD VERCEL CONTAINER B:
      // Wipe local bundles, reset hero_slides, clear store_settings.address + expire sync TTL!
      db.prepare("INSERT OR REPLACE INTO store_settings (key, value) VALUES ('address', '')").run();
      db.prepare('DELETE FROM bundle_items').run();
      db.prepare('DELETE FROM bundles').run();
      db.prepare('DELETE FROM hero_slides').run();
      db.prepare(`
        INSERT INTO hero_slides (id, title, caption, image_url, link_url, sort_order, active)
        VALUES (3, 'Inovasi Kemasan Anti-Tumpah', 'Old stale caption', '/images/cone.jpg', '/menu', 3, 1)
      `).run();
      sheets.invalidateCatalogCache();

      // 5. Customer opens Homepage (GET /) on Cold Container B -> MUST immediately show updated Slide 3 + Slide 4 with Drive URL!
      const homeRes = await request(port, 'GET', '/');
      assert.strictEqual(homeRes.statusCode, 200);
      assert(homeRes.headers['cache-control'] && homeRes.headers['cache-control'].includes('no-store'), 'Must set Cache-Control: no-store');
      assert(homeRes.body.includes('Kemasan Easy to Carry'), 'Homepage must immediately reflect edited slide title');
      assert(homeRes.body.includes('Praktis dibawa ke kampus tanpa tumpah!'), 'Homepage must immediately reflect edited slide caption');
      assert(homeRes.body.includes('Choco nanan'), 'Homepage must immediately render newly added slide #4');
      assert(homeRes.body.includes('/api/image/drive/drive_img_'), 'Uploaded slide photo must use same-origin Google Drive proxy URL');
      assert(!homeRes.body.includes('_SYS_'), 'System metadata rows must never leak into rendered products');
      console.log('✔ Cold container Homepage immediately rendered updated description + new slide #4 with Google Drive photo!');

      // 6. Customer opens /menu (#bundling) on ANOTHER Cold Container C -> MUST immediately show "bundling 1" on first load!
      db.prepare('DELETE FROM bundle_items').run();
      db.prepare('DELETE FROM bundles').run();
      sheets.invalidateCatalogCache();

      const menuRes = await request(port, 'GET', '/menu');
      assert.strictEqual(menuRes.statusCode, 200);
      assert(menuRes.body.includes('bundling 1'), '/menu must immediately display newly added bundle without repeated refreshes');
      assert(!menuRes.body.includes('Paket Bundling Segera Hadir!'), '/menu must not show empty Coming Soon state when active bundle exists');
      assert(menuRes.body.includes('/api/image/drive/drive_img_'), 'Bundle card must render same-origin Google Drive proxy photo');
      console.log('✔ Cold container /menu immediately rendered "bundling 1" with Google Drive photo!');

      // 7. Customer opens /bundle/bundling-1 and validates cart on Cold Container D
      const createdBundle = db.prepare('SELECT * FROM bundles WHERE name = ?').get('bundling 1');
      assert(createdBundle, 'bundling 1 must be hydrated in SQLite');
      db.prepare('DELETE FROM bundle_items').run();
      db.prepare('DELETE FROM bundles').run();
      sheets.invalidateCatalogCache();

      const bundleDetailRes = await request(port, 'GET', `/bundle/${createdBundle.slug}`);
      assert.strictEqual(bundleDetailRes.statusCode, 200, 'Bundle detail route must auto-sync on cold container');
      assert(bundleDetailRes.body.includes('bundling 1'));

      const cartValRes = await request(port, 'POST', '/api/cart/validate', {
        items: [{ type: 'bundle', id: createdBundle.id, quantity: 1 }],
        method: 'pickup'
      });
      assert.strictEqual(cartValRes.statusCode, 200);
      const cartJson = JSON.parse(cartValRes.body);
      assert.strictEqual(cartJson.data.valid, true, 'Cart validation must accept synced bundle');
      assert.strictEqual(cartJson.data.subtotal, 30000);
      assert(cartJson.data.items[0].components.includes('2x Beefy Nacho'), 'Duplicate product_ids in bundle form must merge cleanly to 2x');
      console.log('✔ Cold container /bundle/:slug & /api/cart/validate verified!');

      // 8. Customer opens /checkout on Cold Container E -> MUST display synced Pick Up Point address!
      db.prepare("INSERT OR REPLACE INTO store_settings (key, value) VALUES ('address', '')").run();
      sheets.invalidateCatalogCache();
      const checkoutRes = await request(port, 'GET', '/checkout');
      assert.strictEqual(checkoutRes.statusCode, 200);
      assert(checkoutRes.body.includes('Lobby Gedung FEB Telkom University'), 'Checkout Pick Up Point card must display synced store_settings.address');
      console.log('✔ Cold container /checkout immediately displayed synced Pick Up Point address!');

      // Reset local tables before next mode iteration
      db.prepare('DELETE FROM bundle_items').run();
      db.prepare('DELETE FROM bundles').run();
      for (const b of origBundles) {
        db.prepare(`
          INSERT INTO bundles (id, name, slug, description, price, compare_price, image, available, archived, created_at, updated_at)
          VALUES (@id, @name, @slug, @description, @price, @compare_price, @image, @available, @archived, @created_at, @updated_at)
        `).run(b);
      }
      for (const bi of origBundleItems) {
        db.prepare('INSERT INTO bundle_items (id, bundle_id, product_id, quantity) VALUES (@id, @bundle_id, @product_id, @quantity)').run(bi);
      }
      db.prepare('DELETE FROM hero_slides').run();
      for (const s of origSlides) {
        db.prepare(`
          INSERT INTO hero_slides (id, title, caption, image_url, link_url, sort_order, active, created_at, updated_at)
          VALUES (@id, @title, @caption, @image_url, @link_url, @sort_order, @active, @created_at, @updated_at)
        `).run(s);
      }
    }
  } finally {
    sheets.setMockAppsScriptHandler(null);
    sheets.invalidateCatalogCache();
    server.close();

    // Restore original DB state cleanly
    db.prepare('DELETE FROM bundle_items').run();
    db.prepare('DELETE FROM bundles').run();
    for (const b of origBundles) {
      db.prepare(`
        INSERT INTO bundles (id, name, slug, description, price, compare_price, image, available, archived, created_at, updated_at)
        VALUES (@id, @name, @slug, @description, @price, @compare_price, @image, @available, @archived, @created_at, @updated_at)
      `).run(b);
    }
    for (const bi of origBundleItems) {
      db.prepare('INSERT INTO bundle_items (id, bundle_id, product_id, quantity) VALUES (@id, @bundle_id, @product_id, @quantity)').run(bi);
    }
    db.prepare('DELETE FROM hero_slides').run();
    for (const s of origSlides) {
      db.prepare(`
        INSERT INTO hero_slides (id, title, caption, image_url, link_url, sort_order, active, created_at, updated_at)
        VALUES (@id, @title, @caption, @image_url, @link_url, @sort_order, @active, @created_at, @updated_at)
      `).run(s);
    }
    db.prepare('DELETE FROM store_settings').run();
    for (const st of origSettings) {
      db.prepare('INSERT INTO store_settings (key, value) VALUES (?, ?)').run(st.key, st.value);
    }
    db.pragma('wal_checkpoint(TRUNCATE)');
  }

  console.log('\n====================================================================');
  console.log('ALL SERVERLESS BUNDLES & HERO CAROUSEL SYNC TESTS PASSED 100%! 🎉');
  console.log('====================================================================');
}

runTests().catch(err => {
  console.error('Test Failed:', err);
  process.exit(1);
});
