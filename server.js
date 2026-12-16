require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const env = process.env;
const PORT = env.PORT || 3000;
// manual = buyer sends money to your phone number and you approve. stk = automatic (Till/Paybill).
const MANUAL = env.PAYMENT_MODE !== 'stk';
const DEMO = !MANUAL && env.DEMO_MODE === 'true';
const DATA = path.resolve(env.DATA_DIR || path.join(__dirname, 'data'));
const FILES = path.join(DATA, 'pdfs');
const DB_FILE = path.join(DATA, 'db.json');
const MPESA_BASE = env.MPESA_BASE_URL ||
  (env.MPESA_ENV === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke');

fs.mkdirSync(FILES, { recursive: true });
const db = fs.existsSync(DB_FILE)
  ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8'))
  : { products: [], orders: [] };
function save() {
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 2));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}

if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 10) {
  console.error('Set ADMIN_PASSWORD (at least 10 characters) in .env');
  process.exit(1);
}
if (MANUAL && !normalisePhone(env.PAY_NUMBER)) {
  console.error('Set PAY_NUMBER in .env to the Safaricom number that receives payments, e.g. 0712345678');
  process.exit(1);
}
if (!MANUAL && !DEMO) {
  const missing = ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY', 'BASE_URL', 'CALLBACK_SECRET']
    .filter((k) => !env[k]);
  if (missing.length) {
    console.error('Missing in .env: ' + missing.join(', ') + ' (or set DEMO_MODE=true to try it without M-Pesa)');
    process.exit(1);
  }
}

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

// ---------- helpers ----------
const hits = new Map();
function tooMany(key, max, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  list.push(now);
  hits.set(key, list);
  return list.length > max;
}

function normalisePhone(input) {
  let p = String(input || '').replace(/[\s+-]/g, '');
  if (p.startsWith('0')) p = '254' + p.slice(1);
  return /^254[17]\d{8}$/.test(p) ? p : null;
}

async function mpesa(endpoint, body) {
  const auth = Buffer.from(`${env.MPESA_CONSUMER_KEY}:${env.MPESA_CONSUMER_SECRET}`).toString('base64');
  const tokenRes = await fetch(`${MPESA_BASE}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${auth}` },
    signal: AbortSignal.timeout(20000),
  });
  if (!tokenRes.ok) throw new Error('M-Pesa login failed: ' + tokenRes.status);
  const { access_token } = await tokenRes.json();
  const res = await fetch(MPESA_BASE + endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  return res.json();
}

function credentials() {
  // Daraja expects the time in Kenya (UTC+3) as YYYYMMDDHHmmss
  const Timestamp = new Date(Date.now() + 3 * 3600e3).toISOString().replace(/\D/g, '').slice(0, 14);
  const Password = Buffer.from(env.MPESA_SHORTCODE + env.MPESA_PASSKEY + Timestamp).toString('base64');
  return { BusinessShortCode: env.MPESA_SHORTCODE, Password, Timestamp };
}

function markPaid(order) {
  if (order.status === 'paid') return;
  order.status = 'paid';
  order.token = crypto.randomBytes(24).toString('hex');
  order.paidAt = Date.now();
  order.downloads = 0;
  save();
}

// Ask Safaricom directly. An order is never unlocked on the callback's word alone.
async function confirm(order) {
  if (MANUAL || order.status !== 'pending') return; // manual orders wait for your approval
  if (DEMO) {
    if (Date.now() - order.createdAt > 3000) markPaid(order);
    return;
  }
  if (Date.now() - (order.checkedAt || 0) < 8000) return;
  order.checkedAt = Date.now();
  try {
    const r = await mpesa('/mpesa/stkpushquery/v1/query', { ...credentials(), CheckoutRequestID: order.checkoutId });
    if (r.ResultCode === undefined) return; // still processing
    const code = String(r.ResultCode);
    if (code === '0') markPaid(order);
    else if (code !== '4999') {
      order.status = 'failed';
      order.reason = r.ResultDesc || 'Payment not completed';
      save();
    }
  } catch (e) {
    console.error('Status check failed:', e.message);
  }
}

// ---------- shop ----------
app.get('/api/config', (req, res) => res.json({
  demo: DEMO, manual: MANUAL, whatsapp: env.SUPPORT_WHATSAPP || '',
  payNumber: MANUAL ? env.PAY_NUMBER : '', payName: MANUAL ? env.PAY_NAME || '' : '',
}));

app.get('/api/products', (req, res) => {
  res.json(db.products.filter((p) => !p.hidden)
    .map(({ id, title, description, price }) => ({ id, title, description, price })));
});

app.post('/api/pay', async (req, res) => {
  const product = db.products.find((p) => p.id === req.body.productId && !p.hidden);
  const phone = normalisePhone(req.body.phone);
  if (!product) return res.status(404).json({ error: 'That guide is no longer available.' });
  if (!phone) return res.status(400).json({ error: 'Enter a Safaricom number like 0712 345 678.' });
  const code = String(req.body.code || '').replace(/\s/g, '').toUpperCase();
  if (MANUAL) {
    if (!/^[A-Z0-9]{10}$/.test(code)) return res.status(400).json({ error: 'Enter the 10-character code from your M-Pesa message.' });
    if (db.orders.some((o) => o.receipt === code && o.status !== 'failed')) {
      return res.status(409).json({ error: 'That M-Pesa code has already been used. Contact us if this is a mistake.' });
    }
  }
  if (tooMany('ip:' + req.ip, 6, 600e3) || tooMany('ph:' + phone, 3, 600e3)) {
    return res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
  }
  const order = {
    id: crypto.randomBytes(16).toString('hex'),
    productId: product.id, title: product.title, amount: product.price,
    phone, status: 'pending', createdAt: Date.now(),
  };
  if (MANUAL) order.receipt = code;
  else if (!DEMO) {
    try {
      const till = env.MPESA_TYPE === 'till';
      const r = await mpesa('/mpesa/stkpush/v1/processrequest', {
        ...credentials(),
        TransactionType: till ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
        Amount: product.price,
        PartyA: phone,
        PartyB: till ? env.MPESA_TILL_NUMBER : env.MPESA_SHORTCODE,
        PhoneNumber: phone,
        CallBackURL: `${env.BASE_URL.replace(/\/$/, '')}/api/callback/${env.CALLBACK_SECRET}`,
        AccountReference: 'ForexArena',
        TransactionDesc: 'PDF guide',
      });
      if (String(r.ResponseCode) !== '0') throw new Error(r.errorMessage || r.ResponseDescription || 'Rejected');
      order.checkoutId = r.CheckoutRequestID;
    } catch (e) {
      console.error('STK push failed:', e.message);
      return res.status(502).json({ error: 'Could not reach M-Pesa. Please try again.' });
    }
  }
  db.orders.push(order);
  save();
  res.json({ orderId: order.id });
});

app.get('/api/orders/:id', async (req, res) => {
  const order = db.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  await confirm(order);
  res.json({
    status: order.status,
    reason: order.reason,
    receipt: order.receipt,
    download: order.status === 'paid' ? `/download/${order.token}` : undefined,
  });
});

app.post('/api/callback/:secret', async (req, res) => {
  if (req.params.secret !== env.CALLBACK_SECRET) return res.sendStatus(404);
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  const cb = req.body?.Body?.stkCallback;
  const order = cb && db.orders.find((o) => o.checkoutId === cb.CheckoutRequestID);
  if (!order) return;
  const item = cb.CallbackMetadata?.Item?.find((i) => i.Name === 'MpesaReceiptNumber');
  if (item) { order.receipt = String(item.Value); save(); }
  order.checkedAt = 0;
  await confirm(order);
});

app.get('/download/:token', (req, res) => {
  const order = db.orders.find((o) => o.token === req.params.token && o.status === 'paid');
  const product = order && db.products.find((p) => p.id === order.productId);
  if (!product) return res.status(404).send('Download link not found.');
  if (order.downloads >= 5 || Date.now() - order.paidAt > 7 * 864e5) {
    return res.status(410).send('This link has expired. Contact Forex Arena with your M-Pesa message.');
  }
  order.downloads += 1;
  save();
  const name = product.title.replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'guide';
  res.download(path.join(FILES, product.file), name + '.pdf');
});

// ---------- admin ----------
function admin(req, res, next) {
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();
  const key = 'admin:' + req.ip;
  const recent = (hits.get(key) || []).filter((t) => Date.now() - t < 900e3);
  if (recent.length >= 10) return res.status(429).json({ error: 'Locked for 15 minutes.' });
  if (!crypto.timingSafeEqual(hash(req.get('x-admin-password') || ''), hash(env.ADMIN_PASSWORD))) {
    hits.set(key, [...recent, Date.now()]);
    return res.status(401).json({ error: 'Wrong password' });
  }
  next();
}

const upload = multer({ dest: FILES, limits: { fileSize: 25 * 1024 * 1024 } });

app.get('/api/admin/data', admin, (req, res) => {
  res.json({ products: db.products.filter((p) => !p.hidden), orders: db.orders.slice(-200).reverse() });
});

app.post('/api/admin/products', admin, upload.single('pdf'), (req, res) => {
  const { title = '', description = '' } = req.body;
  const price = Number(req.body.price);
  const reject = (error) => {
    if (req.file) fs.unlinkSync(req.file.path);
    res.status(400).json({ error });
  };
  if (!req.file) return reject('Choose a PDF file.');
  const head = Buffer.alloc(5);
  const fd = fs.openSync(req.file.path, 'r');
  fs.readSync(fd, head, 0, 5, 0);
  fs.closeSync(fd);
  if (head.toString() !== '%PDF-') return reject('That file is not a PDF.');
  if (!title.trim()) return reject('Add a title.');
  if (!Number.isInteger(price) || price < 1) return reject('Price must be a whole number of shillings.');
  db.products.push({
    id: crypto.randomBytes(8).toString('hex'),
    title: title.trim().slice(0, 100),
    description: description.trim().slice(0, 500),
    price, file: req.file.filename,
  });
  save();
  res.json({ ok: true });
});

// Hidden rather than erased, so people who already paid can still download.
app.delete('/api/admin/products/:id', admin, (req, res) => {
  const p = db.products.find((x) => x.id === req.params.id);
  if (p) { p.hidden = true; save(); }
  res.json({ ok: true });
});

app.post('/api/admin/orders/:id/reject', admin, (req, res) => {
  const order = db.orders.find((o) => o.id === req.params.id);
  if (order && order.status === 'pending') {
    order.status = 'failed';
    order.reason = 'We could not find that payment';
    save();
  }
  res.json({ ok: true });
});

// For a customer who paid but whose link was lost: check their M-Pesa message first.
app.post('/api/admin/orders/:id/unlock', admin, (req, res) => {
  const order = db.orders.find((o) => o.id === req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found' });
  if (order.status === 'paid') { order.paidAt = Date.now(); order.downloads = 0; save(); }
  else markPaid(order);
  res.json({ link: `/download/${order.token}` });
});

app.use((err, req, res, next) => {
  console.error(err.message);
  res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'PDF must be under 25 MB.' : 'Request failed.' });
});

app.listen(PORT, () => console.log(`Forex Arena on http://localhost:${PORT}${DEMO ? '  (DEMO MODE: no real payments)' : ''}`));
