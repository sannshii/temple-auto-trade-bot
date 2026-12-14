import { botEvents } from './logger.js';
import { startTui } from './tui.js';
import fs from 'fs';
import path from 'path';
import {
  initialize,
  setWalletAdapter,
  subscribeOrderbook,
  subscribeUserOrders,
  subscribeUserBalances,
  subscribeUserTrades,
  isUserOnboarded,
  onboardUser,
  getTradingBalance,
  getFeeConfig,
  getTradingPairs,
  cancelAllOrders,
} from '@temple-digital-group/temple-canton-js';
import { config, validateConfig } from './config.js';
import { BybitOracle } from './bybit.js';
import { SwingStrategy } from './strategy.js';
import { startDashboard, PAIR_CONFIG, DEFAULT_PAIR, getCurrentRateLimit } from './server.js';
import { loop } from '@fivenorth/loop-sdk/server';

async function main() {
  startDashboard();
  startTui();
  console.log('[Bot] Starting Temple Auto Trade Bot...');
  validateConfig();

  console.log(`[Init] Initializing Temple SDK (network: ${config.NETWORK})...`);
  initialize({
    API_KEY: config.API_KEY,
    NETWORK: config.NETWORK,
  });

  // Check Temple prepaid fee configuration (SDK v2.1.19)
  try {
    const feeCfg = await getFeeConfig();
    if (feeCfg && !feeCfg.error) {
      const feeSymbol = feeCfg.fee_asset?.symbol || 'USDCx';
      console.log(`[Init] Temple Fee System: ${feeCfg.fee_enabled ? `ENABLED (asset: ${feeSymbol})` : 'DISABLED'}`);
      botEvents.emit('fee_status_update', { enabled: Boolean(feeCfg.fee_enabled), asset: feeSymbol });
    }
  } catch (e) {
    console.warn('[Init] Failed to fetch fee configuration:', e.message);
  }

  // Verify live trading pairs on Temple backend
  try {
    const livePairsRes = await getTradingPairs();
    if (livePairsRes && !livePairsRes.error && Array.isArray(livePairsRes.pairs)) {
      const liveList = livePairsRes.pairs.map((p) => p.trading_pair).join(', ');
      console.log(`[Init] Temple live pairs (${livePairsRes.count}): ${liveList}`);
    }
  } catch (e) {
    console.warn('[Init] Could not fetch live trading pairs:', e.message);
  }

  let partyId = config.PARTY_ID;
  try {
    console.log('[Init] Initializing Loop Wallet Adapter...');
    loop.init({
      privateKey: config.PRIVATE_KEY,
      partyId: config.PARTY_ID,
      network: config.NETWORK,
    });
    console.log('[Init] Authenticating Loop Wallet...');
    await loop.authenticate();
    setWalletAdapter(loop);

    // Token Standard V2 Trading Flow Step 1: Onboarding / Delegation check
    console.log('[Init] Checking onboarding status...');
    const delegation = await isUserOnboarded(partyId);
    if (!delegation) {
      console.log('[Init] User not onboarded. Submitting onboarding request...');
      const onboardResult = await onboardUser({ partyId });
      if (onboardResult?.error) {
        console.warn('[Init] Onboarding failed:', onboardResult.error);
      } else if (onboardResult?.warning) {
        console.warn('[Init] Onboarding submitted but not confirmed yet (timeout reached).');
      } else {
        console.log('[Init] Successfully onboarded user.');
      }
    } else {
      console.log('[Init] User is already onboarded.');
    }
  } catch (err) {
    console.warn('[Init] Failed to initialize Loop SDK or Onboarding Flow:', err.response?.data || err.message);
  }

  let currentStrategy = null;
  let currentOracle = null;
  let currentSymbol = null;
  let unsubOrderbook = null;

  const setupStrategy = async (symbol) => {
    if (!PAIR_CONFIG[symbol]) {
      console.warn(`[Switch] Unsupported pair "${symbol}". Falling back to ${DEFAULT_PAIR}.`);
      symbol = DEFAULT_PAIR;
    }

    if (unsubOrderbook) {
      try { unsubOrderbook(); } catch (_) {}
      unsubOrderbook = null;
    }

    if (currentStrategy) {
      console.log(`[Bot] Stopping current strategy for ${currentSymbol}...`);
      await currentStrategy.pause();

      await new Promise((r) => setTimeout(r, 2000));

      console.log('[Switch] Cancelling all active orders...');
      await cancelAllOrders().catch((e) => console.warn('[Switch] cancelAllOrders failed:', e.message));

      const oldBaseAsset = currentSymbol ? currentSymbol.split('/')[0] : null;
      if (oldBaseAsset) {
        console.log(`[Switch] Waiting for old base asset ${oldBaseAsset} locked balance to clear...`);
        for (let attempt = 0; attempt < 5; attempt++) {
          let lockedFound = false;
          try {
            const res = await getTradingBalance();
            if (res && Array.isArray(res.balances)) {
              for (const b of res.balances) {
                if (b.asset === oldBaseAsset) {
                  const locked = parseFloat(b.locked || 0);
                  const inFlight = parseFloat(b.in_flight || 0);
                  if (locked + inFlight > 0.000001) {
                    lockedFound = true;
                    break;
                  }
                }
              }
            }
          } catch (e) {
            console.warn('[Switch] Failed to fetch balances during switch:', e.message);
          }
          if (!lockedFound) break;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
      console.log('[Switch] Locked balance check complete.');

      currentStrategy.destroy();
      currentStrategy = null;
    }

    if (currentOracle) {
      console.log(`[Bot] Stopping oracle for ${currentSymbol}...`);
      currentOracle.stop();
      currentOracle = null;
    }

    currentSymbol = symbol;
    const pairMeta = PAIR_CONFIG[currentSymbol];

    // Instantiate Bybit oracle if configured for this pair
    if (pairMeta.oracleSymbol) {
      currentOracle = new BybitOracle(pairMeta.oracleSymbol);
      currentOracle.start();
    } else {
      currentOracle = null;
    }

    const configData = { ...pairMeta, ordersPerMinute: getCurrentRateLimit() };
    currentStrategy = new SwingStrategy(currentOracle, configData, loop);
    currentStrategy.setPartyId(partyId);
    await currentStrategy.init();

    console.log(`[Init] Subscribing to market data for ${currentSymbol}...`);
    unsubOrderbook = subscribeOrderbook(currentSymbol, (data) => {
      if (currentStrategy && currentStrategy.symbol === currentSymbol) {
        currentStrategy.updateOrderbook(data);
      }
    });

    console.log(`[Init] Bot is successfully running and listening for data on ${currentSymbol}...`);
  };

  // Load last active pair from ledger.json if still supported
  let initialPair = DEFAULT_PAIR;
  try {
    const ledgerPath = path.resolve('./ledger.json');
    if (fs.existsSync(ledgerPath)) {
      const data = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      if (data && data.lastActivePair && PAIR_CONFIG[data.lastActivePair]) {
        initialPair = data.lastActivePair;
        console.log(`[Init] Resuming with last active pair: ${initialPair}`);
      }
    }
  } catch (e) {
    console.warn(`[Init] Failed to load last active pair, defaulting to ${DEFAULT_PAIR}:`, e.message);
  }

  botEvents.on('switch_pair', async (data) => {
    if (data.pair !== currentSymbol) {
      await setupStrategy(data.pair);
    }
  });

  botEvents.emit('switch_pair', { pair: initialPair });

  console.log('[Init] Subscribing to user order events...');
  subscribeUserOrders((data) => {
    if (currentStrategy) currentStrategy.handleUserOrderUpdate(data);
  });

  console.log('[Init] Subscribing to user balance events...');
  subscribeUserBalances((data) => {
    if (currentStrategy) currentStrategy.handleUserBalanceUpdate(data);
  });

  console.log('[Init] Subscribing to user trade events...');
  subscribeUserTrades((data) => {
    if (currentStrategy) currentStrategy.handleUserTrade(data);
  });

  const cleanExit = () => {
    console.log('\n[Bot] 🛑 Terminal stop signal received. Shutting down...');
    process.exit(0);
  };
  process.on('SIGINT', cleanExit);
  process.on('SIGTERM', cleanExit);
}

main().catch((err) => {
  console.error('[Fatal Error]', err);
  process.exit(1);
});
