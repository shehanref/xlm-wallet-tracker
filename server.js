const express = require('express');
const cors = require('cors');
const axios = require('axios');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

const HORIZON = 'https://horizon.stellar.org';
const PRICE_URL =
  'https://api.coingecko.com/api/v3/simple/price?ids=stellar&vs_currencies=usd';

const cache = new Map();
const TTL = 30_000;
const getCache = k => (cache.get(k)?.t + TTL > Date.now() ? cache.get(k).d : null);
const setCache = (k, d) => cache.set(k, { d, t: Date.now() });

let priceCache = { xlm: 0, t: 0 };
async function getXlmPrice() {
  if (priceCache.xlm && priceCache.t + 300_000 > Date.now()) return priceCache.xlm;
  try {
    const r = await axios.get(PRICE_URL, { timeout: 8000 });
    const p = r.data?.stellar?.usd || 0;
    if (p > 0) priceCache = { xlm: p, t: Date.now() };
    return p || priceCache.xlm;
  } catch {
    return priceCache.xlm;
  }
}

function normalizePayment(p, address) {
  const isCreate = p.type === 'create_account';
  const isMerge  = p.type === 'account_merge';
  const isPath   = p.type?.startsWith('path_payment');

  let from, to, amount, asset, issuer;

  if (isCreate) {
    from = p.funder;
    to = p.account;
    amount = parseFloat(p.starting_balance || '0');
    asset = 'XLM';
    issuer = null;
  } else if (isMerge) {
    from = p.account;
    to = p.into;
    amount = parseFloat(p.amount || '0');
    asset = 'XLM';
    issuer = null;
  } else {
    from = p.from;
    to = p.to;
    const isNative = p.asset_type === 'native';
    amount = parseFloat(p.amount || '0');
    asset = isNative ? 'XLM' : (p.asset_code || 'XLM');
    issuer = isNative ? null : (p.asset_issuer || null);
  }

  const dir = (to === address && from !== address) ? 'in'
            : (from === address && to !== address) ? 'out'
            : 'self';

  return {
    id: p.id,
    type: p.type,
    typeLabel: isCreate ? 'Account Funded'
             : isMerge ? 'Account Merged'
             : isPath ? 'Path Payment'
             : 'Payment',
    from, to, amount, asset, issuer,
    direction: dir,
    timestamp: p.created_at,
    hash: p.transaction_hash,
    successful: p.transaction_successful !== false,
  };
}

app.get('/api/wallet', async (req, res) => {
  try {
    const { address } = req.query;

    if (!address || !/^G[A-Z2-7]{55}$/.test(address))
      return res.status(400).json({
        error: 'Invalid Stellar address (must start with G, 56 chars)'
      });

    const cached = getCache(address);
    if (cached) return res.json(cached);

    const [accountRes, paymentsRes, xlmPrice] = await Promise.all([
      axios.get(`${HORIZON}/accounts/${address}`, { timeout: 15000 })
        .catch(e => {
          if (e.response?.status === 404) return { data: null };
          throw e;
        }),
      axios.get(
        `${HORIZON}/accounts/${address}/payments?order=desc&limit=50&include_failed=false`,
        { timeout: 15000 }
      ).catch(() => ({ data: { _embedded: { records: [] } } })),
      getXlmPrice(),
    ]);

    const account = accountRes.data;
    const funded = !!account;
    const records = paymentsRes.data?._embedded?.records || [];

    const balances = account?.balances || [];
    const native = balances.find(b => b.asset_type === 'native');
    const xlmBalance = native ? parseFloat(native.balance) : 0;
    const otherAssets = balances
      .filter(b => b.asset_type !== 'native')
      .map(b => ({
        code: b.asset_code,
        issuer: b.asset_issuer,
        balance: parseFloat(b.balance),
      }));

    const payments = records
      .map(p => normalizePayment(p, address))
      .filter(p => p.from || p.to);

    const payload = {
      address,
      funded,
      balanceXlm: xlmBalance,
      balanceUsd: +(xlmBalance * xlmPrice).toFixed(2),
      xlmPrice,
      otherAssets,
      payments,
      explorerAccount: `https://stellar.expert/explorer/public/account/${address}`,
      explorerTxBase: 'https://stellar.expert/explorer/public/tx',
    };

    if (funded) setCache(address, payload);
    res.json(payload);
  } catch (err) {
    console.error('API error:', err.message);
    res.status(500).json({ error: 'Failed to fetch wallet data. Try again.' });
  }
});

app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public/index.html')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));
