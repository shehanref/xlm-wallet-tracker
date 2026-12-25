const express = require('express');
const cors = require('cors');
const axios = require('axios');
const path = require('path');
const fs = require('fs');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// ============= CONFIG =============
const HORIZON = 'https://horizon.stellar.org';
const FEE_ACCT = 'GBWUWAQ26NG72VHQAM73A2FF7KRJ4HXUDHW556D2UEUGAVPMWDRBJINQ';

// Campaign: Dec 24, 2026 11:00 CET → Dec 31, 2026 23:59 CET
// CET (winter) = UTC+1  →  11:00 CET = 10:00 UTC, 23:59 CET = 22:59 UTC
const CAMPAIGN_START = Date.UTC(2026, 11, 24, 10, 0, 0);
const CAMPAIGN_END   = Date.UTC(2026, 11, 31, 22, 59, 59);

const STABLES = ['USDC', 'PYUSD', 'USDT0', 'YUSDC'];
const USDC_ISSUER = 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN';
const EURC_ISSUER = 'GXXBQTQE4LAEGQQGD2QZ5JBSGEB4GX5DM4UG42JALVQZ4PQDLKFOY2IV';

// ============= STATE =============
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const CACHE_FILE = path.join(DATA_DIR, 'scan.json');
const PRICE_FILE = path.join(DATA_DIR, 'prices.json');

let scanState = {
  status: 'idle',   // idle | scanning | done | error | waiting
  startedAt: null,
  finishedAt: null,
  error: null,
  progress: { pages: 0, payments: 0, txOps: 0, total: 0 },
};

let scanData = null;
let priceData = { xlm: { prices: [], fetchedAt: 0 }, eurUsd: { rate: 1.08, t: 0 } };

function loadCache() {
  try {
    if (fs.existsSync(CACHE_FILE)) scanData = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (fs.existsSync(PRICE_FILE)) {
      const p = JSON.parse(fs.readFileSync(PRICE_FILE, 'utf8'));
      if (p.xlm) priceData.xlm = p.xlm;
      if (p.eurUsd) priceData.eurUsd = p.eurUsd;
    }
  } catch (e) { console.error('cache load err:', e.message); }
}
loadCache();

function saveCache() {
  try {
    if (scanData) fs.writeFileSync(CACHE_FILE, JSON.stringify(scanData));
    fs.writeFileSync(PRICE_FILE, JSON.stringify(priceData));
  } catch (e) { console.error('cache save err:', e.message); }
}

// ============= HELPERS =============
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchWithRetry(url, retries = 2) {
  for (let i = 0; i <= retries; i++) {
    try {
      return await axios.get(url, { timeout: 20000 });
    } catch (e) {
      if (i === retries) throw e;
      const isRateLimit = e.response?.status === 429;
      await sleep(isRateLimit ? 3000 * (i + 1) : 500 * (i + 1));
    }
  }
}

function assetInfo(type, code, issuer) {
  if (type === 'native' || !code) return { code: 'XLM', issuer: null };
  return { code: code.toUpperCase(), issuer: issuer || null };
}

// Find the swap op (path_payment_strict_send / strict_receive / legacy path_payment)
function extractSwap(ops) {
  const pathOps = ops.filter(op =>
    op.type === 'path_payment_strict_send' ||
    op.type === 'path_payment_strict_receive' ||
    op.type === 'path_payment'
  );
  if (pathOps.length === 0) return null;              // dust, not a swap
  if (pathOps.length > 1) return { isSwap: true, ambiguous: true };

  const op = pathOps[0];
  const src = assetInfo(op.source_asset_type, op.source_asset_code, op.source_asset_issuer);
  const dst = assetInfo(op.asset_type, op.asset_code, op.asset_issuer);

  return {
    isSwap: true,
    inAmount: parseFloat(op.source_amount || '0') || 0,
    inAssetCode: src.code,
    inAssetIssuer: src.issuer,
    outAmount: parseFloat(op.amount || '0') || 0,
    outAssetCode: dst.code,
    outAssetIssuer: dst.issuer,
  };
}

// ============= PRICES =============
async function fetchXlmPrices(from, to) {
  try {
    const fromSec = Math.floor(from / 1000);
    const toSec = Math.floor(to / 1000);
    const url = `https://api.coingecko.com/api/v3/coins/stellar/market_chart/range?vs_currency=usd&from=${fromSec}&to=${toSec}`;
    const res = await axios.get(url, { timeout: 25000 });
    const prices = res.data?.prices || [];
    if (prices.length > 0) {
      priceData.xlm = { prices, fetchedAt: Date.now() };
      saveCache();
    }
    return prices;
  } catch (e) {
    console.error('XLM price fetch failed:', e.message);
    try {
      const r = await axios.get(
        'https://api.coingecko.com/api/v3/simple/price?ids=stellar&vs_currencies=usd',
        { timeout: 10000 }
      );
      const p = r.data?.stellar?.usd || 0;
      if (p > 0) {
        const now = Date.now();
        priceData.xlm = { prices: [[now - 86400_000, p], [now, p]], fetchedAt: now };
        saveCache();
        return priceData.xlm.prices;
      }
    } catch (e2) { /* ignore */ }
    return priceData.xlm.prices || [];
  }
}

function getXlmPriceAt(ts, prices) {
  if (!prices || prices.length === 0) return 0.4;
  let lo = 0, hi = prices.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (prices[mid][0] < ts) lo = mid + 1;
    else hi = mid;
  }
  let best = prices[lo];
  if (lo > 0) {
    const dPrev = Math.abs(prices[lo - 1][0] - ts);
    const dCurr = Math.abs(prices[lo][0] - ts);
    if (dPrev < dCurr) best = prices[lo - 1];
  }
  return best[1] || 0.4;
}

async function getEurUsd() {
  if (priceData.eurUsd.t + 3600_000 > Date.now()) return priceData.eurUsd.rate;
  try {
    const r = await axios.get('https://api.exchangerate.host/latest?base=EUR&symbols=USD', { timeout: 8000 });
    const rate = r.data?.rates?.USD;
    if (rate) {
      priceData.eurUsd = { rate, t: Date.now() };
      saveCache();
      return rate;
    }
  } catch (e) { /* ignore */ }
  return priceData.eurUsd.rate;
}

function usdValue(amount, code, issuer, ts, xlmPrices, eurRate) {
  if (!amount || amount <= 0) return 0;
  const upper = (code || 'XLM').toUpperCase();
  if (upper === 'XLM') return amount * getXlmPriceAt(ts, xlmPrices);
  if (STABLES.includes(upper)) return amount;
  if (upper === 'EURC') return amount * eurRate;
  return null;   // unknown asset
}

// ============= SCAN =============
async function scanCampaign() {
  if (scanState.status === 'scanning') return;

  const now = Date.now();
  if (now < CAMPAIGN_START) {
    scanState = {
      status: 'waiting', startedAt: null, finishedAt: null,
      error: 'Campaign has not started yet',
      progress: { pages: 0, payments: 0, txOps: 0, total: 0 },
    };
    return;
  }

  scanState = {
    status: 'scanning', startedAt: now, finishedAt: null, error: null,
    progress: { pages: 0, payments: 0, txOps: 0, total: 0 },
  };

  try {
    // 1. XLM price history (cached 1h)
    const priceEnd = Math.min(now, CAMPAIGN_END) + 86400_000;
    if (!priceData.xlm.prices.length || priceData.xlm.fetchedAt < now - 3600_000) {
      await fetchXlmPrices(CAMPAIGN_START - 86400_000, priceEnd);
    }
    const xlmPrices = priceData.xlm.prices;
    const eurRate = await getEurUsd();

    const txOpsCache = { ...(scanData?.txOpsCache || {}) };

    // 2. Paginate fee-account payments backward to campaign start
    const payments = [];
    const seenIds = new Set();
    let url = `${HORIZON}/accounts/${FEE_ACCT}/payments?order=desc&limit=200`;
    let pageCount = 0, done = false;

    while (!done && pageCount < 200) {
      pageCount++;
      scanState.progress.pages = pageCount;

      const res = await fetchWithRetry(url);
      const records = res.data?._embedded?.records || [];
      if (!records.length) break;

      for (const r of records) {
        const ts = new Date(r.created_at).getTime();
        if (isNaN(ts)) continue;
        if (ts < CAMPAIGN_START) { done = true; break; }
        if (ts > CAMPAIGN_END) continue;
        if (r.type !== 'payment') continue;
        if (r.to !== FEE_ACCT) continue;
        if (seenIds.has(r.id)) continue;
        seenIds.add(r.id);
        payments.push(r);
      }

      scanState.progress.payments = payments.length;
      const next = res.data?._links?.next?.href;
      if (!next) break;
      url = next;
      await sleep(100);
    }

    // 3. Fetch tx operations for unique hashes (cached)
    const txHashes = [...new Set(payments.map(p => p.transaction_hash).filter(Boolean))];
    const missing = txHashes.filter(h => !txOpsCache[h]);
    scanState.progress.total = missing.length;
    scanState.progress.txOps = 0;

    const CONCURRENCY = 6;
    for (let i = 0; i < missing.length; i += CONCURRENCY) {
      const batch = missing.slice(i, i + CONCURRENCY);
      await Promise.all(batch.map(async h => {
        try {
          const res = await fetchWithRetry(`${HORIZON}/transactions/${h}/operations?limit=200`);
          const ops = res.data?._embedded?.records || [];
          txOpsCache[h] = extractSwap(ops) || { isSwap: false };
        } catch (e) {
          txOpsCache[h] = { isSwap: false, error: e.message };
        }
        scanState.progress.txOps++;
      }));
      await sleep(120);
    }

    // 4. Build swap records + aggregates
    const swaps = [];
    const walletMap = new Map();
    const dayMap = new Map();

    for (const p of payments) {
      const info = txOpsCache[p.transaction_hash];
      if (!info || !info.isSwap || info.ambiguous) continue;

      const ts = new Date(p.created_at).getTime();

      const usdIn  = usdValue(info.inAmount,  info.inAssetCode,  info.inAssetIssuer,  ts, xlmPrices, eurRate);
      const usdOut = usdValue(info.outAmount, info.outAssetCode, info.outAssetIssuer, ts, xlmPrices, eurRate);

      let usd = 0, usdSource = 'unknown';
      if (usdIn != null && usdOut != null && usdIn > 0 && usdOut > 0) {
        usd = (usdIn + usdOut) / 2; usdSource = 'both';
      } else if (usdIn != null && usdIn > 0) {
        usd = usdIn; usdSource = 'in';
      } else if (usdOut != null && usdOut > 0) {
        usd = usdOut; usdSource = 'out';
      }

      const rec = {
        id: p.id,
        hash: p.transaction_hash,
        timestamp: ts,
        wallet: p.from,
        feeAmount: parseFloat(p.amount) || 0,
        feeAsset: p.asset_code || 'XLM',
        inAmount: info.inAmount,
        inAssetCode: info.inAssetCode,
        inAssetIssuer: info.inAssetIssuer,
        outAmount: info.outAmount,
        outAssetCode: info.outAssetCode,
        outAssetIssuer: info.outAssetIssuer,
        usd: +usd.toFixed(6),
        usdSource,
        usdUnknown: usd === 0,
      };
      swaps.push(rec);

      // Per-wallet
      if (!walletMap.has(rec.wallet)) {
        walletMap.set(rec.wallet, {
          wallet: rec.wallet, volume: 0, swaps: 0,
          firstTs: ts, lastTs: ts, unknownUsd: 0,
        });
      }
      const w = walletMap.get(rec.wallet);
      w.volume += usd; w.swaps += 1;
      w.firstTs = Math.min(w.firstTs, ts);
      w.lastTs  = Math.max(w.lastTs,  ts);
      if (usd === 0) w.unknownUsd += 1;

      // Daily (CET = UTC+1)
      const cetDate = new Date(ts + 3600_000);
      const dayKey = cetDate.toISOString().slice(0, 10);
      if (!dayMap.has(dayKey)) dayMap.set(dayKey, { date: dayKey, volume: 0, swaps: 0, wallets: new Set() });
      const d = dayMap.get(dayKey);
      d.volume += usd; d.swaps += 1; d.wallets.add(rec.wallet);
    }

    swaps.sort((a, b) => b.timestamp - a.timestamp);

    // Daily series: full campaign window (CET dates)
    const startCET = new Date(CAMPAIGN_START + 3600_000);
    const endCET   = new Date(CAMPAIGN_END   + 3600_000);
    const dailySeries = [];
    let cursor = new Date(Date.UTC(startCET.getUTCFullYear(), startCET.getUTCMonth(), startCET.getUTCDate()));
    const endCursor = new Date(Date.UTC(endCET.getUTCFullYear(), endCET.getUTCMonth(), endCET.getUTCDate()));
    while (cursor <= endCursor) {
      const key = cursor.toISOString().slice(0, 10);
      const d = dayMap.get(key);
      dailySeries.push({
        date: key,
        volume: d ? +d.volume.toFixed(2) : 0,
        swaps: d ? d.swaps : 0,
        wallets: d ? d.wallets.size : 0,
      });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    const wallets = [...walletMap.values()]
      .map(w => ({ ...w, volume: +w.volume.toFixed(2) }))
      .sort((a, b) => b.volume - a.volume || b.swaps - a.swaps);

    const totalVolume = swaps.reduce((s, x) => s + x.usd, 0);

    scanData = {
      payments,
      swaps,
      txOpsCache,
      aggregated: {
        totalVolume: +totalVolume.toFixed(2),
        totalSwaps: swaps.length,
        uniqueWallets: walletMap.size,
        dailySeries,
        wallets,
        unknownUsdCount: swaps.filter(x => x.usdUnknown).length,
        campaignStart: CAMPAIGN_START,
        campaignEnd: CAMPAIGN_END,
      },
      scannedAt: Date.now(),
    };
    saveCache();

    scanState.status = 'done';
    scanState.finishedAt = Date.now();

  } catch (e) {
    console.error('scan error:', e);
    scanState.status = 'error';
    scanState.error = e.message;
    scanState.finishedAt = Date.now();
  }
}

// ============= API =============
app.get('/api/status', (_req, res) => {
  res.json({
    campaign: {
      start: CAMPAIGN_START,
      end: CAMPAIGN_END,
      startLabel: 'Dec 24, 2026 11:00 CET',
      endLabel: 'Dec 31, 2026 23:59 CET',
    },
    scan: scanState,
    scannedAt: scanData?.scannedAt || null,
    hasData: !!scanData?.aggregated,
  });
});

app.post('/api/scan', (_req, res) => {
  if (scanState.status === 'scanning') {
    return res.json({ ok: true, scanning: true, state: scanState });
  }
  scanCampaign().catch(e => console.error('scan kickoff:', e));
  res.json({ ok: true, scanning: true, state: scanState });
});

app.get('/api/results', (_req, res) => {
  if (!scanData?.aggregated) return res.status(404).json({ error: 'No data yet' });
  res.json({
    aggregated: {
      ...scanData.aggregated,
      wallets: scanData.aggregated.wallets.slice(0, 200),
    },
    recentSwaps: scanData.swaps.slice(0, 100),
    scannedAt: scanData.scannedAt,
    scanState,
  });
});

app.get('/api/wallet/:address', (req, res) => {
  if (!scanData?.swaps) return res.status(404).json({ error: 'No data' });
  const addr = req.params.address;
  const wallet = scanData.aggregated.wallets.find(w => w.wallet === addr);
  if (!wallet) return res.status(404).json({ error: 'Wallet not in campaign' });
  const txs = scanData.swaps.filter(s => s.wallet === addr).sort((a, b) => b.timestamp - a.timestamp);
  res.json({ wallet, txs });
});

app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public/index.html')));

// ============= BOOT =============
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Vision Swap Tracker on :${PORT}`);
  if (!scanData?.aggregated) {
    console.log('No cache → boot scan...');
    scanCampaign().catch(e => console.error('boot scan:', e));
  } else {
    console.log('Cache loaded, scannedAt:', new Date(scanData.scannedAt).toISOString());
    if (Date.now() - scanData.scannedAt > 300_000) {
      scanCampaign().catch(e => console.error('bg refresh:', e));
    }
  }
});

// Auto-refresh every 5 min during campaign
setInterval(() => {
  if (scanState.status === 'scanning') return;
  if (Date.now() < CAMPAIGN_START) return;
  if (Date.now() > CAMPAIGN_END + 86400_000) return;
  scanCampaign().catch(e => console.error('cron scan:', e));
}, 5 * 60 * 1000);
