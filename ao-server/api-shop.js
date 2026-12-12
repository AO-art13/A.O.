// ─────────────────────────────────────────────────────────────
//  Online-Shop: Produkte, Warenkorb, Wunschliste, Bestellungen,
//  Zahlung per PayPal (serverseitig geprueft) und SEPA-Ueberweisung.
//  Sicherheitsgrundsaetze:
//   • Preise/Summen werden NUR auf dem Server berechnet (Cent, ganze Zahlen)
//   • Lagerbestand wird atomar reserviert (kein Ueberverkauf)
//   • PayPal-Zahlung wird beim PayPal-Server abgefragt und gegen Betrag/Waehrung geprueft
//   • Produkte/Bestellverwaltung nur fuer den Owner
//   • Es werden keine Kartendaten oder Passwoerter gespeichert
//  Einstellungen (Umgebungsvariablen auf Render):
//   PAYPAL_CLIENT_ID, PAYPAL_SECRET, PAYPAL_ENV (sandbox|live)
//   SHOP_IBAN, SHOP_BIC, SHOP_HOLDER, SHOP_BANK
//   SHOP_SHIPPING_CENTS (Standard 490), SHOP_FREE_FROM_CENTS (Standard 5000)
// ─────────────────────────────────────────────────────────────
import { now, newId, fail, str, bool, oneOf, intParam, rateLimit } from './core.js';
import { searchRegex, ageOf, ADULT_AGE } from './model.js';
import { isOwner } from './api-admin.js';

export const SHOP_CATEGORIES = ['veil', 'abaya', 'jilbab', 'clothing', 'beauty', 'books', 'home', 'other'];
const COUNTRIES = ['DE', 'AT', 'CH', 'NL', 'BE', 'LU', 'FR', 'IT', 'ES', 'PL', 'DK', 'SE'];
const MAX_QTY = 20;
const PAYPAL_HOLD_MS = 60 * 60 * 1000;          // unbezahlte PayPal-Bestellung: 1 Stunde
const SEPA_HOLD_MS = 3 * 24 * 60 * 60 * 1000;   // Ueberweisung: 3 Tage
const env = (k, d = '') => String(process.env[k] || d).trim();
const cfg = () => ({
  paypalId: env('PAYPAL_CLIENT_ID'), paypalSecret: env('PAYPAL_SECRET'), paypalEnv: env('PAYPAL_ENV', 'sandbox') === 'live' ? 'live' : 'sandbox',
  iban: env('SHOP_IBAN').replace(/\s+/g, ''), bic: env('SHOP_BIC'), holder: env('SHOP_HOLDER'), bank: env('SHOP_BANK'),
  shipping: intParam(env('SHOP_SHIPPING_CENTS', '490'), { min: 0, max: 100000, fallback: 490 }),
  freeFrom: intParam(env('SHOP_FREE_FROM_CENTS', '5000'), { min: 0, max: 10000000, fallback: 5000 })
});
const paypalBase = (c) => (c.paypalEnv === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');
const eur = (cents) => (cents / 100).toFixed(2);

const productOut = (p, withStock = true) => ({
  id: p._id, title: p.title, description: p.description || '', priceCents: p.priceCents, category: p.category,
  stock: withStock ? p.stock : undefined, inStock: p.stock > 0, active: p.active !== false,
  material: p.material || '', manufacturer: p.manufacturer || '',
  images: (p.images || []).map((i) => i.url), video: p.video ? p.video.url : null,
  meta: withStock ? { images: p.images || [], video: p.video || null } : undefined, sold: p.sold || 0, orders: p.orders ?? p.sold ?? 0, ratingAvg: p.ratingAvg || 0, ratingCount: p.ratingCount || 0, createdAt: p.createdAt
});

function ownerOnly(ctx) { if (!isOwner(ctx.user)) fail(403, 'Nur der Shop-Betreiber darf das.'); }

function cleanMedia(storage, m) {
  storage.assertOwnMedia(m);
  return { url: m.url, publicId: m.publicId, resourceType: m.resourceType || (m.mediaType === 'video' ? 'video' : 'image') };
}

async function releaseStock(db, order) {
  for (const it of order.items) await db.collection('products').updateOne({ _id: it.productId }, { $inc: { stock: it.qty } });
}

// Abgelaufene, unbezahlte Bestellungen stornieren und Ware freigeben (hoechstens 1x pro Minute)
let lastSweep = 0;
async function sweep(db) {
  if (Date.now() - lastSweep < 60000) return;
  lastSweep = Date.now();
  const open = await db.collection('orders').find({ status: 'awaiting_payment', expiresAt: { $lt: now() } }).toArray();
  for (const o of open) {
    const res = await db.collection('orders').updateOne({ _id: o._id, status: 'awaiting_payment' }, { $set: { status: 'cancelled', cancelReason: 'Zahlungsfrist abgelaufen', updatedAt: now() } });
    if (res.modifiedCount) await releaseStock(db, o);
  }
}

async function paypalToken(c) {
  const r = await fetch(paypalBase(c) + '/v1/oauth2/token', {
    method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from(c.paypalId + ':' + c.paypalSecret).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  });
  if (!r.ok) fail(502, 'PayPal ist gerade nicht erreichbar. Bitte spaeter erneut versuchen.');
  return (await r.json()).access_token;
}

function validateAddress(a) {
  a = a || {};
  const email = str(a.email, { max: 120, min: 5, field: 'E-Mail' }).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) fail(400, 'Bitte eine gueltige E-Mail-Adresse angeben.');
  const country = oneOf(String(a.country || 'DE').toUpperCase(), COUNTRIES, null);
  if (!country) fail(400, 'In dieses Land liefern wir leider nicht.');
  const zip = str(a.zip, { max: 12, min: 3, field: 'PLZ' });
  if (!/^[A-Za-z0-9 -]{3,12}$/.test(zip)) fail(400, 'Bitte eine gueltige Postleitzahl angeben.');
  return {
    name: str(a.name, { max: 80, min: 2, field: 'Name' }), street: str(a.street, { max: 120, min: 3, field: 'Strasse und Hausnummer' }),
    zip, city: str(a.city, { max: 80, min: 2, field: 'Ort' }), country, email, phone: str(a.phone || '', { max: 30, field: 'Telefon' })
  };
}

async function loadCartItems(db, userId) {
  const cart = await db.collection('carts').findOne({ _id: userId });
  const items = [];
  for (const row of (cart && cart.items) || []) {
    const p = await db.collection('products').findOne({ _id: row.productId });
    if (p && p.active !== false) items.push({ p, qty: Math.min(row.qty, MAX_QTY) });
  }
  return items;
}

function totals(c, items) {
  const subtotal = items.reduce((s, x) => s + x.p.priceCents * x.qty, 0);
  const shipping = !items.length || subtotal >= c.freeFrom ? 0 : c.shipping;
  return { subtotalCents: subtotal, shippingCents: shipping, totalCents: subtotal + shipping };
}

const orderOut = (o, c) => ({
  id: o._id, number: o.number, status: o.status, method: o.method, items: o.items, subtotalCents: o.subtotalCents, shippingCents: o.shippingCents,
  totalCents: o.totalCents, address: o.address, createdAt: o.createdAt, paidAt: o.paidAt || null, expiresAt: o.expiresAt, tracking: o.tracking || '',
  cancelReason: o.cancelReason || '', withdrawal: o.withdrawal || null, paypalOrderId: o.paypalOrderId || null,
  bank: o.method === 'sepa' && o.status === 'awaiting_payment' && c ? { iban: c.iban, bic: c.bic, holder: c.holder, bank: c.bank, reference: o.number, amount: eur(o.totalCents) } : null
});

export function registerShopRoutes(r) {
  r.get('/api/shop/config', async () => {
    const c = cfg();
    return { currency: 'EUR', paypal: !!(c.paypalId && c.paypalSecret), paypalClientId: c.paypalId || null, paypalEnv: c.paypalEnv, sepa: !!(c.iban && c.holder), shipping: { flatCents: c.shipping, freeFromCents: c.freeFrom }, categories: SHOP_CATEGORIES, countries: COUNTRIES };
  });

  // ── Produkte ──
  r.get('/api/shop/products', async (ctx) => {
    const { db, query, user } = ctx;
    const q = {};
    const mine = isOwner(user) && query.all === '1';
    if (!mine) q.active = { $ne: false };
    if (query.category && SHOP_CATEGORIES.includes(query.category)) q.category = query.category;
    if (query.q) { const s = String(query.q).trim().slice(0, 60); if (s) q.title = searchRegex(s); }
    const sorts = { new: { createdAt: -1 }, 'price-asc': { priceCents: 1 }, 'price-desc': { priceCents: -1 }, popular: { sold: -1 } };
    const list = await db.collection('products').find(q).sort(sorts[query.sort] || sorts.new).limit(intParam(query.limit, { min: 1, max: 100, fallback: 60 })).toArray();
    return { products: list.map((p) => productOut(p, mine)) };
  });

  r.get('/api/shop/products/:id', async (ctx) => {
    const p = await ctx.db.collection('products').findOne({ _id: ctx.params.id });
    if (!p || (p.active === false && !isOwner(ctx.user))) fail(404, 'Produkt nicht gefunden.');
    return { product: productOut(p, isOwner(ctx.user)) };
  });

  // ── Bewertungen: nur wer das Produkt bezahlt/erhalten hat, einmal pro Person (kann angepasst werden) ──
  const REVIEWABLE = ['paid', 'shipped'];
  const hasBought = async (db, userId, productId) => {
    const orders = await db.collection('orders').find({ userId }).limit(200).toArray();
    return orders.some((o) => REVIEWABLE.includes(o.status) && (o.items || []).some((i) => i.productId === productId));
  };
  const refreshRating = async (db, productId) => {
    const all = await db.collection('productreviews').find({ productId }).toArray();
    const count = all.length;
    const avg = count ? Math.round((all.reduce((s, x) => s + x.rating, 0) / count) * 10) / 10 : 0;
    await db.collection('products').updateOne({ _id: productId }, { $set: { ratingAvg: avg, ratingCount: count } });
    return { avg, count };
  };

  r.get('/api/shop/products/:id/reviews', async (ctx) => {
    const { db, params, user } = ctx;
    const p = await db.collection('products').findOne({ _id: params.id });
    if (!p || (p.active === false && !isOwner(user))) fail(404, 'Produkt nicht gefunden.');
    const list = (await db.collection('productreviews').find({ productId: p._id }).sort({ createdAt: -1 }).limit(100).toArray());
    const users = list.length ? await db.collection('users').find({ _id: { $in: [...new Set(list.map((x) => x.userId))] } }).toArray() : [];
    const byId = new Map(users.map((u) => [u._id, u]));
    const out = list.map((x) => { const u = byId.get(x.userId); return { id: x._id, rating: x.rating, text: x.text, createdAt: x.createdAt, mine: !!user && x.userId === user._id, author: u ? { name: u.name, username: u.username, avatarUrl: u.avatarUrl || '' } : { name: 'Gelöscht', username: '', avatarUrl: '' } }; });
    const dist = [0, 0, 0, 0, 0, 0]; list.forEach((x) => { dist[x.rating]++; });
    return { reviews: out, avg: p.ratingAvg || 0, count: list.length, distribution: dist.slice(1), sold: p.sold || 0, orders: p.orders ?? p.sold ?? 0, canReview: user ? await hasBought(db, user._id, p._id) : false };
  });

  r.post('/api/shop/products/:id/reviews', async (ctx) => {
    const { db, params, user, body } = ctx;
    rateLimit('shoprev:' + user._id, 20, 3600000);
    const p = await db.collection('products').findOne({ _id: params.id });
    if (!p) fail(404, 'Produkt nicht gefunden.');
    if (!(await hasBought(db, user._id, p._id))) fail(403, 'Du kannst nur Produkte bewerten, die du bestellt und bezahlt hast.');
    const rating = Number(body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) fail(400, 'Bitte 1 bis 5 Sterne vergeben.');
    const text = str(body.text || '', { max: 1500, field: 'Bewertung' });
    const col = db.collection('productreviews');
    const ex = await col.findOne({ productId: p._id, userId: user._id });
    if (ex) await col.updateOne({ _id: ex._id }, { $set: { rating, text, updatedAt: now() } });
    else await col.insertOne({ _id: newId(), productId: p._id, userId: user._id, rating, text, createdAt: now() });
    return { ok: true, ...(await refreshRating(db, p._id)) };
  }, { auth: true });

  r.delete('/api/shop/products/:id/reviews/:rid', async (ctx) => {
    const { db, params, user } = ctx;
    const rv = await db.collection('productreviews').findOne({ _id: params.rid, productId: params.id });
    if (!rv) fail(404, 'Bewertung nicht gefunden.');
    if (rv.userId !== user._id && !isOwner(user)) fail(403, 'Keine Berechtigung.');
    await db.collection('productreviews').deleteOne({ _id: rv._id });
    return { ok: true, ...(await refreshRating(db, params.id)) };
  }, { auth: true });

  const readProduct = (ctx, current) => {
    const b = ctx.body, s = ctx.storage, out = {};
    if (!current || b.title !== undefined) out.title = str(b.title, { max: 120, min: 2, field: 'Titel' });
    if (!current || b.description !== undefined) out.description = str(b.description || '', { max: 4000, field: 'Beschreibung' });
    if (!current || b.priceCents !== undefined) {
      const price = Number(b.priceCents);
      if (!Number.isInteger(price) || price < 1 || price > 10000000) fail(400, 'Bitte einen gueltigen Preis angeben (mindestens 0,01 €).');
      out.priceCents = price;
    }
    if (!current || b.stock !== undefined) {
      const stock = Number(b.stock);
      if (!Number.isInteger(stock) || stock < 0 || stock > 100000) fail(400, 'Bitte eine gueltige Stueckzahl angeben.');
      out.stock = stock;
    }
    if (b.material !== undefined) out.material = str(b.material || '', { max: 300, field: 'Material' });
    if (b.manufacturer !== undefined) out.manufacturer = str(b.manufacturer || '', { max: 400, field: 'Hersteller' });
    if (!current || b.category !== undefined) out.category = oneOf(b.category, SHOP_CATEGORIES, 'other');
    if (b.active !== undefined) out.active = bool(b.active, true);
    if (b.images !== undefined) {
      if (!Array.isArray(b.images) || b.images.length > 8) fail(400, 'Maximal 8 Bilder.');
      out.images = b.images.map((m) => cleanMedia(s, m));
    }
    if (b.video !== undefined) out.video = b.video ? cleanMedia(s, b.video) : null;
    return out;
  };

  r.post('/api/shop/products', async (ctx) => {
    ownerOnly(ctx);
    const f = readProduct(ctx, null);
    const doc = { _id: newId(), sellerId: ctx.user._id, active: true, images: [], video: null, sold: 0, createdAt: now(), updatedAt: now(), ...f };
    await ctx.db.collection('products').insertOne(doc);
    return { product: productOut(doc, true) };
  }, { auth: true });

  r.patch('/api/shop/products/:id', async (ctx) => {
    ownerOnly(ctx);
    const p = await ctx.db.collection('products').findOne({ _id: ctx.params.id });
    if (!p) fail(404, 'Produkt nicht gefunden.');
    const f = readProduct(ctx, p);
    const removed = [];
    if (f.images) for (const old of p.images || []) if (!f.images.some((n) => n.publicId === old.publicId)) removed.push(old);
    if (f.video !== undefined && p.video && (!f.video || f.video.publicId !== p.video.publicId)) removed.push(p.video);
    await ctx.db.collection('products').updateOne({ _id: p._id }, { $set: { ...f, updatedAt: now() } });
    for (const m of removed) { try { await ctx.storage.destroy(m.publicId, m.resourceType); } catch { /* egal */ } }
    return { product: productOut({ ...p, ...f }, true) };
  }, { auth: true });

  r.delete('/api/shop/products/:id', async (ctx) => {
    ownerOnly(ctx);
    const p = await ctx.db.collection('products').findOne({ _id: ctx.params.id });
    if (!p) fail(404, 'Produkt nicht gefunden.');
    for (const m of [...(p.images || []), ...(p.video ? [p.video] : [])]) { try { await ctx.storage.destroy(m.publicId, m.resourceType); } catch { /* egal */ } }
    await ctx.db.collection('products').deleteOne({ _id: p._id });
    await ctx.db.collection('carts').updateMany({}, { $pull: { items: { productId: p._id } } });
    return { ok: true };
  }, { auth: true });

  // ── Warenkorb ──
  const cartOut = async (db, userId) => {
    const c = cfg(); const items = await loadCartItems(db, userId);
    return { items: items.map(({ p, qty }) => ({ ...productOut(p, false), qty: Math.min(qty, p.stock), wanted: qty, available: p.stock })), ...totals(c, items.map((x) => ({ p: x.p, qty: Math.min(x.qty, x.p.stock) }))) };
  };
  r.get('/api/shop/cart', async (ctx) => cartOut(ctx.db, ctx.user._id), { auth: true });

  r.put('/api/shop/cart/items', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('cart:' + user._id, 300, 3600000);
    const p = await db.collection('products').findOne({ _id: String(body.productId || '') });
    if (!p || p.active === false) fail(404, 'Produkt nicht gefunden.');
    const qty = intParam(body.qty, { min: 0, max: MAX_QTY, fallback: 1 });
    const cart = (await db.collection('carts').findOne({ _id: user._id })) || { _id: user._id, items: [] };
    const items = cart.items.filter((i) => i.productId !== p._id);
    if (qty > 0) items.push({ productId: p._id, qty });
    await db.collection('carts').updateOne({ _id: user._id }, { $set: { items: items.slice(0, 50), updatedAt: now() } }, { upsert: true });
    return cartOut(db, user._id);
  }, { auth: true });

  r.delete('/api/shop/cart', async (ctx) => { await ctx.db.collection('carts').updateOne({ _id: ctx.user._id }, { $set: { items: [] } }, { upsert: true }); return { ok: true }; }, { auth: true });

  // ── Wunschliste ──
  r.get('/api/shop/wishlist', async (ctx) => {
    const w = await ctx.db.collection('wishlists').findOne({ _id: ctx.user._id });
    const ids = (w && w.ids) || [];
    const list = ids.length ? await ctx.db.collection('products').find({ _id: { $in: ids }, active: { $ne: false } }).toArray() : [];
    return { ids, products: list.map((p) => productOut(p, false)) };
  }, { auth: true });

  r.post('/api/shop/wishlist/:id', async (ctx) => {
    const { db, user, params } = ctx;
    if (!(await db.collection('products').findOne({ _id: params.id }, { projection: { _id: 1 } }))) fail(404, 'Produkt nicht gefunden.');
    const w = (await db.collection('wishlists').findOne({ _id: user._id })) || { ids: [] };
    const ids = [params.id, ...w.ids.filter((i) => i !== params.id)].slice(0, 200);
    await db.collection('wishlists').updateOne({ _id: user._id }, { $set: { ids } }, { upsert: true });
    return { ids };
  }, { auth: true });

  r.delete('/api/shop/wishlist/:id', async (ctx) => {
    const w = (await ctx.db.collection('wishlists').findOne({ _id: ctx.user._id })) || { ids: [] };
    const ids = w.ids.filter((i) => i !== ctx.params.id);
    await ctx.db.collection('wishlists').updateOne({ _id: ctx.user._id }, { $set: { ids } }, { upsert: true });
    return { ids };
  }, { auth: true });

  // ── Bestellung aufgeben: Preise & Bestand werden hier neu berechnet/reserviert ──
  r.post('/api/shop/orders', async (ctx) => {
    const { db, user, body } = ctx;
    rateLimit('order:' + user._id, 15, 3600000);
    const _age = ageOf(user);
    if (_age != null && _age < ADULT_AGE) fail(403, 'Diese Bestellung ist für dein Konto nicht möglich. Details stehen in den Nutzungsbedingungen.', { code: 'SHOP_ADULT' });
    await sweep(db);
    const c = cfg();
    const method = oneOf(body.method, ['paypal', 'sepa'], null);
    if (!method) fail(400, 'Bitte eine Zahlungsart waehlen.');
    if (method === 'paypal' && !(c.paypalId && c.paypalSecret)) fail(503, 'PayPal ist noch nicht eingerichtet.');
    if (method === 'sepa' && !(c.iban && c.holder)) fail(503, 'Ueberweisung ist noch nicht eingerichtet.');
    if (body.acceptTerms !== true) fail(400, 'Bitte AGB und Widerrufsbelehrung bestaetigen.');
    const address = validateAddress(body.address);
    const items = await loadCartItems(db, user._id);
    if (!items.length) fail(400, 'Dein Warenkorb ist leer.');

    // Bestand atomar reservieren; bei Fehlschlag alles zurueckgeben
    const reserved = [];
    for (const { p, qty } of items) {
      const hit = await db.collection('products').findOneAndUpdate({ _id: p._id, active: { $ne: false }, stock: { $gte: qty } }, { $inc: { stock: -qty } });
      if (!hit) {
        for (const x of reserved) await db.collection('products').updateOne({ _id: x.p._id }, { $inc: { stock: x.qty } });
        fail(409, `„${p.title}“ ist nicht mehr in der gewuenschten Menge verfuegbar.`);
      }
      reserved.push({ p, qty });
    }
    const tot = totals(c, items);
    const order = {
      _id: newId(), number: 'AO-' + newId().slice(-8).toUpperCase(), userId: user._id, method, status: 'awaiting_payment',
      items: items.map(({ p, qty }) => ({ productId: p._id, title: p.title, priceCents: p.priceCents, qty, image: (p.images && p.images[0] && p.images[0].url) || '' })),
      ...tot, currency: 'EUR', address, createdAt: now(), updatedAt: now(),
      expiresAt: new Date(Date.now() + (method === 'paypal' ? PAYPAL_HOLD_MS : SEPA_HOLD_MS)).toISOString()
    };
    try {
      if (method === 'paypal') {
        const token = await paypalToken(c);
        const resp = await fetch(paypalBase(c) + '/v2/checkout/orders', {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', 'PayPal-Request-Id': order._id },
          body: JSON.stringify({ intent: 'CAPTURE', purchase_units: [{ custom_id: order._id, invoice_id: order.number, description: 'A.O. Shop ' + order.number, amount: { currency_code: 'EUR', value: eur(order.totalCents) } }], application_context: { shipping_preference: 'NO_SHIPPING' } })
        });
        if (!resp.ok) fail(502, 'PayPal konnte die Zahlung nicht vorbereiten.');
        order.paypalOrderId = (await resp.json()).id;
      }
      await db.collection('orders').insertOne(order);
    } catch (e) {
      for (const x of reserved) await db.collection('products').updateOne({ _id: x.p._id }, { $inc: { stock: x.qty } });
      throw e;
    }
    await db.collection('carts').updateOne({ _id: user._id }, { $set: { items: [] } }, { upsert: true });
    return { order: orderOut(order, c) };
  }, { auth: true });

  // PayPal-Zahlung abschliessen: Zahlung beim PayPal-Server pruefen, nicht dem Browser glauben
  r.post('/api/shop/orders/:id/paypal-capture', async (ctx) => {
    const { db, user, params } = ctx;
    rateLimit('capture:' + user._id, 30, 3600000);
    const c = cfg();
    const o = await db.collection('orders').findOne({ _id: params.id, userId: user._id, method: 'paypal' });
    if (!o) fail(404, 'Bestellung nicht gefunden.');
    if (o.status === 'paid') return { order: orderOut(o, c) };
    if (o.status !== 'awaiting_payment') fail(409, 'Diese Bestellung kann nicht mehr bezahlt werden.');
    const token = await paypalToken(c);
    const resp = await fetch(`${paypalBase(c)}/v2/checkout/orders/${encodeURIComponent(o.paypalOrderId)}/capture`, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' } });
    let data = await resp.json().catch(() => ({}));
    if (!resp.ok && data.name === 'UNPROCESSABLE_ENTITY' && JSON.stringify(data).includes('ORDER_ALREADY_CAPTURED')) {
      data = await (await fetch(`${paypalBase(c)}/v2/checkout/orders/${encodeURIComponent(o.paypalOrderId)}`, { headers: { Authorization: 'Bearer ' + token } })).json().catch(() => ({}));
    } else if (!resp.ok) fail(402, 'Die PayPal-Zahlung wurde nicht abgeschlossen.');
    const unit = (data.purchase_units || [])[0] || {};
    const cap = ((unit.payments || {}).captures || [])[0] || {};
    const okAmount = cap.amount && cap.amount.currency_code === 'EUR' && cap.amount.value === eur(o.totalCents);
    if (data.status !== 'COMPLETED' || cap.status !== 'COMPLETED' || !okAmount || unit.custom_id !== o._id) fail(402, 'Die Zahlung konnte nicht bestaetigt werden.');
    const res = await db.collection('orders').updateOne({ _id: o._id, status: 'awaiting_payment' }, { $set: { status: 'paid', paidAt: now(), paypalCaptureId: cap.id, updatedAt: now() } });
    if (res.modifiedCount) for (const it of o.items) await db.collection('products').updateOne({ _id: it.productId }, { $inc: { sold: it.qty, orders: 1 } });
    return { order: orderOut(await db.collection('orders').findOne({ _id: o._id }), c) };
  }, { auth: true });

  r.get('/api/shop/orders', async (ctx) => {
    await sweep(ctx.db);
    const list = await ctx.db.collection('orders').find({ userId: ctx.user._id }).sort({ createdAt: -1 }).limit(50).toArray();
    return { orders: list.map((o) => orderOut(o, cfg())) };
  }, { auth: true });

  r.get('/api/shop/orders/:id', async (ctx) => {
    const o = await ctx.db.collection('orders').findOne({ _id: ctx.params.id });
    if (!o || (o.userId !== ctx.user._id && !isOwner(ctx.user))) fail(404, 'Bestellung nicht gefunden.');
    return { order: orderOut(o, cfg()) };
  }, { auth: true });

  r.post('/api/shop/orders/:id/cancel', async (ctx) => {
    const o = await ctx.db.collection('orders').findOne({ _id: ctx.params.id, userId: ctx.user._id });
    if (!o) fail(404, 'Bestellung nicht gefunden.');
    const res = await ctx.db.collection('orders').updateOne({ _id: o._id, status: 'awaiting_payment' }, { $set: { status: 'cancelled', cancelReason: 'Vom Kunden storniert', updatedAt: now() } });
    if (!res.modifiedCount) fail(409, 'Nur unbezahlte Bestellungen koennen storniert werden.');
    await releaseStock(ctx.db, o);
    return { ok: true };
  }, { auth: true });

  // ── Widerrufsbutton (Pflicht seit 19.06.2026): ohne Anmeldung moeglich, Eingangsbestaetigung mit Zeitstempel ──
  r.post('/api/shop/withdraw', async (ctx) => {
    const { db, body, ip } = ctx;
    rateLimit('withdraw:' + ip, 10, 3600000);
    const number = str(body.number, { max: 20, min: 4, field: 'Bestellnummer' }).toUpperCase();
    const email = str(body.email, { max: 120, min: 5, field: 'E-Mail' }).toLowerCase();
    const name = str(body.name, { max: 80, min: 2, field: 'Name' });
    const o = await db.collection('orders').findOne({ number });
    if (!o || o.address.email.toLowerCase() !== email) fail(404, 'Zu diesen Angaben wurde keine Bestellung gefunden.');
    const at = now();
    if (!o.withdrawal) await db.collection('orders').updateOne({ _id: o._id }, { $set: { withdrawal: { at, name }, updatedAt: at } });
    return { received: true, number: o.number, receivedAt: (o.withdrawal && o.withdrawal.at) || at };
  });

  // ── Owner: alle Bestellungen verwalten ──
  r.get('/api/shop/admin/orders', async (ctx) => {
    ownerOnly(ctx); await sweep(ctx.db);
    const q = ctx.query.status ? { status: String(ctx.query.status) } : {};
    const list = await ctx.db.collection('orders').find(q).sort({ createdAt: -1 }).limit(100).toArray();
    return { orders: list.map((o) => ({ ...orderOut(o, null), userId: o.userId })) };
  }, { auth: true });

  r.patch('/api/shop/admin/orders/:id', async (ctx) => {
    ownerOnly(ctx); const { db, params, body } = ctx;
    const o = await db.collection('orders').findOne({ _id: params.id });
    if (!o) fail(404, 'Bestellung nicht gefunden.');
    const status = oneOf(body.status, ['paid', 'shipped', 'cancelled', 'refunded'], null);
    const set = { updatedAt: now() };
    if (body.tracking !== undefined) set.tracking = str(body.tracking, { max: 80, field: 'Sendungsnummer' });
    if (status) {
      const allowed = { awaiting_payment: ['paid', 'cancelled'], paid: ['shipped', 'refunded', 'cancelled'], shipped: ['refunded'], cancelled: [], refunded: [] }[o.status] || [];
      if (!allowed.includes(status)) fail(409, 'Dieser Statuswechsel ist nicht moeglich.');
      set.status = status;
      if (status === 'paid') { set.paidAt = now(); set.paidBy = 'owner'; }
      if (status === 'cancelled') set.cancelReason = 'Vom Shop storniert';
    }
    await db.collection('orders').updateOne({ _id: o._id }, { $set: set });
    if (set.status === 'paid') for (const it of o.items) await db.collection('products').updateOne({ _id: it.productId }, { $inc: { sold: it.qty, orders: 1 } });
    if (set.status === 'cancelled' || set.status === 'refunded') await releaseStock(db, o);
    return { order: orderOut(await db.collection('orders').findOne({ _id: o._id }), null) };
  }, { auth: true });
}
