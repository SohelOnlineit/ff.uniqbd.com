// Supplier side of the desk: many shops (resellers) send Free Fire orders with their own
// API key, pay from a prepaid BDT wallet, see their own panel at /user, and are managed
// by the admin at /admin. Only the Bangladesh (BD) region of Free Fire is sold.
//
// The first shop row (the lowest id) is UniQbd's own shop. It keeps working as before:
// no wallet charge and no price needed.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REGION = 'BD';
const REGION_NAME = 'Bangladesh';
const FREE_FIRE_PRODUCT = 'FREE_FIRE_BD';
const CLOSED = ['CANCELLED', 'LOGIN_FAILED'];
const PARTNER_COOKIE = 'uq_partner';
const PARTNER_SESSION_MS = 30 * 24 * 60 * 60 * 1000;

module.exports = function makeSupplier(h) {
  const {
    pg, pgJson, pgOne, sqlString, num, dbError,
    hashPassword, verifyPassword, safeEqual, newDeskKey,
    encryptSecret, decryptSecret, validChatId, validBotToken, sendTelegramMessage,
    seenOnline, readBody, sendJson, loginBlocked, noteLoginFail, authSecret,
  } = h;

  const round2 = (value) => Math.round(Number(value || 0) * 100) / 100;
  const on = (value) => value === true || value === 't' || value === 'true' || Number(value) === 1;

  // ---------- schema ----------

  function ensureSchema() {
    const statements = [
      'ALTER TABLE resellers ADD COLUMN IF NOT EXISTS pay_from_wallet INTEGER',
      'ALTER TABLE resellers ADD COLUMN IF NOT EXISTS phone TEXT',
      'ALTER TABLE resellers ADD COLUMN IF NOT EXISTS wallet_balance DOUBLE PRECISION DEFAULT 0',
      'ALTER TABLE fulfillment_orders ADD COLUMN IF NOT EXISTS order_price_bdt DOUBLE PRECISION DEFAULT 0',
      'ALTER TABLE fulfillment_orders ADD COLUMN IF NOT EXISTS wallet_deducted INTEGER DEFAULT 0',
      'ALTER TABLE fulfillment_orders ADD COLUMN IF NOT EXISTS balance_after DOUBLE PRECISION',
      // First start of the wallet system: orders from before it were never charged by it.
      `UPDATE fulfillment_orders SET wallet_deducted = 0
        WHERE COALESCE(wallet_deducted, 0) <> 0 AND EXISTS (SELECT 1 FROM resellers WHERE pay_from_wallet IS NULL)`,
      `UPDATE resellers SET pay_from_wallet = CASE WHEN id = (SELECT MIN(id) FROM resellers) THEN 0 ELSE 1 END
        WHERE pay_from_wallet IS NULL`,
      `ALTER TABLE ff_packages ADD COLUMN IF NOT EXISTS region TEXT DEFAULT '${REGION}'`,
      `UPDATE ff_packages SET region = '${REGION}' WHERE region IS NULL`,
      `CREATE TABLE IF NOT EXISTS wallet_ledger (
        id SERIAL PRIMARY KEY,
        reseller_id INTEGER NOT NULL,
        type TEXT NOT NULL,
        amount_bdt DOUBLE PRECISION NOT NULL,
        balance_after DOUBLE PRECISION NOT NULL,
        reference TEXT,
        note TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )`,
      'CREATE INDEX IF NOT EXISTS wallet_ledger_reseller_idx ON wallet_ledger (reseller_id, id)',
      // Products a shop can import. Each package belongs to one product; Free Fire (BD) comes first.
      `CREATE TABLE IF NOT EXISTS desk_products (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        game TEXT NOT NULL,
        region TEXT NOT NULL,
        description TEXT,
        player_field TEXT NOT NULL DEFAULT 'Player UID',
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )`,
      `INSERT INTO desk_products (code, name, game, region, description, player_field, sort_order)
        VALUES ('${FREE_FIRE_PRODUCT}', 'Free Fire Diamond (BD)', 'Free Fire', '${REGION}',
          'Free Fire diamonds and memberships for Bangladesh server accounts. Delivered to the Player UID.', 'Player UID', 1)
        ON CONFLICT (code) DO NOTHING`,
      `ALTER TABLE ff_packages ADD COLUMN IF NOT EXISTS product_code TEXT DEFAULT '${FREE_FIRE_PRODUCT}'`,
      `UPDATE ff_packages SET product_code = '${FREE_FIRE_PRODUCT}' WHERE product_code IS NULL OR product_code = ''`,
      "ALTER TABLE desk_products ADD COLUMN IF NOT EXISTS product_type TEXT DEFAULT 'Top-up'",
      'ALTER TABLE desk_products ADD COLUMN IF NOT EXISTS is_featured INTEGER DEFAULT 0',
      'ALTER TABLE desk_products ADD COLUMN IF NOT EXISTS image_url TEXT',
      `UPDATE desk_products SET region = '${REGION}' WHERE code = '${FREE_FIRE_PRODUCT}' AND region <> '${REGION}'`,
      `UPDATE ff_packages p SET region = d.region FROM desk_products d
        WHERE d.code = COALESCE(p.product_code, '${FREE_FIRE_PRODUCT}') AND p.region IS DISTINCT FROM d.region`,
      'CREATE TABLE IF NOT EXISTS desk_seeds (name TEXT PRIMARY KEY, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)',
    ];
    for (const sql of statements) {
      try {
        pg(sql);
      } catch (err) {
        console.error('supplier schema:', dbError(err));
      }
    }
    try {
      seedPubgGlobal();
    } catch (err) {
      console.error('supplier seed:', dbError(err));
    }
    try {
      seedAppStoreUs();
    } catch (err) {
      console.error('supplier seed:', dbError(err));
    }
  }

  // App Store & iTunes gift cards for US Apple accounts, delivered by hand: staff take the package's token
  // (the gift card code) for the order. Added once, with the US packages amarpin.com sells (Dec 2026) and
  // the smaller cards the owner asked for; costs and shop prices are set by staff.
  function seedAppStoreUs() {
    if (pgOne("SELECT name FROM desk_seeds WHERE name = 'app_store_us_v1'")) return;
    const code = 'APP_STORE_ITUNES_US';
    if (!pgOne(`SELECT code FROM desk_products WHERE code = '${code}'`)) {
      pg(`INSERT INTO desk_products (code, name, game, region, description, player_field, product_type, sort_order, is_active, image_url)
        VALUES ('${code}', 'App Store & iTunes', 'App Store & iTunes', 'US',
          'App Store & iTunes gift card codes for US Apple accounts. The code is sent to the customer by our team.',
          'Email or phone', 'Gift card', (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM desk_products), 1,
          '/product-images/app-store-itunes-us.svg')`);
    }
    for (const usd of [2, 3, 5, 6, 8, 9, 10, 15, 20, 25, 50, 60, 70, 80, 90]) {
      pg(`INSERT INTO ff_packages (package_code, name, diamonds, unipin_uc_cost, is_active, region, product_code)
        SELECT 'APPLE_US_${usd}USD', '${usd} USD', ${usd}, 0, 1, 'US', '${code}'
        WHERE NOT EXISTS (SELECT 1 FROM ff_packages WHERE package_code = 'APPLE_US_${usd}USD')`);
    }
    pg("INSERT INTO desk_seeds (name) VALUES ('app_store_us_v1') ON CONFLICT (name) DO NOTHING");
  }

  // PUBG Mobile UC for global accounts, delivered by hand. Added once; costs and shop prices are set by staff.
  function seedPubgGlobal() {
    if (pgOne("SELECT name FROM desk_seeds WHERE name = 'pubg_global_v1'")) return;
    const code = 'PUBG_UC_GLOBAL';
    if (!pgOne(`SELECT code FROM desk_products WHERE code = '${code}'`)) {
      pg(`INSERT INTO desk_products (code, name, game, region, description, player_field, product_type, sort_order, is_active, image_url)
        VALUES ('${code}', 'PUBG Mobile UC (Global)', 'PUBG Mobile', 'GLOBAL',
          'PUBG Mobile UC for global server accounts. Topped up to the Player ID by our team.',
          'Player ID', 'Top-up', (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM desk_products), 1,
          '/product-images/pubg-mobile-uc-global.svg')`);
    }
    const packs = [[60, '60 UC'], [325, '325 UC'], [660, '660 UC'], [1800, '1800 UC'], [3850, '3850 UC'], [8100, '8100 UC']];
    for (const [amount, name] of packs) {
      pg(`INSERT INTO ff_packages (package_code, name, diamonds, unipin_uc_cost, is_active, region, product_code)
        SELECT 'PUBG_GL_${amount}UC', '${name}', ${amount}, 0, 1, 'GLOBAL', '${code}'
        WHERE NOT EXISTS (SELECT 1 FROM ff_packages WHERE package_code = 'PUBG_GL_${amount}UC')`);
    }
    pg("INSERT INTO desk_seeds (name) VALUES ('pubg_global_v1') ON CONFLICT (name) DO NOTHING");
  }

  // ---------- shops ----------

  function homeShopId() {
    const row = pgOne('SELECT MIN(id) AS id FROM resellers');
    return row ? Number(row.id) : 0;
  }

  function shopById(id) {
    return pgOne(`SELECT id, username, password_hash, shop_name, phone, api_key, api_secret, webhook_url, is_active,
        COALESCE(wallet_balance, 0) AS wallet_balance, COALESCE(pay_from_wallet, 1) AS pay_from_wallet,
        telegram_chat_id, telegram_alerts,
        (telegram_bot_token_encrypted IS NOT NULL AND position('aes256gcm' in telegram_bot_token_encrypted) = 1
          AND COALESCE(telegram_chat_id, '') <> '') AS telegram_connected
      FROM resellers WHERE id = ${Number(id)} LIMIT 1`);
  }

  // Each shop is found by its own API key alone. A shop that still sends its old secret must send the right one.
  function shopForApi(req) {
    const key = String(req.headers['x-api-key'] || '').trim();
    if (key.length < 10 || key.length > 200) return null;
    const row = pgOne(`SELECT id, api_key, api_secret, is_active, webhook_url, shop_name,
        COALESCE(wallet_balance, 0) AS wallet_balance, COALESCE(pay_from_wallet, 1) AS pay_from_wallet
      FROM resellers WHERE api_key = ${sqlString(key)} LIMIT 1`);
    if (!row || !on(row.is_active)) return null;
    if (!safeEqual(req.headers['x-api-key'], row.api_key)) return null;
    const sentSecret = req.headers['x-api-secret'];
    if (sentSecret !== undefined && String(sentSecret).trim() !== '' && !safeEqual(sentSecret, row.api_secret)) return null;
    return row;
  }

  // ---------- region ----------

  // A shop may send the region it expects; it must be the package's own region (BD for Free Fire).
  function regionError(body, pack) {
    const asked = regionKey(body && (body.region || body.server));
    const own = (pack && pack.region) || REGION;
    if (!asked || asked === own) return null;
    const label = own === REGION ? `${REGION} (${REGION_NAME})` : own;
    return {
      status: 400,
      body: { ok: false, code: 'REGION_NOT_SUPPORTED', error: `This package is for the ${label} region only.` },
    };
  }

  // ---------- prices ----------

  function shopPrice(shopId, packageCode) {
    return pgOne(`SELECT price_bdt, is_active FROM reseller_prices
      WHERE reseller_id = ${Number(shopId)} AND package_code = ${sqlString(packageCode)}
      ORDER BY id DESC LIMIT 1`);
  }

  function priceActive(row) {
    return Boolean(row) && (row.is_active === null || row.is_active === undefined || on(row.is_active));
  }

  // What one unit of this package costs the shop, or the error to send back.
  function quote(shop, pack) {
    const row = shopPrice(shop.id, pack.package_code);
    const wallet = on(shop.pay_from_wallet);
    if (!wallet) return { ok: true, wallet: false, unitPrice: round2(row && row.price_bdt) };
    if (row && !priceActive(row)) {
      return { ok: false, status: 400, body: { ok: false, code: 'PACKAGE_DISABLED', error: 'This package is turned off for your shop.' } };
    }
    const unitPrice = round2(row && row.price_bdt);
    if (!(unitPrice > 0)) {
      return { ok: false, status: 400, body: { ok: false, code: 'PRICE_NOT_CONFIGURED', error: 'Admin has not set a BDT price for this package yet.' } };
    }
    return { ok: true, wallet: true, unitPrice };
  }

  function setPrice(shopId, packageCode, priceBdt) {
    const price = round2(Math.max(0, Number(priceBdt) || 0));
    const updated = pg(`UPDATE reseller_prices SET price_bdt = ${price}, updated_at = CURRENT_TIMESTAMP
      WHERE reseller_id = ${Number(shopId)} AND package_code = ${sqlString(packageCode)} RETURNING id`);
    if (!updated) {
      pg(`INSERT INTO reseller_prices (reseller_id, package_code, price_bdt, updated_at, is_active)
        VALUES (${Number(shopId)}, ${sqlString(packageCode)}, ${price}, CURRENT_TIMESTAMP, 1)`);
    }
  }

  // ---------- wallet ----------

  function addLedger(shopId, type, amount, balanceAfter, reference, note) {
    try {
      pg(`INSERT INTO wallet_ledger (reseller_id, type, amount_bdt, balance_after, reference, note)
        VALUES (${Number(shopId)}, ${sqlString(type)}, ${round2(amount)}, ${round2(balanceAfter)},
          ${sqlString(String(reference || '').slice(0, 120))}, ${sqlString(String(note || '').slice(0, 300))})`);
    } catch (err) {
      console.error('wallet ledger:', dbError(err));
    }
  }

  // Changes the wallet by delta. With mustCover, a charge larger than the balance is refused
  // and null comes back. Returns the new balance.
  function moveWallet(shopId, delta, type, reference, note, mustCover) {
    const amount = round2(delta);
    const cover = mustCover && amount < 0 ? ` AND COALESCE(wallet_balance, 0) + 0.0001 >= ${-amount}` : '';
    const out = pg(`UPDATE resellers
      SET wallet_balance = ROUND((COALESCE(wallet_balance, 0) + ${amount})::numeric, 2)
      WHERE id = ${Number(shopId)}${cover}
      RETURNING wallet_balance`);
    if (out === '') return null;
    const balance = round2(out.split('\n')[0]);
    addLedger(shopId, type, amount, balance, reference, note);
    return balance;
  }

  function takePayment(shop, amount, reference, note) {
    return moveWallet(shop.id, -Math.abs(amount), 'ORDER', reference, note, true);
  }

  function markCharged(utr, unitPrice, balanceAfter) {
    pg(`UPDATE fulfillment_orders
      SET wallet_deducted = 1, order_price_bdt = ${round2(unitPrice)}, balance_after = ${balanceAfter === null ? 'NULL' : round2(balanceAfter)}
      WHERE uniqbd_order_utr = ${sqlString(utr)}`);
  }

  // A cancelled order gives its money back once.
  function refundOrder(orderId, note) {
    const order = pgOne(`SELECT id, reseller_id, uniqbd_order_utr, reseller_order_id, player_uid, package_code, package_name,
        quantity, status, status_reason, COALESCE(order_price_bdt, 0) AS order_price_bdt
      FROM fulfillment_orders WHERE id = ${Number(orderId)} AND COALESCE(wallet_deducted, 0) = 1 LIMIT 1`);
    if (!order) return null;
    const claimed = pg(`UPDATE fulfillment_orders SET wallet_deducted = 0
      WHERE id = ${Number(order.id)} AND COALESCE(wallet_deducted, 0) = 1 RETURNING id`);
    if (!claimed) return null;
    const price = round2(order.order_price_bdt);
    let balance = null;
    if (price > 0) {
      balance = moveWallet(order.reseller_id, price, 'REFUND', order.reseller_order_id || order.uniqbd_order_utr,
        note || order.status_reason || 'Order cancelled', false);
    }
    if (CLOSED.includes(order.status)) {
      sendWebhook(order.reseller_id, 'order.cancelled', order, {
        status: 'CANCELLED',
        reason: String(order.status_reason || '').slice(0, 300),
        refunded_bdt: price,
        remaining_wallet_bdt: balance,
      });
    }
    return balance;
  }

  function refundClosedOrders() {
    let rows = [];
    try {
      rows = pgJson(`SELECT o.id FROM fulfillment_orders o JOIN resellers r ON r.id = o.reseller_id
        WHERE o.status IN ('CANCELLED', 'LOGIN_FAILED') AND COALESCE(o.wallet_deducted, 0) = 1
          AND COALESCE(r.pay_from_wallet, 1) = 1
        ORDER BY o.id LIMIT 200`);
    } catch (err) {
      console.error('refund sweep:', dbError(err));
      return;
    }
    rows.forEach((row) => {
      try {
        refundOrder(row.id);
      } catch (err) {
        console.error('refund order:', dbError(err));
      }
    });
  }

  // An order that comes back from Cancelled to the queue is paid for again.
  function chargeAgain(orderId) {
    const order = pgOne(`SELECT id, reseller_id, uniqbd_order_utr, reseller_order_id, package_code, status,
        COALESCE(wallet_deducted, 0) AS wallet_deducted, COALESCE(order_price_bdt, 0) AS order_price_bdt
      FROM fulfillment_orders WHERE id = ${Number(orderId)} LIMIT 1`);
    if (!order || !CLOSED.includes(order.status) || Number(order.wallet_deducted) === 1 || !order.reseller_id) return { ok: true };
    const shop = shopById(order.reseller_id);
    if (!shop || !on(shop.pay_from_wallet)) return { ok: true };
    let price = round2(order.order_price_bdt);
    if (!(price > 0)) price = round2((shopPrice(shop.id, order.package_code) || {}).price_bdt);
    if (!(price > 0)) return { ok: false, error: 'This shop has no price for this package.' };
    const balance = takePayment(shop, price, order.reseller_order_id || order.uniqbd_order_utr, 'Order sent again');
    if (balance === null) return { ok: false, error: `${shop.shop_name} wallet does not have ${price} BDT.` };
    markCharged(order.uniqbd_order_utr, price, balance);
    return { ok: true };
  }

  // ---------- webhook ----------

  function sendWebhook(shopId, event, order, extra) {
    let shop = null;
    try {
      shop = pgOne(`SELECT api_key, api_secret, webhook_url FROM resellers WHERE id = ${Number(shopId)} LIMIT 1`);
    } catch (err) {
      console.error('webhook shop:', dbError(err));
      return;
    }
    if (!shop || !/^https?:\/\//i.test(String(shop.webhook_url || ''))) return;
    const pack = pgOne(`SELECT diamonds FROM ff_packages WHERE package_code = ${sqlString(order.package_code || '')} LIMIT 1`) || {};
    const payload = JSON.stringify({
      event,
      order_id: order.reseller_order_id,
      uniqbd_order_id: String(order.reseller_order_id || '').split('#')[0].split(':')[0],
      internal_ref: order.uniqbd_order_utr,
      game: 'Free Fire',
      region: REGION,
      player_uid: order.player_uid,
      package_code: order.package_code,
      package_name: order.package_name,
      diamonds: num(pack.diamonds),
      quantity: Number(order.quantity) || 1,
      ...extra,
    });
    postWebhook(shop, event, payload).then((code) => {
      if (!order.uniqbd_order_utr) return;
      try {
        pg(`UPDATE fulfillment_orders SET webhook_status = ${sqlString(code)} WHERE uniqbd_order_utr = ${sqlString(order.uniqbd_order_utr)}`);
      } catch (err) {
        console.error('webhook status:', dbError(err));
      }
    });
  }

  function postWebhook(shop, event, payload) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = crypto.createHmac('sha256', String(shop.api_secret || '')).update(timestamp + '.' + payload).digest('hex');
    // Signed with the API key: a shop that keeps only the key checks this one.
    const keySignature = crypto.createHmac('sha256', String(shop.api_key || '')).update(timestamp + '.' + payload).digest('hex');
    return fetch(shop.webhook_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-UniQbd-Event': event,
        'X-UniQbd-Timestamp': timestamp,
        'X-UniQbd-Signature': signature,
        'X-UniQbd-Key-Signature': keySignature,
      },
      body: payload,
      signal: AbortSignal.timeout(10000),
    }).then((response) => String(response.status)).catch(() => 'failed');
  }

  // ---------- telegram for a shop ----------

  function notifyShop(order, status, text) {
    if (!order || !order.uniqbd_order_utr) return;
    let row = null;
    try {
      row = pgOne(`SELECT r.id, r.telegram_bot_token_encrypted, r.telegram_chat_id
        FROM fulfillment_orders o JOIN resellers r ON r.id = o.reseller_id
        WHERE o.uniqbd_order_utr = ${sqlString(order.uniqbd_order_utr)} LIMIT 1`);
    } catch {
      return;
    }
    if (!row || Number(row.id) === homeShopId() || !row.telegram_chat_id || !row.telegram_bot_token_encrypted) return;
    if (!['QUEUED_EXT', 'COMPLETED', 'CANCELLED'].includes(status)) return;
    const token = decryptSecret(row.telegram_bot_token_encrypted);
    if (!token) return;
    sendTelegramMessage(token, row.telegram_chat_id, text).catch(() => {});
  }

  // ---------- partner session (cookie) ----------

  function partnerStamp(passwordHash) {
    return crypto.createHash('sha256').update('partner:' + String(passwordHash || '')).digest('base64url').slice(0, 16);
  }

  function partnerToken(shop) {
    const body = Buffer.from(JSON.stringify({ r: Number(shop.id), s: partnerStamp(shop.password_hash), exp: Date.now() + PARTNER_SESSION_MS }))
      .toString('base64url');
    return body + '.' + crypto.createHmac('sha256', authSecret).update('partner.' + body).digest('base64url');
  }

  function readCookie(req, name) {
    const parts = String(req.headers.cookie || '').split(';');
    for (const part of parts) {
      const cut = part.indexOf('=');
      if (cut > 0 && part.slice(0, cut).trim() === name) return part.slice(cut + 1).trim();
    }
    return '';
  }

  function partnerShop(req) {
    const token = readCookie(req, PARTNER_COOKIE);
    const cut = token.indexOf('.');
    if (cut < 1 || !authSecret) return null;
    const body = token.slice(0, cut);
    const expected = crypto.createHmac('sha256', authSecret).update('partner.' + body).digest('base64url');
    if (!safeEqual(token.slice(cut + 1), expected)) return null;
    let payload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!payload.r || !payload.exp || payload.exp < Date.now()) return null;
    const shop = shopById(payload.r);
    if (!shop || !on(shop.is_active) || partnerStamp(shop.password_hash) !== payload.s) return null;
    return shop;
  }

  function cookieHeader(req, value, maxAgeSec) {
    const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
    return `${PARTNER_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
  }

  function sendJsonCookie(res, status, obj, cookie) {
    res.setHeader('Set-Cookie', cookie);
    return sendJson(res, status, obj);
  }

  // ---------- views ----------

  function engineStatus() {
    const ext = pgOne('SELECT MAX(last_seen_at) AS last_seen_at FROM extension_status') || {};
    return { online: seenOnline(ext.last_seen_at), last_seen_at: ext.last_seen_at || null };
  }

  function priceList(shopId) {
    return pgJson(`SELECT p.package_code, p.name, p.diamonds, p.unipin_uc_cost, p.is_active AS global_active,
        COALESCE(p.region, '${REGION}') AS region, COALESCE(p.product_code, '${FREE_FIRE_PRODUCT}') AS product_code,
        COALESCE(r.price_bdt, 0) AS price_bdt,
        COALESCE(r.is_active, 1) AS shop_active
        , COALESCE(d.game, 'Free Fire') AS game
      FROM ff_packages p
      LEFT JOIN desk_products d ON d.code = COALESCE(p.product_code, '${FREE_FIRE_PRODUCT}')
      LEFT JOIN LATERAL (
        SELECT price_bdt, is_active FROM reseller_prices
        WHERE reseller_id = ${Number(shopId)} AND package_code = p.package_code
        ORDER BY id DESC LIMIT 1
      ) r ON true
      ORDER BY COALESCE(d.sort_order, 0), p.id`).map((row) => ({
      package_code: row.package_code,
      product_code: row.product_code,
      name: row.name,
      game: row.game || 'Free Fire',
      region: row.region,
      diamonds: num(row.diamonds),
      unipin_uc_cost: num(row.unipin_uc_cost),
      price_bdt: round2(row.price_bdt),
      global_active: on(row.global_active) ? 1 : 0,
      shop_active: on(row.shop_active) ? 1 : 0,
    }));
  }

  function shopOrders(shopId, limit) {
    return pgJson(`SELECT id, uniqbd_order_utr, reseller_order_id, shop_order_number, player_uid, package_code, package_name,
        quantity, status, status_reason, webhook_status, COALESCE(order_price_bdt, 0) AS order_price_bdt, balance_after,
        to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created_at
      FROM fulfillment_orders WHERE reseller_id = ${Number(shopId)}
      ORDER BY id DESC LIMIT ${Number(limit) || 100}`);
  }

  function shopLedger(shopId, limit) {
    return pgJson(`SELECT type, amount_bdt, balance_after, reference, note,
        to_char(created_at, 'YYYY-MM-DD HH24:MI') AS created_at
      FROM wallet_ledger WHERE reseller_id = ${Number(shopId)}
      ORDER BY id DESC LIMIT ${Number(limit) || 100}`);
  }

  function shopStats(shopId) {
    return pgOne(`SELECT COUNT(*) AS total_orders,
        SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END) AS completed_orders,
        SUM(CASE WHEN status NOT IN ('COMPLETED', 'CANCELLED', 'LOGIN_FAILED') THEN 1 ELSE 0 END) AS pending_orders,
        COALESCE(SUM(CASE WHEN status = 'COMPLETED' THEN order_price_bdt ELSE 0 END), 0) AS spent
      FROM fulfillment_orders WHERE reseller_id = ${Number(shopId)}`) || {};
  }

  function publicShop(shop, withKeys) {
    const out = {
      id: Number(shop.id),
      username: shop.username,
      shop_name: shop.shop_name,
      phone: shop.phone || '',
      webhook_url: shop.webhook_url || '',
      is_active: on(shop.is_active),
      pay_from_wallet: on(shop.pay_from_wallet),
      home_shop: Number(shop.id) === homeShopId(),
      wallet_balance: round2(shop.wallet_balance),
      reserved_bdt: 0,
      available_bdt: round2(shop.wallet_balance),
      telegram_connected: on(shop.telegram_connected),
      telegram_chat_id: shop.telegram_chat_id || '',
    };
    if (withKeys) {
      out.api_key = shop.api_key;
      out.api_secret = shop.api_secret;
    }
    return out;
  }

  // ---------- admin actions ----------

  function validUsername(value) {
    return /^[A-Za-z0-9_.-]{3,40}$/.test(value);
  }

  function createShop(body) {
    const shopName = String(body.shop_name || '').trim().slice(0, 80);
    const username = String(body.username || '').trim();
    const password = String(body.password || '');
    const phone = String(body.phone || '').trim().slice(0, 30);
    const webhook = String(body.webhook_url || '').trim().slice(0, 300);
    const opening = round2(Math.max(0, Number(body.initial_balance) || 0));
    if (!shopName) return { status: 400, body: { ok: false, error: 'Shop name is required.' } };
    if (!validUsername(username)) return { status: 400, body: { ok: false, error: 'Username: 3-40 letters, numbers, _ . -' } };
    if (password.length < 6) return { status: 400, body: { ok: false, error: 'Password needs at least 6 characters.' } };
    if (webhook && !/^https?:\/\/\S+$/i.test(webhook)) return { status: 400, body: { ok: false, error: 'Webhook URL must start with https://' } };
    if (pgOne(`SELECT id FROM resellers WHERE lower(username) = lower(${sqlString(username)}) LIMIT 1`)) {
      return { status: 400, body: { ok: false, error: 'That username is taken.' } };
    }
    const id = Number(pg(`INSERT INTO resellers (username, password_hash, shop_name, phone, api_key, api_secret, extension_key,
        webhook_url, allowed_ips, is_active, wallet_balance, pay_from_wallet)
      VALUES (${sqlString(username)}, ${sqlString(hashPassword(password))}, ${sqlString(shopName)}, ${sqlString(phone)},
        ${sqlString(newDeskKey('uniqbd_live_'))}, ${sqlString(newDeskKey('uniqbd_sec_'))}, ${sqlString(newDeskKey('ext_'))},
        ${sqlString(webhook)}, '*', 1, 0, 1)
      RETURNING id`).split('\n')[0]);
    if (opening > 0) moveWallet(id, opening, 'TOPUP', '', 'Opening balance', false);
    return { status: 200, body: { ok: true, id, shop_name: shopName } };
  }

  function editShop(id, body) {
    const shop = shopById(id);
    if (!shop) return { status: 404, body: { ok: false, error: 'Shop not found.' } };
    const sets = [];
    if (body.shop_name !== undefined) {
      const name = String(body.shop_name || '').trim().slice(0, 80);
      if (!name) return { status: 400, body: { ok: false, error: 'Shop name is required.' } };
      sets.push(`shop_name = ${sqlString(name)}`);
    }
    if (body.webhook_url !== undefined) {
      const url = String(body.webhook_url || '').trim().slice(0, 300);
      if (url && !/^https?:\/\/\S+$/i.test(url)) return { status: 400, body: { ok: false, error: 'Webhook URL must start with https://' } };
      sets.push(`webhook_url = ${sqlString(url)}`);
    }
    if (body.new_password) {
      if (String(body.new_password).length < 6) return { status: 400, body: { ok: false, error: 'Password needs at least 6 characters.' } };
      sets.push(`password_hash = ${sqlString(hashPassword(String(body.new_password)))}`);
    }
    if (body.is_active !== undefined) sets.push(`is_active = ${body.is_active ? 1 : 0}`);
    if (body.pay_from_wallet !== undefined) sets.push(`pay_from_wallet = ${body.pay_from_wallet ? 1 : 0}`);
    if (!sets.length) return { status: 200, body: { ok: true } };
    pg(`UPDATE resellers SET ${sets.join(', ')} WHERE id = ${Number(id)}`);
    return { status: 200, body: { ok: true } };
  }

  function deleteShop(id) {
    if (Number(id) === homeShopId()) return { status: 400, body: { ok: false, error: 'UniQbd\'s own shop cannot be deleted.' } };
    const shop = shopById(id);
    if (!shop) return { status: 404, body: { ok: false, error: 'Shop not found.' } };
    const used = pgOne(`SELECT COUNT(*)::int AS n FROM fulfillment_orders WHERE reseller_id = ${Number(id)}`) || {};
    if (num(used.n) > 0 || round2(shop.wallet_balance) !== 0) {
      return { status: 400, body: { ok: false, error: 'This shop has orders or wallet money. Suspend it instead of deleting.' } };
    }
    pg(`DELETE FROM reseller_prices WHERE reseller_id = ${Number(id)}`);
    pg(`DELETE FROM wallet_ledger WHERE reseller_id = ${Number(id)}`);
    pg(`DELETE FROM resellers WHERE id = ${Number(id)}`);
    return { status: 200, body: { ok: true } };
  }

  function adjustWallet(id, body) {
    const shop = shopById(id);
    if (!shop) return { status: 404, body: { ok: false, error: 'Shop not found.' } };
    const amount = round2(body.amount_bdt);
    if (!Number.isFinite(amount)) return { status: 400, body: { ok: false, error: 'Enter an amount.' } };
    const note = String(body.note || '').slice(0, 200);
    let balance;
    if (body.mode === 'set') {
      if (amount < 0) return { status: 400, body: { ok: false, error: 'Balance cannot be below 0.' } };
      const delta = round2(amount - round2(shop.wallet_balance));
      balance = delta === 0 ? round2(shop.wallet_balance) : moveWallet(id, delta, 'ADJUST', '', note || 'Balance set by admin', false);
    } else {
      if (amount === 0) return { status: 400, body: { ok: false, error: 'Enter an amount.' } };
      const type = amount > 0 ? 'TOPUP' : 'ADJUST';
      balance = moveWallet(id, amount, type, '', note || (amount > 0 ? 'Added by admin' : 'Taken by admin'), amount < 0);
      if (balance === null) return { status: 400, body: { ok: false, error: 'The wallet does not have that much.' } };
    }
    return { status: 200, body: { ok: true, wallet_balance: balance } };
  }

  function savePrices(id, body) {
    if (!shopById(id)) return { status: 404, body: { ok: false, error: 'Shop not found.' } };
    const prices = body.prices && typeof body.prices === 'object' ? body.prices : {};
    const known = new Set(pgJson('SELECT package_code FROM ff_packages').map((row) => row.package_code));
    Object.keys(prices).forEach((code) => {
      if (known.has(code)) setPrice(id, code, prices[code]);
    });
    return { status: 200, body: { ok: true } };
  }

  function togglePackage(id, code) {
    if (!shopById(id)) return { status: 404, body: { ok: false, error: 'Shop not found.' } };
    if (!pgOne(`SELECT id FROM ff_packages WHERE package_code = ${sqlString(code)} LIMIT 1`)) {
      return { status: 404, body: { ok: false, error: 'Package not found.' } };
    }
    const row = shopPrice(id, code);
    const next = priceActive(row) ? 0 : 1;
    if (!row) setPrice(id, code, 0);
    pg(`UPDATE reseller_prices SET is_active = ${next}, updated_at = CURRENT_TIMESTAMP
      WHERE reseller_id = ${Number(id)} AND package_code = ${sqlString(code)}`);
    return { status: 200, body: { ok: true, message: next ? 'Package turned on for this shop.' : 'Package turned off for this shop.' } };
  }

  function renewKeys(id) {
    if (!shopById(id)) return { status: 404, body: { ok: false, error: 'Shop not found.' } };
    pg(`UPDATE resellers SET api_key = ${sqlString(newDeskKey('uniqbd_live_'))}, api_secret = ${sqlString(newDeskKey('uniqbd_sec_'))}
      WHERE id = ${Number(id)}`);
    return { status: 200, body: { ok: true } };
  }

  function overview() {
    const home = homeShopId();
    const shops = pgJson(`SELECT id FROM resellers ORDER BY id`).map((row) => {
      const shop = shopById(row.id);
      const stats = shopStats(row.id);
      const priced = pgOne(`SELECT COUNT(*)::int AS n FROM reseller_prices
        WHERE reseller_id = ${Number(row.id)} AND price_bdt > 0 AND COALESCE(is_active, 1) = 1`) || {};
      return {
        ...publicShop(shop, false),
        prices_configured: num(priced.n),
        completed_orders: num(stats.completed_orders),
        pending_orders: num(stats.pending_orders),
      };
    });
    const partners = shops.filter((shop) => shop.id !== home);
    const pending = pgOne(`SELECT COUNT(*)::int AS n FROM fulfillment_orders
      WHERE reseller_id IS NOT NULL AND reseller_id <> ${home}
        AND status NOT IN ('COMPLETED', 'CANCELLED', 'LOGIN_FAILED')`) || {};
    const orders = pgJson(`SELECT o.id, o.reseller_id, r.shop_name, o.uniqbd_order_utr, o.reseller_order_id, o.player_uid,
        o.package_name, o.quantity, COALESCE(o.order_price_bdt, 0) AS order_price_bdt, o.status, o.status_reason
      FROM fulfillment_orders o LEFT JOIN resellers r ON r.id = o.reseller_id
      WHERE o.reseller_id IS NOT NULL AND o.reseller_id <> ${home}
      ORDER BY o.id DESC LIMIT 100`);
    return {
      ok: true,
      region: REGION,
      root_extension: engineStatus(),
      summary: {
        total_resellers: partners.length,
        active_resellers: partners.filter((shop) => shop.is_active).length,
        total_wallet_bdt: round2(partners.reduce((sum, shop) => sum + shop.wallet_balance, 0)),
        pending_reseller_orders: num(pending.n),
      },
      resellers: shops,
      all_orders: orders,
    };
  }

  function shopDetail(id) {
    const shop = shopById(id);
    if (!shop) return null;
    return {
      ok: true,
      reseller: publicShop(shop, true),
      prices: priceList(id).map((row) => ({ ...row, is_active: row.shop_active })),
      ledger: shopLedger(id, 100),
      orders: shopOrders(id, 100),
    };
  }

  // ---------- partner panel ----------

  function partnerDashboard(shop) {
    const stats = shopStats(shop.id);
    const engine = engineStatus();
    return {
      ok: true,
      region: REGION,
      profile: {
        ...publicShop(shop, true),
        extension_online: engine.online,
        ext_last_seen_at: engine.last_seen_at,
      },
      stats: {
        wallet_balance: round2(shop.wallet_balance),
        available_bdt: round2(shop.wallet_balance),
        reserved_bdt: 0,
        total_spent_bdt: round2(stats.spent),
        completed_orders: num(stats.completed_orders),
        total_orders: num(stats.total_orders),
        processing_orders: num(stats.pending_orders),
      },
      prices: priceList(shop.id).map((row) => ({
        name: row.name,
        package_code: row.package_code,
        region: row.region,
        diamonds: row.diamonds,
        price_bdt: row.price_bdt,
        is_active: row.global_active && row.shop_active ? 1 : 0,
      })),
      orders: shopOrders(shop.id, 100).map((row) => ({
        order_id: row.reseller_order_id,
        internal_ref: row.uniqbd_order_utr,
        player_uid: row.player_uid,
        package_name: row.package_name,
        quantity: Number(row.quantity) || 1,
        order_price_bdt: round2(row.order_price_bdt),
        balance_after: row.balance_after === null ? null : round2(row.balance_after),
        status: row.status,
        webhook_status: row.webhook_status,
        created_at: row.created_at,
      })),
      topups: [],
      ledger: shopLedger(shop.id, 100),
    };
  }

  function savePartnerTelegram(shop, body) {
    if (body.disconnect) {
      pg(`UPDATE resellers SET telegram_bot_token_encrypted = NULL, telegram_chat_id = NULL WHERE id = ${Number(shop.id)}`);
      return { status: 200, body: { ok: true, message: 'Telegram disconnected.' } };
    }
    const chatId = String(body.chat_id || '').trim();
    const token = String(body.bot_token || '').trim();
    if (!validChatId(chatId)) return { status: 400, body: { ok: false, error: 'Chat ID should be the number from Telegram.' } };
    const saved = pgOne(`SELECT telegram_bot_token_encrypted FROM resellers WHERE id = ${Number(shop.id)}`) || {};
    const hasToken = String(saved.telegram_bot_token_encrypted || '').startsWith('aes256gcm$');
    if (!token && !hasToken) return { status: 400, body: { ok: false, error: 'Bot token is required.' } };
    if (token && !validBotToken(token)) return { status: 400, body: { ok: false, error: 'That bot token does not look right.' } };
    const sets = [`telegram_chat_id = ${sqlString(chatId)}`];
    if (token) sets.push(`telegram_bot_token_encrypted = ${sqlString(encryptSecret(token))}`);
    pg(`UPDATE resellers SET ${sets.join(', ')} WHERE id = ${Number(shop.id)}`);
    return { status: 200, body: { ok: true, message: 'Telegram bot saved.' } };
  }

  async function testPartnerTelegram(shop) {
    const row = pgOne(`SELECT telegram_bot_token_encrypted, telegram_chat_id FROM resellers WHERE id = ${Number(shop.id)}`) || {};
    const token = decryptSecret(row.telegram_bot_token_encrypted);
    if (!token || !row.telegram_chat_id) return { status: 400, body: { ok: false, error: 'Save the bot token and chat ID first.' } };
    try {
      await sendTelegramMessage(token, row.telegram_chat_id, 'FF.UniQbd test alert. Telegram is connected.');
      return { status: 200, body: { ok: true, message: 'Test alert sent.' } };
    } catch (err) {
      return { status: 400, body: { ok: false, error: String((err && err.message) || 'Telegram test failed.') } };
    }
  }

  async function testPartnerWebhook(shop) {
    if (!/^https?:\/\//i.test(String(shop.webhook_url || ''))) return { status: 400, body: { ok: false, error: 'Save a webhook URL first.' } };
    const payload = JSON.stringify({ event: 'test', test: true, shop_name: shop.shop_name, region: REGION, sent_at: new Date().toISOString() });
    const code = await postWebhook(shop, 'test', payload);
    if (code === '200') return { status: 200, body: { ok: true, message: 'Webhook answered HTTP 200 OK.' } };
    return { status: 400, body: { ok: false, error: code === 'failed' ? 'Could not reach the webhook URL.' : `Webhook answered HTTP ${code}.` } };
  }

  // ---------- reseller API extras ----------

  const apiHits = new Map();

  function rateLimited(shopId) {
    const now = Date.now();
    const row = apiHits.get(shopId) || { start: now, n: 0 };
    if (now - row.start > 60000) {
      row.start = now;
      row.n = 0;
    }
    row.n += 1;
    apiHits.set(shopId, row);
    return row.n > 120;
  }

  function apiOrderStatus(shop, orderId) {
    const rows = pgJson(`SELECT reseller_order_id, uniqbd_order_utr, player_uid, package_code, package_name, quantity, status,
        status_reason, COALESCE(order_price_bdt, 0) AS order_price_bdt, created_at, completed_at
      FROM fulfillment_orders
      WHERE reseller_id = ${Number(shop.id)}
        AND (reseller_order_id = ${sqlString(orderId)} OR reseller_order_id LIKE ${sqlString(orderId.replace(/[%_\\]/g, '\\$&') + '#%')})
      ORDER BY id`);
    if (!rows.length) return { status: 404, body: { ok: false, code: 'ORDER_NOT_FOUND', error: 'No order with that order_id.' } };
    const statuses = rows.map((row) => (CLOSED.includes(row.status) ? 'CANCELLED' : row.status));
    let status = 'PROCESSING';
    if (new Set(statuses).size === 1) status = statuses[0];
    else if (statuses.every((s) => s === 'COMPLETED' || s === 'CANCELLED')) status = 'PARTLY_COMPLETED';
    return {
      status: 200,
      body: {
        ok: true,
        order_id: orderId,
        status,
        region: REGION,
        items: rows.map((row) => ({
          order_id: row.reseller_order_id,
          order_utr: row.uniqbd_order_utr,
          player_uid: row.player_uid,
          package_code: row.package_code,
          package_name: row.package_name,
          status: CLOSED.includes(row.status) ? 'CANCELLED' : row.status,
          reason: row.status_reason || '',
          price_bdt: round2(row.order_price_bdt),
          created_at: row.created_at,
          completed_at: row.completed_at,
        })),
      },
    };
  }

  function apiBalance(shop) {
    return {
      ok: true,
      shop_name: shop.shop_name,
      wallet_balance_bdt: round2(shop.wallet_balance),
      reserved_bdt: 0,
      available_bdt: round2(shop.wallet_balance),
      engine_online: engineStatus().online,
    };
  }

  function apiPackages(shop) {
    const wallet = on(shop.pay_from_wallet);
    return {
      ok: true,
      game: 'Free Fire',
      region: REGION,
      packages: priceList(shop.id)
        .filter((row) => row.global_active && row.shop_active && (!wallet || row.price_bdt > 0))
        .map((row) => ({
          package_code: row.package_code,
          name: row.name,
          region: row.region,
          diamonds: row.diamonds,
          price_bdt: row.price_bdt,
        })),
    };
  }

  // The products a shop can import, each with the packages open to it and its price.
  function apiProducts(shop) {
    const wallet = on(shop.pay_from_wallet);
    const open = priceList(shop.id).filter((row) => row.global_active && row.shop_active && (!wallet || row.price_bdt > 0));
    const products = productRows().filter((row) => on(row.is_active));
    return {
      ok: true,
      products: products
        .map((product) => ({
          product_code: product.code,
          name: product.name,
          game: product.game,
          region: product.region,
          description: product.description || '',
          product_type: product.product_type || 'Top-up',
          featured: on(product.is_featured),
          image_url: product.image_url || '',
          delivery: deliveryOf(product.code),
          customer_inputs: [{
            label: product.player_field || 'Player UID',
            required: true,
            digits_only: deliveryOf(product.code) === 'extension',
          }],
          packages: open
            .filter((row) => row.product_code === product.code)
            .map((row) => ({
              package_code: row.package_code,
              name: row.name,
              region: row.region,
              diamonds: row.diamonds,
              price_bdt: row.price_bdt,
            })),
        }))
        .filter((product) => product.packages.length > 0),
    };
  }

  // ---------- products (desk admin) ----------

  const PRODUCT_TYPES = ['Top-up', 'Gift card', 'Voucher', 'Subscription', 'Other'];
  const IMAGE_DIR = path.join(__dirname, 'data', 'product-images');
  const IMAGE_MAX_BYTES = 2 * 1024 * 1024;

  // "bd", "Bangladesh" -> BD; "global", "worldwide" -> GLOBAL; anything else in capitals.
  function regionKey(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw) return '';
    if (raw === 'bd' || raw === 'bangladesh' || raw === 'bgd') return 'BD';
    if (raw === 'global' || raw === 'gl' || raw === 'world' || raw === 'worldwide') return 'GLOBAL';
    return raw.toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 20);
  }

  function productRows() {
    return pgJson(`SELECT code, name, game, region, description, player_field, sort_order, is_active,
        COALESCE(product_type, 'Top-up') AS product_type, COALESCE(is_featured, 0) AS is_featured, image_url,
        to_char(created_at, 'YYYY-MM-DD') AS created_at
      FROM desk_products ORDER BY sort_order, code`);
  }

  // Every product with its packages and how many shops can buy each one.
  function adminProducts() {
    const products = productRows();
    const packages = pgJson(`SELECT p.id, p.package_code, p.name, p.diamonds, p.unipin_uc_cost, p.is_active,
        COALESCE(p.region, '${REGION}') AS region, COALESCE(p.product_code, '${FREE_FIRE_PRODUCT}') AS product_code,
        (SELECT COUNT(DISTINCT rp.reseller_id) FROM reseller_prices rp
          WHERE rp.package_code = p.package_code AND rp.price_bdt > 0 AND COALESCE(rp.is_active, 1) = 1) AS shops_priced,
        (SELECT COUNT(*) FROM fulfillment_orders fo WHERE fo.package_code = p.package_code) AS orders
      FROM ff_packages p ORDER BY p.id`);
    const shops = pgOne('SELECT COUNT(*) AS n FROM resellers') || {};
    return products.map((product) => {
      const own = packages
        .filter((row) => row.product_code === product.code)
        .map((row) => ({
          id: num(row.id),
          package_code: row.package_code,
          name: row.name,
          region: row.region,
          diamonds: num(row.diamonds),
          unipin_uc_cost: num(row.unipin_uc_cost),
          is_active: on(row.is_active) ? 1 : 0,
          shops_priced: num(row.shops_priced),
          orders: num(row.orders),
        }));
      const costs = own.filter((row) => row.is_active && row.unipin_uc_cost > 0).map((row) => row.unipin_uc_cost);
      return {
        code: product.code,
        name: product.name,
        game: product.game,
        region: product.region,
        description: product.description || '',
        player_field: product.player_field || 'Player UID',
        product_type: product.product_type || 'Top-up',
        image_url: product.image_url || '',
        sort_order: num(product.sort_order),
        is_active: on(product.is_active) ? 1 : 0,
        is_featured: on(product.is_featured) ? 1 : 0,
        delivery: deliveryOf(product.code),
        created_at: product.created_at,
        shop_count: num(shops.n),
        cost_from: costs.length ? Math.min(...costs) : 0,
        orders: own.reduce((sum, row) => sum + row.orders, 0),
        packages: own,
      };
    });
  }

  // Free Fire is delivered by the Chrome extension. Every other product waits for staff to deliver it by hand.
  function deliveryOf(productCode) {
    return productCode === FREE_FIRE_PRODUCT ? 'extension' : 'manual';
  }

  // The delivery of one package code, from the product it belongs to.
  function packageDelivery(packageCode) {
    const row = pgOne(`SELECT COALESCE(product_code, '${FREE_FIRE_PRODUCT}') AS product_code FROM ff_packages
      WHERE package_code = ${sqlString(packageCode || '')} LIMIT 1`);
    return deliveryOf(row ? row.product_code : FREE_FIRE_PRODUCT);
  }

  // Adds a package to a product (id is null) or changes one. A package takes its product's region.
  function savePackage(productCode, id, body) {
    const text = (value, max) => String(value == null ? '' : value).trim().slice(0, max);
    const name = text(body.name, 120);
    const amount = Math.max(0, Math.min(10000000, Math.round(Number(body.diamonds) || 0)));
    const cost = Math.max(0, Math.min(10000000, Math.round((Number(body.unipin_uc_cost) || 0) * 100) / 100));
    const active = body.is_active === false || Number(body.is_active) === 0 ? 0 : 1;
    if (!name) return { status: 400, body: { ok: false, error: 'Package name is required.' } };
    if (id) {
      if (!pgOne(`SELECT id FROM ff_packages WHERE id = ${Number(id)} LIMIT 1`)) {
        return { status: 404, body: { ok: false, error: 'Package not found.' } };
      }
      pg(`UPDATE ff_packages SET name = ${sqlString(name)}, diamonds = ${amount}, unipin_uc_cost = ${cost},
        is_active = ${active} WHERE id = ${Number(id)}`);
      return { status: 200, body: { ok: true, id: Number(id) } };
    }
    const product = pgOne(`SELECT code, region FROM desk_products WHERE code = ${sqlString(productCode)}`);
    if (!product) return { status: 404, body: { ok: false, error: 'Product not found.' } };
    const clean = (value) => String(value).toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
    let code = clean(text(body.package_code, 40));
    const taken = (value) => Boolean(pgOne(`SELECT id FROM ff_packages WHERE package_code = ${sqlString(value)} LIMIT 1`));
    if (!code) {
      const base = clean(productCode + '_' + name).slice(0, 34);
      code = base;
      for (let i = 2; taken(code) && i < 500; i += 1) code = base + '_' + i;
    }
    if (!/^[A-Z0-9_]{2,40}$/.test(code)) {
      return { status: 400, body: { ok: false, error: 'Package code: 2-40 letters, numbers or _.' } };
    }
    if (taken(code)) return { status: 409, body: { ok: false, error: 'That package code is already used.' } };
    pg(`INSERT INTO ff_packages (package_code, name, diamonds, unipin_uc_cost, is_active, region, product_code)
      VALUES (${sqlString(code)}, ${sqlString(name)}, ${amount}, ${cost}, ${active}, ${sqlString(product.region || REGION)},
        ${sqlString(productCode)})`);
    const made = pgOne(`SELECT id FROM ff_packages WHERE package_code = ${sqlString(code)} LIMIT 1`);
    return { status: 200, body: { ok: true, id: num(made && made.id), package_code: code } };
  }

  // A package with orders is kept for their history: turn it off instead.
  function deletePackage(id) {
    const row = pgOne(`SELECT package_code FROM ff_packages WHERE id = ${Number(id)} LIMIT 1`);
    if (!row) return { status: 404, body: { ok: false, error: 'Package not found.' } };
    const used = pgOne(`SELECT COUNT(*) AS n FROM fulfillment_orders WHERE package_code = ${sqlString(row.package_code)}`) || {};
    if (num(used.n) > 0) {
      return { status: 400, body: { ok: false, error: 'This package has orders. Turn it off instead of deleting it.' } };
    }
    pg(`DELETE FROM reseller_prices WHERE package_code = ${sqlString(row.package_code)}`);
    pg(`DELETE FROM ff_packages WHERE id = ${Number(id)}`);
    return { status: 200, body: { ok: true } };
  }

  // Creates a product (code is null) or changes one.
  function saveProduct(code, body) {
    const text = (value, max) => String(value == null ? '' : value).trim().slice(0, max);
    const name = text(body.name, 120);
    const game = text(body.game, 60);
    const description = text(body.description, 1000);
    const playerField = text(body.player_field, 40) || 'Player UID';
    const type = PRODUCT_TYPES.includes(body.product_type) ? body.product_type : 'Top-up';
    const sortOrder = Math.max(0, Math.min(9999, Math.round(Number(body.sort_order) || 0)));
    const active = body.is_active === false || Number(body.is_active) === 0 ? 0 : 1;
    // Free Fire is delivered by the extension, which only knows Bangladesh accounts.
    const region = code === FREE_FIRE_PRODUCT ? REGION : (regionKey(body.region) || REGION);
    if (!name || !game) return { status: 400, body: { ok: false, error: 'Name and game are required.' } };
    if (!/^[A-Z0-9_]{2,20}$/.test(region)) return { status: 400, body: { ok: false, error: 'Region: e.g. BD or GLOBAL.' } };
    if (code) {
      if (!pgOne(`SELECT code FROM desk_products WHERE code = ${sqlString(code)}`)) {
        return { status: 404, body: { ok: false, error: 'Product not found.' } };
      }
      pg(`UPDATE desk_products SET name = ${sqlString(name)}, game = ${sqlString(game)}, region = ${sqlString(region)},
        description = ${sqlString(description)}, player_field = ${sqlString(playerField)}, product_type = ${sqlString(type)},
        sort_order = ${sortOrder}, is_active = ${active} WHERE code = ${sqlString(code)}`);
      pg(`UPDATE ff_packages SET region = ${sqlString(region)} WHERE product_code = ${sqlString(code)}`);
      return { status: 200, body: { ok: true, code } };
    }
    const newCode = text(body.code, 40).toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
    if (!/^[A-Z0-9_]{2,40}$/.test(newCode)) {
      return { status: 400, body: { ok: false, error: 'Code: 2-40 letters, numbers or _ (e.g. PUBG_UC_BD).' } };
    }
    if (pgOne(`SELECT code FROM desk_products WHERE code = ${sqlString(newCode)}`)) {
      return { status: 409, body: { ok: false, error: 'That code is already used.' } };
    }
    pg(`INSERT INTO desk_products (code, name, game, region, description, player_field, product_type, sort_order, is_active)
      VALUES (${sqlString(newCode)}, ${sqlString(name)}, ${sqlString(game)}, ${sqlString(region)}, ${sqlString(description)},
        ${sqlString(playerField)}, ${sqlString(type)},
        ${body.sort_order == null || body.sort_order === '' ? '(SELECT COALESCE(MAX(sort_order), 0) + 1 FROM desk_products)' : sortOrder}, ${active})`);
    return { status: 200, body: { ok: true, code: newCode } };
  }

  // Moves a product to the top, one up or one down, then numbers the list again.
  function moveProduct(code, to) {
    const codes = productRows().map((row) => row.code);
    const at = codes.indexOf(code);
    if (at < 0) return { status: 404, body: { ok: false, error: 'Product not found.' } };
    codes.splice(at, 1);
    const next = to === 'top' ? 0 : to === 'up' ? Math.max(0, at - 1) : to === 'down' ? Math.min(codes.length, at + 1) : at;
    codes.splice(next, 0, code);
    codes.forEach((item, index) => pg(`UPDATE desk_products SET sort_order = ${index + 1} WHERE code = ${sqlString(item)}`));
    return { status: 200, body: { ok: true } };
  }

  function featureProduct(code) {
    const row = pgOne(`SELECT COALESCE(is_featured, 0) AS is_featured FROM desk_products WHERE code = ${sqlString(code)}`);
    if (!row) return { status: 404, body: { ok: false, error: 'Product not found.' } };
    const next = on(row.is_featured) ? 0 : 1;
    pg(`UPDATE desk_products SET is_featured = ${next} WHERE code = ${sqlString(code)}`);
    return { status: 200, body: { ok: true, is_featured: next } };
  }

  // Free Fire, and a product with orders, are kept: turn the product off instead.
  function deleteProduct(code) {
    if (code === FREE_FIRE_PRODUCT) return { status: 400, body: { ok: false, error: 'Free Fire cannot be deleted. Turn it off instead.' } };
    const row = pgOne(`SELECT code, image_url FROM desk_products WHERE code = ${sqlString(code)}`);
    if (!row) return { status: 404, body: { ok: false, error: 'Product not found.' } };
    const used = pgOne(`SELECT COUNT(*) AS n FROM fulfillment_orders
      WHERE package_code IN (SELECT package_code FROM ff_packages WHERE product_code = ${sqlString(code)})`) || {};
    if (num(used.n) > 0) {
      return { status: 400, body: { ok: false, error: 'This product has orders. Turn it off instead of deleting it.' } };
    }
    pg(`DELETE FROM reseller_prices WHERE package_code IN (SELECT package_code FROM ff_packages WHERE product_code = ${sqlString(code)})`);
    pg(`DELETE FROM ff_packages WHERE product_code = ${sqlString(code)}`);
    pg(`DELETE FROM desk_products WHERE code = ${sqlString(code)}`);
    removeUploadedImage(row.image_url);
    return { status: 200, body: { ok: true } };
  }

  // ---------- product pictures ----------

  // PNG, JPEG or WebP, told apart by their first bytes (never by what the browser claims).
  function imageKind(bytes) {
    if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
    if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
    if (bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
    return '';
  }

  function removeUploadedImage(url) {
    const match = /^\/product-images\/(u-[a-z0-9-]{1,80}\.(?:png|jpg|webp))$/.exec(String(url || ''));
    if (!match) return;
    try { fs.unlinkSync(path.join(IMAGE_DIR, match[1])); } catch { /* already gone */ }
  }

  // Saves a picture sent as a data URL and makes it the product's picture.
  function saveProductImage(code, body) {
    const row = pgOne(`SELECT code, image_url FROM desk_products WHERE code = ${sqlString(code)}`);
    if (!row) return { status: 404, body: { ok: false, error: 'Product not found.' } };
    const match = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data || ''));
    if (!match) return { status: 400, body: { ok: false, error: 'Choose a PNG, JPG or WebP picture.' } };
    const bytes = Buffer.from(match[1], 'base64');
    if (bytes.length > IMAGE_MAX_BYTES) return { status: 400, body: { ok: false, error: 'The picture must be 2 MB or smaller.' } };
    const kind = imageKind(bytes);
    if (!kind) return { status: 400, body: { ok: false, error: 'Only PNG, JPG or WebP pictures.' } };
    fs.mkdirSync(IMAGE_DIR, { recursive: true });
    const slug = code.toLowerCase().replace(/_/g, '-').slice(0, 40);
    const file = `u-${slug}-${Date.now().toString(36)}.${kind}`;
    fs.writeFileSync(path.join(IMAGE_DIR, file), bytes);
    const url = `/product-images/${file}`;
    pg(`UPDATE desk_products SET image_url = ${sqlString(url)} WHERE code = ${sqlString(code)}`);
    removeUploadedImage(row.image_url);
    return { status: 200, body: { ok: true, image_url: url } };
  }

  // The file behind /product-images/<name>: uploads first, then pictures shipped with the desk.
  function productImageFile(name) {
    if (!/^[a-z0-9-]{1,90}\.(?:png|jpg|webp|svg)$/.test(name)) return null;
    if (!name.endsWith('.svg')) {
      const uploaded = path.join(IMAGE_DIR, name);
      if (fs.existsSync(uploaded)) return uploaded;
    }
    const shipped = path.join(__dirname, 'public', 'product-images', name);
    return fs.existsSync(shipped) ? shipped : null;
  }

  // ---------- routes ----------

  // Returns true when it answered the request.
  async function route(req, res, pathname, deps) {
    const { readToken, placeOrder, retryOrder, completeOrderById, cancelOrderById, clientIp } = deps;
    const json = async () => JSON.parse(await readBody(req) || '{}');
    const reply = (result) => sendJson(res, result.status, result.body);

    // Reseller API (API key + secret)
    if (pathname === '/api/reseller/v1/balance' || pathname === '/api/reseller/v1/packages' || pathname === '/api/reseller/v1/products'
      || (pathname.startsWith('/api/reseller/v1/order/') && req.method === 'GET')) {
      if (req.method !== 'GET') return false;
      const shop = shopForApi(req);
      if (!shop) { sendJson(res, 401, { ok: false, code: 'INVALID_API_KEY', error: 'Invalid API key' }); return true; }
      if (rateLimited(shop.id)) { sendJson(res, 429, { ok: false, code: 'RATE_LIMITED', error: 'Too many requests.' }); return true; }
      if (pathname === '/api/reseller/v1/balance') sendJson(res, 200, apiBalance(shop));
      else if (pathname === '/api/reseller/v1/packages') sendJson(res, 200, apiPackages(shop));
      else if (pathname === '/api/reseller/v1/products') sendJson(res, 200, apiProducts(shop));
      else {
        let orderId = '';
        try { orderId = decodeURIComponent(pathname.slice('/api/reseller/v1/order/'.length)); } catch { orderId = ''; }
        orderId = orderId.trim().slice(0, 80);
        if (!orderId) sendJson(res, 422, { ok: false, code: 'VALIDATION_ERROR', error: 'order_id is required' });
        else reply(apiOrderStatus(shop, orderId));
      }
      return true;
    }

    // Partner panel (cookie)
    if (pathname === '/user-api/login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (loginBlocked(ip)) { sendJson(res, 429, { ok: false, error: 'Too many tries. Wait 15 minutes.' }); return true; }
      const body = await json();
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      const shop = username ? pgOne(`SELECT id, password_hash, is_active FROM resellers
        WHERE lower(username) = lower(${sqlString(username)}) AND id <> ${homeShopId()} LIMIT 1`) : null;
      if (!shop || !password || !verifyPassword(password, shop.password_hash)) {
        noteLoginFail(ip);
        sendJson(res, 401, { ok: false, error: 'Wrong username or password.' });
        return true;
      }
      if (!on(shop.is_active)) { sendJson(res, 403, { ok: false, error: 'This account is suspended. Contact UniQbd.' }); return true; }
      sendJsonCookie(res, 200, { ok: true }, cookieHeader(req, partnerToken(shop), Math.floor(PARTNER_SESSION_MS / 1000)));
      return true;
    }

    if (pathname === '/user-api/logout' && req.method === 'POST') {
      sendJsonCookie(res, 200, { ok: true }, cookieHeader(req, '', 0));
      return true;
    }

    if (pathname.startsWith('/user-api/')) {
      const shop = partnerShop(req);
      if (!shop) { sendJson(res, 401, { ok: false, error: 'Please log in.' }); return true; }
      if (pathname === '/user-api/dashboard' && req.method === 'GET') {
        sendJson(res, 200, partnerDashboard(shop));
      } else if (pathname === '/user-api/webhook' && req.method === 'PUT') {
        const url = String((await json()).webhook_url || '').trim();
        reply(editShop(shop.id, { webhook_url: url }));
      } else if (pathname === '/user-api/test-webhook' && req.method === 'POST') {
        reply(await testPartnerWebhook(shop));
      } else if (pathname === '/user-api/telegram' && req.method === 'PUT') {
        reply(savePartnerTelegram(shop, await json()));
      } else if (pathname === '/user-api/test-telegram' && req.method === 'POST') {
        reply(await testPartnerTelegram(shop));
      } else if (pathname.startsWith('/user-api/topup')) {
        sendJson(res, 400, { ok: false, error: 'Online top-up is not on. Send money to UniQbd and the admin will add it to your wallet.' });
      } else {
        sendJson(res, 404, { ok: false });
      }
      return true;
    }

    // Supplier admin (desk admin token)
    if (pathname.startsWith('/super-api/')) {
      if (!readToken(req)) { sendJson(res, 401, { ok: false }); return true; }
      if (pathname === '/super-api/overview' && req.method === 'GET') {
        refundClosedOrders();
        sendJson(res, 200, overview());
        return true;
      }
      if (pathname === '/super-api/resellers' && req.method === 'POST') {
        reply(createShop(await json()));
        return true;
      }
      const shopMatch = pathname.match(/^\/super-api\/resellers\/(\d+)(?:\/(prices|wallet|regenerate-keys|test-order)|\/packages\/([^/]+)\/toggle)?$/);
      if (shopMatch) {
        const id = Number(shopMatch[1]);
        const action = shopMatch[2] || '';
        if (shopMatch[3]) {
          reply(togglePackage(id, decodeURIComponent(shopMatch[3])));
        } else if (!action && req.method === 'GET') {
          const detail = shopDetail(id);
          if (detail) sendJson(res, 200, detail);
          else sendJson(res, 404, { ok: false, error: 'Shop not found.' });
        } else if (!action && req.method === 'PUT') {
          reply(editShop(id, await json()));
        } else if (!action && req.method === 'DELETE') {
          reply(deleteShop(id));
        } else if (action === 'prices' && req.method === 'PUT') {
          reply(savePrices(id, await json()));
        } else if (action === 'wallet' && req.method === 'POST') {
          reply(adjustWallet(id, await json()));
        } else if (action === 'regenerate-keys' && req.method === 'POST') {
          reply(renewKeys(id));
        } else if (action === 'test-order' && req.method === 'POST') {
          const shop = shopById(id);
          if (!shop) { sendJson(res, 404, { ok: false, error: 'Shop not found.' }); return true; }
          const body = await json();
          reply(placeOrder(shop, { ...body, order_id: 'TEST-' + Date.now() }, clientIp(req)));
        } else {
          sendJson(res, 404, { ok: false });
        }
        return true;
      }
      if (pathname === '/super-api/products' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, products: adminProducts() });
        return true;
      }
      if (pathname === '/super-api/products' && req.method === 'POST') {
        reply(saveProduct(null, await json()));
        return true;
      }
      const productPackages = pathname.match(/^\/super-api\/products\/([A-Z0-9_]{2,40})\/packages$/);
      if (productPackages && req.method === 'POST') {
        reply(savePackage(productPackages[1], null, await json()));
        return true;
      }
      const packageMatch = pathname.match(/^\/super-api\/packages\/(\d+)$/);
      if (packageMatch && req.method === 'PUT') {
        reply(savePackage(null, Number(packageMatch[1]), await json()));
        return true;
      }
      if (packageMatch && req.method === 'DELETE') {
        reply(deletePackage(Number(packageMatch[1])));
        return true;
      }
      const productAction = pathname.match(/^\/super-api\/products\/([A-Z0-9_]{2,40})\/(move|feature|image)$/);
      if (productAction && req.method === 'POST') {
        if (productAction[2] === 'move') reply(moveProduct(productAction[1], String((await json()).to || '')));
        else if (productAction[2] === 'feature') reply(featureProduct(productAction[1]));
        else {
          let body = {};
          try { body = JSON.parse(await readBody(req, 3 * 1024 * 1024) || '{}'); } catch { body = {}; }
          reply(saveProductImage(productAction[1], body));
        }
        return true;
      }
      const productMatch = pathname.match(/^\/super-api\/products\/([A-Z0-9_]{2,40})$/);
      if (productMatch && req.method === 'PUT') {
        reply(saveProduct(productMatch[1], await json()));
        return true;
      }
      if (productMatch && req.method === 'DELETE') {
        reply(deleteProduct(productMatch[1]));
        return true;
      }
      const orderMatch = pathname.match(/^\/super-api\/orders\/(\d+)\/(complete|cancel|retry)$/);
      if (orderMatch && req.method === 'POST') {
        const id = Number(orderMatch[1]);
        if (orderMatch[2] === 'complete') {
          const body = await json();
          reply(completeOrderById(id, String(body.receipt_note || 'Delivered manually by admin')));
        } else if (orderMatch[2] === 'cancel') {
          reply(cancelOrderById(id, 'Cancelled by admin. The money went back to the wallet.'));
        } else {
          reply(retryOrder(id));
        }
        return true;
      }
      sendJson(res, 404, { ok: false });
      return true;
    }
    return false;
  }

  return {
    productImageFile,
    packageDelivery,
    FREE_FIRE_PRODUCT,
    REGION,
    ensureSchema,
    homeShopId,
    shopForApi,
    regionError,
    quote,
    takePayment,
    moveWallet,
    markCharged,
    refundOrder,
    refundClosedOrders,
    chargeAgain,
    sendWebhook,
    notifyShop,
    route,
  };
};
