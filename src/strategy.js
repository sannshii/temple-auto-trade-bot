import { createOrderRequest, cancelOrder, cancelAllOrders, getTradingBalance, getUserBalances, deposit, getTicker, getOrderBook, getActiveOrders } from '@temple-digital-group/temple-canton-js';
import { config } from './config.js';
import { botEvents } from './logger.js';
import { spreadConfig, pricingMode, isBotRunning } from './server.js';
import axios from 'axios';
import fs from 'fs';
import path from 'path';

export class SwingStrategy {
  constructor(oracle, pairConfig = {}, loopSdk = null) {
    this.oracle = oracle;
    this.loopSdk = loopSdk;
    this.symbol = pairConfig.symbol || 'CBTC/USDCx';
    this.tickSize = pairConfig.tickSize || 1;
    this.minOrderSize = pairConfig.minOrderSize || 0.0002;
    this.qtyDecimals = pairConfig.qtyDecimals ?? 6;
    this.priceDecimals = pairConfig.priceDecimals ?? 0;
    this.baseAsset = pairConfig.baseAsset || 'CBTC';
    this.quoteAsset = pairConfig.quoteAsset || 'USDCx';
    this.isStablecoin = Boolean(pairConfig.isStablecoin);
    this.ordersPerMinute = pairConfig.ordersPerMinute || 14;
    this.evaluationIntervalMs = Math.floor(60000 / this.ordersPerMinute);
    this.depositReserve = pairConfig.depositReserve || 0;
    this.fixedBuyPrice = pairConfig.fixedBuyPrice || null;
    this.fixedSellPrice = pairConfig.fixedSellPrice || null;
    
    this.orderbook = { bids: [], asks: [] };
    this.activeOrder = null;
    this.tradingBalances = { 
      base: 0, base_unlocked: 0, base_locked: 0, 
      quote: 0, quote_unlocked: 0, quote_locked: 0, 
      CC: 0,
      feeBalance: 0, feeLocked: 0, feeAsset: 'USDCx'
    };
    this.phaseStartQuote = 0;
    this.phaseStartBase = 0;
    this.targetDepositAmount = 0;
    this.successfulTrades = 0;
    
    this.mtdRewards = {
      canton_coin_earned_30d: 0,
      total_canton_coin_earned: 0,
      transactions_30d: 0,
      volume_30d: 0,
      calculated_at: null,
    };
    
    this.depBaseState = `DEPOSITING_${this.baseAsset}`;
    this.depQuoteState = `DEPOSITING_${this.quoteAsset}`;
    this.state = 'INIT'; // INIT, BUYING, DEPOSITING_CC/CBTC, SELLING, DEPOSITING_USDA
    this.isPaused = !isBotRunning();
    this.isTransitioning = false;
    this.lastOrderTime = 0;
    this.lastSubmittedOrderTime = 0;
    this.reEvaluateTimer = null;
    this.retryTimer = null;
    this.orderInFlight = false;
    this.inFlightOrders = [];
    this.activeOrderPlacedAt = 0;
    this.orderStaleTimeout = this.symbol === 'CC/USDCx' ? 300000 : 20000;
    this.lockedBalanceClearedAt = 0;
    this.depositCooldownMs = 20000;
    this.isDepositingCc = false;

    this.lastLoopCcBalance = undefined;
    this.lastTotalCcEarned = undefined;
    this.ledgerFilePath = path.resolve('./ledger.json');

    this.tradeHistory = {};

    this.averageBuyPrice = 0;
    this.totalBoughtBase = 0;
    this.totalBoughtCost = 0;

    this.priceHistory = [];
    this.lastGuardStatus = { isPump: false, isDump: false, percentChange: 0, absoluteChange: 0, currentPrice: 0, basePrice: 0, durationSec: 0 };

    this.loadLedger();
    this.lastActivePair = this.symbol;
    this.saveLedger();
  }

  async safeGetUserBalances() {
    try {
      const res = await getUserBalances(this.partyId);
      if (res && !Array.isArray(res) && res.error) {
        throw new Error(String(res.error));
      }
      return Array.isArray(res) ? res : [];
    } catch (err) {
      if (err.message && (err.message.includes('ticket not found') || err.message.includes('unauthorized') || err.message.includes('UNAUTHENTICATED'))) {
        console.log('[LoopSDK] Session expired or ticket not found. Re-authenticating Loop Wallet...');
        if (this.loopSdk && typeof this.loopSdk.authenticate === 'function') {
          try {
            await this.loopSdk.authenticate();
            console.log('[LoopSDK] Re-authentication successful. Retrying getUserBalances...');
            const retryRes = await getUserBalances(this.partyId);
            return Array.isArray(retryRes) ? retryRes : [];
          } catch (authErr) {
            console.error('[LoopSDK] Re-authentication failed:', authErr.message);
          }
        }
      }
      throw err;
    }
  }

  // Helper: round price down to configured decimals
  roundPriceDown(price) {
    if (this.priceDecimals === 0) return Math.floor(price);
    const f = Math.pow(10, this.priceDecimals);
    return Math.floor(price * f) / f;
  }
  // Helper: round price up to configured decimals
  roundPriceUp(price) {
    if (this.priceDecimals === 0) return Math.ceil(price);
    const f = Math.pow(10, this.priceDecimals);
    return Math.ceil(price * f) / f;
  }
  // Helper: truncate quantity to configured decimals
  truncateQty(qty) {
    const f = Math.pow(10, this.qtyDecimals);
    return Math.floor(qty * f) / f;
  }

  async init() {
    console.log('[Init] Cleaning up any old active orders from previous sessions...');
    await cancelAllOrders().catch(e => console.warn('[Init] cancelAllOrders failed:', e.message));
    await this.updateTradingBalances();
    
    if (!this.isPaused) {
      this.determineInitialState();
    } else {
      console.log(`[Init] Bot is started in PAUSED state for ${this.symbol}. Waiting for Start command...`);
      this.state = 'PAUSED';
      botEvents.emit('state_update', 'PAUSED');
    }

    this.pauseListener = () => this.pause();
    this.resumeListener = () => this.resume();
    this.updateGuardSettingsListener = () => this.updateGuardSettings();
    this.setRateLimitListener = (limit) => this.setOrdersPerMinute(limit);

    // Listen for Start/Stop commands from dashboard (via server.js)
    botEvents.on('bot_pause', this.pauseListener);
    botEvents.on('bot_resume', this.resumeListener);
    botEvents.on('guard_settings_update', this.updateGuardSettingsListener);
    botEvents.on('set_rate_limit_backend', this.setRateLimitListener);

    // Farming Loop: Dynamically adjust based on ordersPerMinute
    this.evaluationInterval = setInterval(() => {
      if (this.state !== 'INIT' && !this.isTransitioning && !this.isPaused) {
        this.evaluate();
      }
    }, this.evaluationIntervalMs);

    // Listen to oracle price updates to build high frequency price history
    if (this.oracle && typeof this.oracle.on === 'function') {
      this.oraclePriceListener = (price) => this.handleOraclePriceUpdate(price);
      this.oracle.on('price', this.oraclePriceListener);
    }

    // Sync dashboard periodically
    this.dashboardInterval = setInterval(() => {
      botEvents.emit('state_update', this.state);
      botEvents.emit('balance_update', this.tradingBalances);
      botEvents.emit('stats_update', { successfulTrades: this.successfulTrades });
      botEvents.emit('bot_status', { running: !this.isPaused });
      botEvents.emit('pump_dump_status', this.lastGuardStatus);
    }, 2000);

    // Poll MTD Rewards from Temple /api/rewards every 10 seconds
    this.rewardsInterval = setInterval(() => this.pollMtdRewards(), 10000);
    this.pollMtdRewards(); // Initial poll

    // Public trade polling has been disabled to count only user-specific trades
    // this.tradesInterval = setInterval(() => this.pollTrades(), 10000);
    // this.pollTrades(); // Initial poll

    // Auto-pay due gas/fee every 30 seconds
    this.gasInterval = setInterval(() => this.payOutstandingGas(), 24000);
    this.payOutstandingGas();

    // Track CC balances and fee consumption in Loop Wallet every 10 seconds
    this.ccTrackingInterval = setInterval(() => this.trackCcBalancesAndFees(), 10000);
    this.trackCcBalancesAndFees();

    // Poll Temple trading balances every 2 seconds during active trading states.
    // Uses exponential backoff on ECONNRESET to avoid log spam when Temple API is temporarily unreachable.
    this._balancePollBackoff = 2000;
    const pollTradingBalance = () => {
      if (!this.isPaused && this.partyId && (this.state === 'BUYING' || this.state === 'SELLING')) {
        this.updateTradingBalances()
          .then(() => {
            // Reset backoff on success
            if (this._balancePollBackoff > 2000) {
              console.log('[Temple API] Connection restored. Resuming normal balance polling (2s).');
              this._balancePollBackoff = 2000;
            }
          })
          .catch((err) => {
            const isConnReset = err && (err.code === 'ECONNRESET' || (err.message && err.message.includes('ECONNRESET')));
            if (isConnReset) {
              this._balancePollBackoff = Math.min(this._balancePollBackoff * 2, 30000);
              console.warn(`[Temple API] GET /api/trading/balances: ECONNRESET — Temple API unreachable. Backing off to ${this._balancePollBackoff / 1000}s.`);
            }
            // Other errors are silently swallowed here to avoid evaluate() disruption
          });
      }
      this.templeBalanceTimer = setTimeout(pollTradingBalance, this._balancePollBackoff);
    };
    this.templeBalanceTimer = setTimeout(pollTradingBalance, this._balancePollBackoff);

    // Emit initial loaded daily ledger & 24h recap
    this.emitDailyLedger();
    this.emit24hRecap();
  }

  destroy() {
    console.log(`[Strategy] Cleaning up strategy instance for ${this.symbol}...`);
    
    if (this.evaluationInterval)   clearInterval(this.evaluationInterval);
    if (this.dashboardInterval)     clearInterval(this.dashboardInterval);
    if (this.rewardsInterval)       clearInterval(this.rewardsInterval);
    if (this.tradesInterval)        clearInterval(this.tradesInterval);
    if (this.gasInterval)           clearInterval(this.gasInterval);
    if (this.ccTrackingInterval)    clearInterval(this.ccTrackingInterval);
    if (this.templeBalanceTimer)    clearTimeout(this.templeBalanceTimer);
    this.templeBalanceTimer = null;

    if (this.reEvaluateTimer) clearTimeout(this.reEvaluateTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);

    if (this.pauseListener) botEvents.off('bot_pause', this.pauseListener);
    if (this.resumeListener) botEvents.off('bot_resume', this.resumeListener);
    if (this.updateGuardSettingsListener) botEvents.off('guard_settings_update', this.updateGuardSettingsListener);
    if (this.setRateLimitListener) botEvents.off('set_rate_limit_backend', this.setRateLimitListener);

    if (this.oracle && this.oraclePriceListener && typeof this.oracle.off === 'function') {
      this.oracle.off('price', this.oraclePriceListener);
    }

    if (this.oracle && typeof this.oracle.stop === 'function') {
      console.log(`[Strategy] Stopping oracle for ${this.symbol}...`);
      this.oracle.stop();
    }
  }

  async pause() {
    if (this.isPaused) return;
    this.isPaused = true;
    console.log('[Bot] ⏸ Bot STOPPED from dashboard. Cancelling all active orders on Temple...');
    botEvents.emit('bot_status', { running: false });
    botEvents.emit('state_update', 'PAUSED');

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    try {
      // Cancel ALL open orders on Temple (not just the one tracked locally)
      const result = await cancelAllOrders();
      if (result && result.error) {
        console.warn('[Bot] cancelAllOrders failed:', result.message);
        // Fallback: try cancel the locally tracked order if cancelAll failed
        if (this.activeOrder) {
          await cancelOrder(this.activeOrder.order_id).catch(e =>
            console.warn('[Bot] Fallback cancel failed:', e.message)
          );
        }
      } else {
        const count = result?.cancelled ?? result?.canceled_count ?? result?.count ?? '?';
        console.log(`[Bot] All active orders cancelled (${count} order(s)).`);
      }
    } catch (e) {
      console.warn('[Bot] Exception during cancelAllOrders:', e.message);
    } finally {
      this.activeOrder = null;
    }
  }

  async resume() {
    if (!this.isPaused) return;
    this.isPaused = false;
    console.log('[Bot] ▶ Bot RESUMED from dashboard.');
    botEvents.emit('bot_status', { running: true });
    botEvents.emit('state_update', this.state);
    // Re-trigger evaluation immediately
    if (this.state !== 'INIT' && this.state !== 'PAUSED' && !this.isTransitioning) {
      this.evaluate();
    } else if (this.state === 'INIT' || this.state === 'PAUSED') {
      // Re-determine state if we were in INIT or just paused
      this.state = 'INIT';
      this.determineInitialState();
    }
  }

  async pollMtdRewards() {
    try {
      const baseUrl = config.NETWORK === 'testnet'
        ? 'https://api-testnet.templedigitalgroup.com'
        : 'https://api.templedigitalgroup.com';

      const res = await axios.get(`${baseUrl}/api/rewards`, {
        headers: { 'X-API-Key': config.API_KEY },
        timeout: 8000,
      });

      const r = res.data?.rewards;
      if (!r) return;

      this.mtdRewards = {
        canton_coin_earned_30d:   parseFloat(r.canton_coin_earned_30d   || 0),
        total_canton_coin_earned: parseFloat(r.total_canton_coin_earned || 0),
        transactions_30d:         parseInt(r.transactions_30d           || 0),
        total_transactions:       parseInt(r.total_transactions         || 0),
        volume_30d:               parseFloat(r.volume_30d               || 0),
        total_volume:             parseFloat(r.total_volume             || 0),
        calculated_at:            r.calculated_at || null,
      };

      // Always fetch CC price from Bybit so reward estimation is accurate regardless of active pair
      let ccPriceUsd = 0;
      try {
        const bybitRes = await axios.get('https://api.bybit.com/v5/market/tickers', {
          params: { category: 'spot', symbol: 'CCUSDT' },
          timeout: 5000,
        });
        ccPriceUsd = parseFloat(bybitRes?.data?.result?.list?.[0]?.lastPrice || 0);
      } catch (_) {}
      this.mtdRewards.ccPriceUsd = ccPriceUsd;

      botEvents.emit('reward_update', this.mtdRewards);

      const totalEarned = this.mtdRewards.total_canton_coin_earned;
      if (this.lastTotalCcEarned !== undefined) {
        const diff = totalEarned - this.lastTotalCcEarned;
        if (diff > 0) {
          this.recordReward(diff);
          console.log(`[Reward System] Detected new CC reward earned from Temple API: +${diff.toFixed(4)} CC. Recorded to 24h recap.`);
        }
      }
      if (this.lastTotalCcEarned !== totalEarned) {
        this.lastTotalCcEarned = totalEarned;
        this.saveLedger();
      }
    } catch (e) {
      // Silent fail — reward polling is non-critical
    }
  }

  async payOutstandingGas() {
    if (this.isPaused) return;
    try {
      if (this.loopSdk && typeof this.loopSdk.checkDueGas === 'function') {
        const due = await this.loopSdk.checkDueGas();
        if (due && due.pending && due.tracking_id) {
          console.log(`[Fee System] Outstanding due gas found: ${due.tracking_id}. Paying automatically...`);
          await this.loopSdk.payGas(due.tracking_id);
          console.log(`[Fee System] ✓ Gas fee paid successfully!`);
        }
      }
    } catch (error) {
      console.warn(`[Fee System] checkDueGas/payGas failed:`, error.message);
    }
  }

  async trackCcBalancesAndFees() {
    if (this.isPaused || !this.partyId || this.isDepositingCc) return;
    try {
      const balances = await this.safeGetUserBalances();
      const currentLoopCc = parseFloat(balances.find(b => b.asset === 'Amulet' || b.asset === 'CC' || b.symbol === 'CC')?.available_balance || 0);

      const baseBal = balances.find(b => b.asset === this.baseAsset || b.symbol === this.baseAsset);
      const quoteBal = balances.find(b => b.asset === this.quoteAsset || b.symbol === this.quoteAsset);
      const ccBal = balances.find(b => b.asset === 'CC' || b.asset === 'Amulet' || b.symbol === 'CC');

      const loopBalances = {
        baseAvailable: baseBal ? parseFloat(baseBal.available_balance || 0) : 0,
        baseLocked: baseBal ? parseFloat(baseBal.locked_balance || 0) : 0,
        quoteAvailable: quoteBal ? parseFloat(quoteBal.available_balance || 0) : 0,
        quoteLocked: quoteBal ? parseFloat(quoteBal.locked_balance || 0) : 0,
        ccAvailable: ccBal ? parseFloat(ccBal.available_balance || 0) : 0,
        ccLocked: ccBal ? parseFloat(ccBal.locked_balance || 0) : 0,
      };
      botEvents.emit('loop_balances', loopBalances);

      if (this.lastLoopCcBalance !== undefined) {
        const diff = this.lastLoopCcBalance - currentLoopCc;
        if (diff >= 4.0 && diff <= 8.0) {
          // Balance decreased by a typical gas fee (around 5-7 CC)
          this.recordFee(diff);
          console.log(`[Fee System] Detected Loop Wallet CC spend (gas fee): ${diff.toFixed(6)} CC. Recorded to 24h recap.`);
        } else if (diff > 0.000001) {
          console.log(`[Fee System] Loop Wallet CC balance decreased by ${diff.toFixed(6)} CC. Ignored (not in typical 5-7 CC gas fee range).`);
        }
      }
      if (this.lastLoopCcBalance !== currentLoopCc) {
        this.lastLoopCcBalance = currentLoopCc;
        this.saveLedger();
      }
    } catch (e) {
      // Quiet fail
    }
  }

  recordFee(amount) {
    const now = Date.now();
    this.feeHistory.push({ timestamp: now, amount });
    this.cleanupHistory();
    this.emit24hRecap();
    this.recordDailyFee(amount);
  }

  recordReward(amount) {
    const now = Date.now();
    this.rewardHistory.push({ timestamp: now, amount });
    this.cleanupHistory();
    this.emit24hRecap();
    this.recordDailyReward(amount);
  }

  cleanupHistory() {
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
    this.feeHistory = this.feeHistory.filter(item => item.timestamp > oneDayAgo);
    this.rewardHistory = this.rewardHistory.filter(item => item.timestamp > oneDayAgo);
  }

  getTodayTotals() {
    const dateStr = new Date().toLocaleDateString('sv-SE', { timeZone: config.TIMEZONE || 'Asia/Jakarta' });
    const today = this.dailyLedger[dateStr] || { fees: 0, rewards: 0 };
    return {
      totalFees: today.fees || 0,
      totalRewards: today.rewards || 0
    };
  }

  emit24hRecap() {
    const totals = this.getTodayTotals();
    botEvents.emit('recap_24h_update', totals);
  }

  // Daily & 24h History Helper Methods
  loadLedger() {
    try {
      if (fs.existsSync(this.ledgerFilePath)) {
        const raw = fs.readFileSync(this.ledgerFilePath, 'utf8');
        const data = JSON.parse(raw);
        
        // Detect old schema and migrate on-the-fly
        if (data && !data.dailyLedger && !data.feeHistory) {
          console.log('[Ledger] Old schema detected. Upgrading to new Schema with persistent 24h history...');
          this.dailyLedger = this.pruneStaleMonths(data);
          this.rewardHistory = [];
          this.lastLoopCcBalance = undefined;
          this.lastTotalCcEarned = undefined;
          this.lastTempleCcBalance = undefined;
          this.averageBuyPrice = 0;
          this.totalBoughtCbtc = 0;
          this.totalBoughtCost = 0;
          this.tradeHistory = {};
          this.saveLedger();
          return;
        }

        this.dailyLedger = this.pruneStaleMonths(data.dailyLedger || {});
        this.feeHistory = data.feeHistory || [];
        this.rewardHistory = data.rewardHistory || [];
        this.tradeHistory = data.tradeHistory || {};
        this.pruneStaleTrades();
        

        this.lastLoopCcBalance = data.lastLoopCcBalance !== undefined ? data.lastLoopCcBalance : undefined;
        this.lastTotalCcEarned = data.lastTotalCcEarned !== undefined ? data.lastTotalCcEarned : undefined;
        this.lastTempleCcBalance = data.lastTempleCcBalance !== undefined ? data.lastTempleCcBalance : undefined;
        
        this.averageBuyPrice = data.averageBuyPrice || 0;
        this.totalBoughtBase = data.totalBoughtBase ?? data.totalBoughtCbtc ?? 0;
        this.totalBoughtCost = data.totalBoughtCost || 0;
        this.lastActivePair = data.lastActivePair || this.symbol;

        // Clean up expired 24h rolling items immediately on load
        this.cleanupHistory();
        return;
      }
    } catch (e) {
      console.error('[Ledger] Failed to load ledger.json:', e.message);
      try {
        const backupPath = this.ledgerFilePath + '.corrupted.' + Date.now();
        fs.renameSync(this.ledgerFilePath, backupPath);
        console.warn(`[Ledger] Renamed corrupted ledger.json to ${backupPath} for safety.`);
      } catch (backupErr) {
        console.error('[Ledger] Failed to backup corrupted ledger:', backupErr.message);
      }
    }
    this.dailyLedger = {};
    this.feeHistory = [];
    this.rewardHistory = [];
    this.tradeHistory = {};
    this.lastLoopCcBalance = undefined;
    this.lastTotalCcEarned = undefined;
    this.lastTempleCcBalance = undefined;
    this.averageBuyPrice = 0;
    this.totalBoughtBase = 0;
    this.totalBoughtCost = 0;
    this.lastActivePair = this.symbol;
  }

  saveLedger() {
    try {
      const payload = {
        dailyLedger: this.dailyLedger,
        feeHistory: this.feeHistory,
        rewardHistory: this.rewardHistory,
        tradeHistory: this.tradeHistory,
        lastLoopCcBalance: this.lastLoopCcBalance,
        lastTotalCcEarned: this.lastTotalCcEarned,
        lastTempleCcBalance: this.lastTempleCcBalance,
        averageBuyPrice: this.averageBuyPrice,
        totalBoughtBase: this.totalBoughtBase,
        totalBoughtCost: this.totalBoughtCost,
        lastActivePair: this.lastActivePair
      };
      const tempPath = this.ledgerFilePath + '.tmp';
      fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tempPath, this.ledgerFilePath);
    } catch (e) {
      console.error('[Ledger] Failed to save/serialize ledger.json:', e.message);
    }
  }

  pruneStaleMonths(ledger) {
    // Keep all historical daily ledger entries indefinitely
    return ledger;
  }

  recordDailyFee(amount) {
    const dateStr = new Date().toLocaleDateString('sv-SE', { timeZone: config.TIMEZONE || 'Asia/Jakarta' }); // Returns YYYY-MM-DD in specified timezone
    this.dailyLedger = this.pruneStaleMonths(this.dailyLedger);
    if (!this.dailyLedger[dateStr]) {
      this.dailyLedger[dateStr] = { fees: 0, rewards: 0 };
    }
    this.dailyLedger[dateStr].fees += amount;
    this.saveLedger();
    this.emitDailyLedger();
  }

  recordDailyReward(amount) {
    const dateStr = new Date().toLocaleDateString('sv-SE', { timeZone: config.TIMEZONE || 'Asia/Jakarta' }); // Returns YYYY-MM-DD in specified timezone
    this.dailyLedger = this.pruneStaleMonths(this.dailyLedger);
    if (!this.dailyLedger[dateStr]) {
      this.dailyLedger[dateStr] = { fees: 0, rewards: 0 };
    }
    this.dailyLedger[dateStr].rewards += amount;
    this.saveLedger();
    this.emitDailyLedger();
  }

  emitDailyLedger() {
    botEvents.emit('daily_ledger_update', this.dailyLedger);
  }

  async pollTrades() {
    // No-op. Public trade polling has been replaced with user-specific trades via websocket subscriptions.
  }

  handleUserTrade(t) {
    if (!t) return;
    
    // Support nested data format if present in the event payload
    const tradeData = t.data || t;
    
    const symbol = tradeData.symbol;
    if (symbol !== this.symbol) return;
    
    const tradeId = tradeData.trade_id || tradeData.id;
    if (!tradeId) return;
    
    const side = tradeData.side;
    const price = parseFloat(tradeData.price || 0);
    const quantity = parseFloat(tradeData.quantity || 0);
    const createdAt = tradeData.created_at || tradeData.timestamp || new Date().toISOString();
    const status = tradeData.status || 'settled';

    const existing = this.tradeHistory[tradeId];
    if (!existing || existing.status !== status) {
      this.tradeHistory[tradeId] = {
        id: tradeId,
        symbol: symbol,
        quantity: quantity,
        price: price,
        side: side,
        status: status,
        created_at: createdAt
      };
      
      this.pruneStaleTrades();
      this.updateDailyTxCounts();
      this.saveLedger();
      this.emitDailyLedger();
      console.log(`[Trade History] Recorded user trade: ${tradeId} (${side} ${quantity} @ ${price})`);
    }
  }

  pruneStaleTrades() {
    const todayStr = new Date().toLocaleDateString('sv-SE', { timeZone: config.TIMEZONE || 'Asia/Jakarta' });
    for (const tradeId of Object.keys(this.tradeHistory)) {
      const trade = this.tradeHistory[tradeId];
      if (trade.created_at) {
        const dateObj = new Date(trade.created_at);
        const dateStr = dateObj.toLocaleDateString('sv-SE', { timeZone: config.TIMEZONE || 'Asia/Jakarta' });
        // Only keep today's trades to prevent large file size blocking the event loop
        if (dateStr !== todayStr) {
          delete this.tradeHistory[tradeId];
        }
      }
    }
  }

  updateDailyTxCounts() {
    const counts = {};
    for (const tradeId of Object.keys(this.tradeHistory)) {
      const trade = this.tradeHistory[tradeId];
      if (!trade.created_at) continue;
      const dateObj = new Date(trade.created_at);
      const dateStr = dateObj.toLocaleDateString('sv-SE', { timeZone: config.TIMEZONE || 'Asia/Jakarta' });
      counts[dateStr] = (counts[dateStr] || 0) + 1;
    }

    for (const dateStr of Object.keys(counts)) {
      if (!this.dailyLedger[dateStr]) {
        this.dailyLedger[dateStr] = { fees: 0, rewards: 0 };
      }
      this.dailyLedger[dateStr].txCount = counts[dateStr];
    }
  }

  setPartyId(partyId) {
    this.partyId = partyId;
  }

  handleOraclePriceUpdate(price) {
    if (!price) return;
    const now = Date.now();
    this.priceHistory.push({ timestamp: now, price });

    // Clean up history older than window
    const windowMs = (config.PUMP_DUMP_WINDOW_SECONDS || 10) * 1000;
    this.priceHistory = this.priceHistory.filter(item => now - item.timestamp <= windowMs);

    // Dynamically evaluate status and broadcast
    const status = this.detectPumpDump();
    status.enabled = config.GUARD_ENABLED !== false;
    this.lastGuardStatus = status;
    botEvents.emit('pump_dump_status', status);
  }

  detectPumpDump() {
    if (this.priceHistory.length < 2) {
      return { isPump: false, isDump: false, percentChange: 0, absoluteChange: 0, currentPrice: 0, basePrice: 0, durationSec: 0 };
    }

    const now = Date.now();
    const windowMs = (config.PUMP_DUMP_WINDOW_SECONDS || 10) * 1000;

    // Filter to ensure all items are strictly within the window
    const validHistory = this.priceHistory.filter(item => now - item.timestamp <= windowMs);
    if (validHistory.length < 2) {
      return { isPump: false, isDump: false, percentChange: 0, absoluteChange: 0, currentPrice: 0, basePrice: 0, durationSec: 0 };
    }

    const currentItem = validHistory[validHistory.length - 1];
    const oldestItem = validHistory[0];

    const currentPrice = currentItem.price;
    const basePrice = oldestItem.price;

    const absoluteChange = currentPrice - basePrice;
    const percentChange = (absoluteChange / basePrice) * 100;

    const thresholdPercent = config.PUMP_THRESHOLD_PERCENT || 0.05;

    const isPump = percentChange >= thresholdPercent;
    const isDump = percentChange <= -thresholdPercent;

    return {
      isPump,
      isDump,
      percentChange,
      absoluteChange,
      currentPrice,
      basePrice,
      durationSec: (currentItem.timestamp - oldestItem.timestamp) / 1000
    };
  }

  updateGuardSettings() {
    const now = Date.now();
    const windowMs = (config.PUMP_DUMP_WINDOW_SECONDS || 10) * 1000;
    this.priceHistory = this.priceHistory.filter(item => now - item.timestamp <= windowMs);

    const status = this.detectPumpDump();
    status.enabled = config.GUARD_ENABLED !== false;
    this.lastGuardStatus = status;
    botEvents.emit('pump_dump_status', status);
  }

  async getLoopWalletLockedBalances() {
    try {
      const balances = await this.safeGetUserBalances();
      const baseBal = balances.find(b => b.asset === this.baseAsset || b.symbol === this.baseAsset);
      const quoteBal = balances.find(b => b.asset === this.quoteAsset || b.symbol === this.quoteAsset);
      
      const baseLocked = baseBal ? parseFloat(baseBal.locked_balance || 0) : 0;
      const quoteLocked = quoteBal ? parseFloat(quoteBal.locked_balance || 0) : 0;
      
      return { baseLocked, quoteLocked };
    } catch (e) {
      console.warn('[Balance Check] Failed to check Loop Wallet locked balances:', e.message);
      return { baseLocked: 0, quoteLocked: 0 };
    }
  }

  async updateTradingBalances() {
    const res = await getTradingBalance();
    if (res && res.balances) {
      this.tradingBalances.base = 0;
      this.tradingBalances.base_unlocked = 0;
      this.tradingBalances.base_locked = 0;
      this.tradingBalances.quote = 0;
      this.tradingBalances.quote_unlocked = 0;
      this.tradingBalances.quote_locked = 0;
      this.tradingBalances.CC = 0;

      for (const b of res.balances) {
        const unlocked = parseFloat(b.unlocked || 0);
        const locked   = parseFloat(b.locked || 0);
        const inFlight = parseFloat(b.in_flight || 0);

        if (b.asset === this.baseAsset) {
          this.tradingBalances.base = unlocked + locked + inFlight;
          this.tradingBalances.base_unlocked = unlocked;
          this.tradingBalances.base_locked = locked + inFlight;
        }
        if (b.asset === this.quoteAsset) {
          this.tradingBalances.quote = unlocked + locked + inFlight;
          this.tradingBalances.quote_unlocked = unlocked;
          this.tradingBalances.quote_locked = locked + inFlight;
        }
        if (b.asset === 'CC' || b.asset === 'Amulet') {
          this.tradingBalances.CC = unlocked + locked + inFlight;
        }
      }
      // Parse prepaid fee_balances (Temple SDK v2.1.19)
      if (Array.isArray(res.fee_balances) && res.fee_balances.length > 0) {
        const fb = res.fee_balances[0];
        this.tradingBalances.feeAsset = fb.asset || 'USDCx';
        this.tradingBalances.feeBalance = Number(fb.available || 0);
        this.tradingBalances.feeLocked = Number(fb.locked || 0) + Number(fb.in_flight || 0);
        botEvents.emit('fee_status_update', {
          enabled: true,
          asset: this.tradingBalances.feeAsset,
          available: this.tradingBalances.feeBalance,
          locked: Number(fb.locked || 0),
          inFlight: Number(fb.in_flight || 0),
        });
      }
      // Include asset names for frontend display
      this.tradingBalances.baseAsset = this.baseAsset;
      this.tradingBalances.quoteAsset = this.quoteAsset;
      botEvents.emit('balance_update', this.tradingBalances);
    }
  }

  handleUserBalanceUpdate(data) {
    // A balance update from WS means we should check if our current phase is exhausted
    this.updateTradingBalances().then(() => this.evaluate());
  }

  async determineInitialState() {
    await this.updateTradingBalances();
    const minQuoteRequired = (this.oracle && this.oracle.getPrice()) ? (this.oracle.getPrice() * this.minOrderSize) : 10;
    console.log(`[Init] determineInitialState: base=${this.tradingBalances.base}, base_locked=${this.tradingBalances.base_locked}, quote=${this.tradingBalances.quote}, quote_locked=${this.tradingBalances.quote_locked}, minQuoteRequired=${minQuoteRequired}, minOrderSize=${this.minOrderSize}`);
    
    // Safety check: if there is any locked balance (active orders or pending settlements),
    // we MUST resume the corresponding trading state and NOT transition to deposit!
    if (this.tradingBalances.base_locked > 0.000001) {
      console.log(`[Init] ${this.baseAsset} locked balance found (${this.tradingBalances.base_locked.toFixed(this.qtyDecimals)}). Resuming SELLING...`);
      this.transitionTo('SELLING');
      return;
    }
    if (this.tradingBalances.quote_locked > 0.01) {
      console.log(`[Init] ${this.quoteAsset} locked balance found (${this.tradingBalances.quote_locked.toFixed(this.priceDecimals)}). Resuming BUYING...`);
      this.transitionTo('BUYING');
      return;
    }

    if (this.tradingBalances.base >= this.minOrderSize) {
      this.transitionTo('SELLING');
    } else if (this.tradingBalances.quote >= minQuoteRequired) {
      this.transitionTo('BUYING');
    } else {
      try {
        const balances = await this.safeGetUserBalances();
        const baseBal = balances.find(b => b.asset === this.baseAsset || b.symbol === this.baseAsset);
        const quoteBal = balances.find(b => b.asset === this.quoteAsset || b.symbol === this.quoteAsset);
        const loopBase = baseBal ? parseFloat(baseBal.available_balance || 0) : 0;
        const loopQuote = quoteBal ? parseFloat(quoteBal.available_balance || 0) : 0;
        const loopBaseLocked = baseBal ? parseFloat(baseBal.locked_balance || 0) : 0;
        const loopQuoteLocked = quoteBal ? parseFloat(quoteBal.locked_balance || 0) : 0;

        const baseLockedThreshold = this.baseAsset === 'CBTC' ? 0.00001 : 0.1;
        if (loopBaseLocked > baseLockedThreshold || loopQuoteLocked > 1.0) {
          console.log(`[Init] Locked balance found in Loop Wallet (Base: ${loopBaseLocked.toFixed(6)}, Quote: ${loopQuoteLocked.toFixed(4)}). Waiting for it to clear before deciding phase...`);
          this.lockedBalanceClearedAt = 0; // Reset cooldown timer while locked
          if (this.retryTimer) clearTimeout(this.retryTimer);
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (!this.isPaused && this.state === 'INIT') {
              this.determineInitialState();
            }
          }, 5000);
          return;
        }

        const baseThreshold = this.baseAsset === 'CBTC' ? 0.00005 : (this.minOrderSize + this.depositReserve);
        const quoteThreshold = 0.5;

        if (loopBase > baseThreshold || loopQuote > quoteThreshold) {
          // Enforce 2-minute cooldown before deposit to let all funds fully settle
          if (this.lockedBalanceClearedAt === 0) {
            this.lockedBalanceClearedAt = Date.now();
            const targetAsset = loopBase > baseThreshold ? this.baseAsset : this.quoteAsset;
            console.log(`[Init] Funds found in Loop. Target deposit: ${targetAsset} (Loop CC: ${loopBase}, Loop USDA: ${loopQuote}). Starting 2-minute cooldown before deposit...`);
          }
          const elapsed = Date.now() - this.lockedBalanceClearedAt;
          if (elapsed < this.depositCooldownMs) {
            const remainingSec = Math.ceil((this.depositCooldownMs - elapsed) / 1000);
            console.log(`[Init] Cooldown before deposit: ${remainingSec}s remaining...`);
            if (this.retryTimer) clearTimeout(this.retryTimer);
            this.retryTimer = setTimeout(() => {
              this.retryTimer = null;
              if (!this.isPaused && this.state === 'INIT') {
                this.determineInitialState();
              }
            }, 5000);
            return;
          }
          
          // Cooldown complete, proceed to deposit
          this.lockedBalanceClearedAt = 0;
          if (loopBase > baseThreshold) {
            this.transitionTo(this.depBaseState);
            return;
          } else {
            this.transitionTo(this.depQuoteState);
            return;
          }
        }
        
        console.log(`[Init] All balances (Temple & Loop) are currently empty. Funds are likely pending settlement. Waiting 10s...`);
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          if (!this.isPaused && this.state === 'INIT') {
            this.determineInitialState();
          }
        }, 10000);
        return;
        
      } catch (e) {
        console.warn(`[Init] Failed to check Loop balances for initial state. Defaulting...`);
      }
      this.transitionTo(this.depQuoteState);
    }
  }

  async transitionTo(newState) {
    if (this.state === newState) return;
    this.inFlightOrders = [];
    console.log(`\n=================================================`);
    console.log(`[Phase Shift] ${this.state}  --->  ${newState}`);
    console.log(`=================================================\n`);
    this.state = newState;
    botEvents.emit('state_update', this.state);
    this.isTransitioning = true;
    
    // Target Settlement Calculation
    if (newState === 'BUYING') {
      await this.updateTradingBalances();
      this.targetDepositAmount = 0;
    } else if (newState === 'SELLING') {
      await this.updateTradingBalances();
      this.targetDepositAmount = 0;
    } else if (newState === this.depBaseState) {
      await this.updateTradingBalances();
      console.log(`[Deposit Phase] Preparing to deposit all available ${this.baseAsset} from Loop Wallet.`);
    } else if (newState === this.depQuoteState) {
      this.averageBuyPrice = 0;
      this.totalBoughtBase = 0;
      this.totalBoughtCost = 0;
      this.saveLedger();
      await this.updateTradingBalances();
      console.log(`[Deposit Phase] Preparing to deposit all available ${this.quoteAsset} from Loop Wallet. Resetting buy price basis.`);
    }

    try {
      if (this.activeOrder) {
        await cancelOrder(this.activeOrder.order_id).catch(() => {});
        this.activeOrder = null;
      }

      if (newState === this.depBaseState) {
        const startingBalance = this.tradingBalances.base || 0;
        const result = await this.executeMaxDeposit(this.baseAsset);
        
        if (result.success) {
          // Wait strictly for the exact deposited balance to arrive in Temple before transitioning!
          const confirmed = await this.waitForDepositArrival(this.baseAsset, startingBalance, result.amount);
          
          if (confirmed) {
            this.state = 'SELLING';
            botEvents.emit('state_update', this.state);
          } else {
            console.warn(`[Warning] ${this.baseAsset} deposit submitted but didn't arrive in Temple in 3 mins. Retrying deposit sequence...`);
            this.state = 'INIT';
            if (this.retryTimer) clearTimeout(this.retryTimer);
            this.retryTimer = setTimeout(() => {
              this.retryTimer = null;
              if (!this.isPaused && this.state === 'INIT') {
                this.determineInitialState();
              }
            }, 10000);
          }
        } else {
          // Loop Wallet is empty or API failed. Wait 10s and retry checking Loop Wallet.
          console.log(`[Deposit] ${this.baseAsset} deposit failed (${result.error}). Retrying in 10s...`);
          this.state = 'INIT';
          if (this.retryTimer) clearTimeout(this.retryTimer);
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (!this.isPaused && this.state === 'INIT') {
              this.determineInitialState();
            }
          }, 10000);
        }
      }
      else if (newState === this.depQuoteState) {
        const startingBalance = this.tradingBalances.quote || 0;
        const result = await this.executeMaxDeposit(this.quoteAsset);
        
        if (result.success) {
          // Wait strictly for the exact deposited balance to arrive in Temple before transitioning!
          const confirmed = await this.waitForDepositArrival(this.quoteAsset, startingBalance, result.amount);
          
          if (confirmed) {
            this.state = 'BUYING';
            botEvents.emit('state_update', this.state);
          } else {
            console.warn(`[Warning] ${this.quoteAsset} deposit submitted but didn't arrive in Temple in 3 mins. Retrying deposit sequence...`);
            this.state = 'INIT';
            if (this.retryTimer) clearTimeout(this.retryTimer);
            this.retryTimer = setTimeout(() => {
              this.retryTimer = null;
              if (!this.isPaused && this.state === 'INIT') {
                this.determineInitialState();
              }
            }, 10000);
          }
        } else {
          console.log(`[Deposit] ${this.quoteAsset} deposit failed (${result.error}). Retrying in 10s...`);
          this.state = 'INIT';
          if (this.retryTimer) clearTimeout(this.retryTimer);
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (!this.isPaused && this.state === 'INIT') {
              this.determineInitialState();
            }
          }, 10000);
        }
      }
    } catch (e) {
      console.error(`[Transition Error] Failed during ${newState}:`, e.message);
    } finally {
      this.isTransitioning = false;
      this.evaluate();
    }
  }

  /**
   * Poll Temple trading balance every 5 seconds until `asset` reaches `minRequired`.
   * Returns true if confirmed within timeout, false otherwise
   */
  async waitForDepositArrival(asset, startingBalance, amountDeposited) {
    const timeoutMs = 180000; // 3 minutes
    const checkInterval = 5000; // Check every 5 seconds
    const start = Date.now();
    let attempt = 0;

    const minExpectedBalance = startingBalance + (amountDeposited * 0.95);
    console.log(`[Deposit/Confirm] Waiting for ${asset} to arrive in Temple trading balance...`);
    console.log(`[Deposit/Confirm] Starting balance: ${startingBalance} | Amount deposited: ${amountDeposited} | Expected target: >= ${minExpectedBalance}`);

    // Map asset name to our new balance keys
    const balanceKey = (asset === this.baseAsset) ? 'base' : (asset === this.quoteAsset) ? 'quote' : asset;

    while (Date.now() - start < timeoutMs) {
      if (this.isPaused) {
        console.log(`[Deposit/Confirm] Bot paused. Stopping deposit confirmation wait for ${asset}.`);
        return false;
      }

      await new Promise(r => setTimeout(r, checkInterval));
      await this.updateTradingBalances();

      const current = this.tradingBalances[balanceKey] || 0;
      const elapsed = Math.round((Date.now() - start) / 1000);
      attempt++;

      if (current >= minExpectedBalance) {
        console.log(`[Deposit/Confirm] ✓ Deposit confirmed! ${asset} balance has arrived: ${current} (after ${elapsed}s)`);
        return true;
      }

      console.log(`[Deposit/Confirm] ${asset} in Temple: ${current} (waiting to reach ${minExpectedBalance}). Waiting... [${elapsed}s / ${timeoutMs/1000}s]`);
    }

    console.warn(`[Deposit/Confirm] Timeout: Deposit of ${amountDeposited} ${asset} did not arrive in Temple after ${timeoutMs/1000}s.`);
    return false;
  }

  async executeMaxDeposit(asset) {
    console.log(`[Deposit] Checking Loop Wallet balance for ${asset}...`);
    const isCC = asset === 'CC' || asset === 'Amulet';
    if (isCC) {
      this.isDepositingCc = true;
    }
    try {
      let amountToDeposit = 0;
      let rawBalance = 0;

      const balances = await this.safeGetUserBalances();
      const assetData = balances.find(b => b.asset === asset || b.symbol === asset);
      
      if (assetData && assetData.available_balance) {
        rawBalance = parseFloat(assetData.available_balance);
        
        // Apply deposit reserve if this is the base asset and a reserve is configured
        if (asset === this.baseAsset && this.depositReserve > 0) {
          rawBalance = Math.max(0, rawBalance - this.depositReserve);
          if (rawBalance <= 0) {
            console.log(`[Deposit] Available ${asset} balance (${parseFloat(assetData.available_balance)}) is below the required reserve (${this.depositReserve}). Skipping deposit.`);
            return { success: false, error: 'below_reserve' };
          }
        }
        
        // Truncate to configured decimals
        const decimals = (asset === this.baseAsset) ? this.qtyDecimals : this.priceDecimals;
        const factor = Math.pow(10, decimals);
        amountToDeposit = Math.floor(rawBalance * factor) / factor;
      }

      if (amountToDeposit <= 0) {
        console.warn(`[Deposit] No ${asset} balance available in Loop Wallet to deposit.`);
        return { success: false, error: 'empty_wallet' };
      }

      // Final guard: don't deposit if bot was paused
      if (this.isPaused) {
        console.log(`[Deposit] Bot paused before deposit. Deposit aborted.`);
        return { success: false, error: 'paused' };
      }

      console.log(`[Deposit] Found ${parseFloat(assetData.available_balance)} ${asset} in Loop Wallet. Initiating V2 deposit of truncated safe amount ${amountToDeposit} ${asset} to Temple...`);
      const depositDecimals = (asset === this.baseAsset) ? this.qtyDecimals : this.priceDecimals;
      let result = await deposit(amountToDeposit.toFixed(depositDecimals), asset);
      
      if (result && result.error) {
        console.error(`[Deposit Failed] SDK returned error:`, result.error);
        
        if (String(result.error).toLowerCase().includes('insufficient')) {
          const match = String(result.error).match(/(?:You have|Have)\s+([\d.]+)/i);
          if (match) {
            const actualBalance = parseFloat(match[1]);
            const safetyMargin = (asset === this.baseAsset) ? (1 / Math.pow(10, this.qtyDecimals)) : (1 / Math.pow(10, this.priceDecimals));
            const adjustedAmount = Math.max(0, actualBalance - safetyMargin);
            const finalAdjusted = Math.floor(adjustedAmount * 1000000) / 1000000;
            
            if (finalAdjusted > 0) {
              console.log(`[Deposit Retry] Retrying deposit with adjusted safe amount: ${finalAdjusted} ${asset}...`);
              const retryResult = await deposit(finalAdjusted.toFixed(6), asset);
              if (!retryResult || !retryResult.error) {
                console.log(`[Deposit] Successfully deposited adjusted amount ${finalAdjusted} ${asset} on retry.`);
                if (isCC && this.lastLoopCcBalance !== undefined) {
                  this.lastLoopCcBalance -= finalAdjusted;
                }
                return { success: true, amount: finalAdjusted };
              }
            }
          }
        }
        return { success: false, error: result.error };
      }
      
      console.log(`[Deposit] Successfully deposited ${amountToDeposit} ${asset}.`);
      if (isCC && this.lastLoopCcBalance !== undefined) {
        this.lastLoopCcBalance -= amountToDeposit;
      }
      return { success: true, amount: amountToDeposit };
    } catch(e) {
      const errMsg = e.response?.data || e.message;
      console.error(`[Deposit Failed] Exception:`, errMsg);
      
      if (String(errMsg).toLowerCase().includes('insufficient')) {
        const match = String(errMsg).match(/(?:You have|Have)\s+([\d.]+)/i);
        if (match) {
          const actualBalance = parseFloat(match[1]);
          const safetyMargin = asset === 'CBTC' ? 0.000001 : 0.01;
          const adjustedAmount = Math.max(0, actualBalance - safetyMargin);
          const finalAdjusted = Math.floor(adjustedAmount * 10000000) / 10000000;
          
          if (finalAdjusted > 0) {
            console.log(`[Deposit Retry] Retrying deposit with adjusted safe amount: ${finalAdjusted} ${asset} (parsed from exception)...`);
            try {
              const retryResult = await deposit(finalAdjusted.toFixed(7), asset);
              if (!retryResult || !retryResult.error) {
                console.log(`[Deposit] Successfully deposited adjusted amount ${finalAdjusted} ${asset} on retry.`);
                if (isCC && this.lastLoopCcBalance !== undefined) {
                  this.lastLoopCcBalance -= finalAdjusted;
                }
                return { success: true, amount: finalAdjusted };
              }
            } catch (retryErr) {
              console.error(`[Deposit Retry Failed] Exception:`, retryErr.message);
            }
          }
        }
      }
      return { success: false, error: errMsg };
    } finally {
      if (isCC) {
        this.isDepositingCc = false;
      }
    }
  }

  updateOrderbook(data) {
    if (!data) return;
    
    // Normalize data if nested
    const payload = (data.data && data.data.bids) ? data.data : data;
    const eventType = payload.type || 'snapshot';

    if (eventType === 'snapshot') {
      this.orderbook = {
        bids: payload.bids || [],
        asks: payload.asks || []
      };
    } else if (eventType === 'update') {
      const bids = payload.bids || [];
      const asks = payload.asks || [];

      // Merge Bids
      for (const bid of bids) {
        const price = parseFloat(bid.price);
        const qty = parseFloat(bid.quantity || 0);
        
        if (qty === 0) {
          this.orderbook.bids = this.orderbook.bids.filter(b => parseFloat(b.price) !== price);
        } else {
          const existing = this.orderbook.bids.find(b => parseFloat(b.price) === price);
          if (existing) {
            existing.quantity = qty;
          } else {
            this.orderbook.bids.push({ price, quantity: qty });
          }
        }
      }

      // Merge Asks
      for (const ask of asks) {
        const price = parseFloat(ask.price);
        const qty = parseFloat(ask.quantity || 0);
        
        if (qty === 0) {
          this.orderbook.asks = this.orderbook.asks.filter(a => parseFloat(a.price) !== price);
        } else {
          const existing = this.orderbook.asks.find(a => parseFloat(a.price) === price);
          if (existing) {
            existing.quantity = qty;
          } else {
            this.orderbook.asks.push({ price, quantity: qty });
          }
        }
      }
    }

    // Always sort bids in descending order (highest price first)
    this.orderbook.bids.sort((a, b) => parseFloat(b.price) - parseFloat(a.price));
    // Always sort asks in ascending order (lowest price first)
    this.orderbook.asks.sort((a, b) => parseFloat(a.price) - parseFloat(b.price));

    this.evaluate();
  }

  /**
   * Fetch Temple Canton ticker and return last price as Temple's live price.
   * Returns null if ticker is unavailable.
   */
  async getOrderbookMidprice() {
    try {
      const res = await getTicker(this.symbol);
      const lastPrice = res?.ticker?.last_price || res?.last_price;

      if (!lastPrice) {
        console.warn('[Temple Price] No last price found in ticker, falling back...');
        return null;
      }

      const price = parseFloat(lastPrice);
      botEvents.emit('orderbook_midprice', { midprice: price, bestBid: price, bestAsk: price });
      return price;
    } catch (e) {
      console.warn('[Temple Price] Failed to fetch ticker:', e.message);
      return null;
    }
  }

  handleUserOrderUpdate(order) {
    this.orderInFlight = false; // Always clear in-flight status when receiving WS updates
    this.lastSubmittedOrderTime = 0; // Clear submission lag filter on any active update

    if (order.status === 'open' || order.status === 'pending') {
      this.activeOrder = order;
    } else if (order.status === 'filled') {
      if (this.activeOrder && this.activeOrder.order_id === order.order_id) {
        this.activeOrder = null;
      }
      
      const fillPrice = parseFloat(order.price || 0);
      const fillQty = parseFloat(order.quantity || 0);
      if (order.side && order.side.toLowerCase() === 'buy' && fillPrice > 0 && fillQty > 0) {
        this.totalBoughtBase += fillQty;
        this.totalBoughtCost += fillPrice * fillQty;
        this.averageBuyPrice = this.totalBoughtCost / this.totalBoughtBase;
        console.log(`[Decision Engine] Recorded Buy Fill: ${fillQty} ${this.baseAsset} @ ${fillPrice} ${this.quoteAsset}. New Average Buy Price: ${this.averageBuyPrice.toFixed(this.priceDecimals)} ${this.quoteAsset}`);
        this.saveLedger();
      }

      this.successfulTrades++;
      botEvents.emit('stats_update', { successfulTrades: this.successfulTrades });
      this.activeOrderPlacedAt = 0; // Reset stale timer on fill
      this.pollTrades().catch(() => {});
      this.evaluate(); // Trigger next order immediately
    } else if (order.status === 'cancelled' || order.status === 'rejected') {
      if (this.activeOrder && this.activeOrder.order_id === order.order_id) {
        this.activeOrder = null;
      }
      this.activeOrderPlacedAt = 0; // Reset stale timer on cancel
      this.pollTrades().catch(() => {});
      this.evaluate(); // Trigger next order immediately
    }
  }

  async evaluate() {
    if (this.isPaused) return;
    if (this.isTransitioning) return;
    if (this.orderInFlight) return;
    if (this.state === 'INIT' || this.state === this.depBaseState || this.state === this.depQuoteState) return;

    // Rate Limit check based on ordersPerMinute configuration
    const now = Date.now();
    if (now - this.lastOrderTime < this.evaluationIntervalMs) {
      if (!this.reEvaluateTimer) {
        this.reEvaluateTimer = setTimeout(() => {
          this.reEvaluateTimer = null;
          this.evaluate();
        }, this.evaluationIntervalMs - (now - this.lastOrderTime));
      }
      return;
    }

    this.isTransitioning = true;

    try {
      // 1. Fetch all open orders on the exchange directly ONCE to prevent leaks & rate limit spamming
      const openOrdersRaw = await getActiveOrders({ symbol: this.symbol }).catch(() => null);
      if (!openOrdersRaw || openOrdersRaw.error) {
        console.warn(`[Decision Engine] Failed to fetch active orders (likely rate limited). Skipping evaluation tick to prevent deadlocks...`);
        this.isTransitioning = false;
        return;
      }
      let openOrders = [];
      if (Array.isArray(openOrdersRaw)) {
        openOrders = openOrdersRaw;
      } else if (openOrdersRaw && Array.isArray(openOrdersRaw.orders)) {
        openOrders = openOrdersRaw.orders;
      }

      // Clean up in-flight orders that have been registered or timed out
      const nowTs = Date.now();
      this.inFlightOrders = this.inFlightOrders.filter(inFlight => {
        if (nowTs - inFlight.timestamp > 15000) return false;
        const isRegistered = openOrders.some(open => 
          open.side.toLowerCase() === inFlight.side.toLowerCase() && 
          Math.abs(parseFloat(open.price) - inFlight.price) < 0.1 &&
          Math.abs(parseFloat(open.quantity) - inFlight.quantity) < 0.00001
        );
        if (isRegistered) return false;
        return true;
      });

      // Check for pump/dump status to enforce:
      // 1. Block BUY on rapid pump
      // 2. Block SELL on rapid dump
      const guard = this.detectPumpDump();
      const enforceGuard = config.GUARD_ENABLED !== false;
      guard.enabled = enforceGuard;
      
      this.lastGuardStatus = guard; // Ensure it is updated on evaluation
      botEvents.emit('pump_dump_status', guard);

      if (enforceGuard && guard.isPump && this.state === 'BUYING') {
        console.log(`[SYS ] PUMP DETECTED (+${guard.percentChange.toFixed(3)}% / +$${guard.absoluteChange.toFixed(2)} USD in ${guard.durationSec.toFixed(1)}s) -> BUY blocked`);
        
        const ourBuyOrders = openOrders.filter(o => o.side && o.side.toLowerCase() === 'buy');

        if (ourBuyOrders.length > 0) {
          console.log(`[SYS ] Cancelling ${ourBuyOrders.length} active buy order(s) due to PUMP...`);
          this.orderInFlight = true;
          for (const orderToCancel of ourBuyOrders) {
            await cancelOrder(orderToCancel.order_id).catch(() => {});
          }
          this.activeOrder = null;
          this.orderInFlight = false;
        }

        this.isTransitioning = false;
        return;
      }

      if (enforceGuard && guard.isDump && this.state === 'SELLING') {
        console.log(`[SYS ] DUMP DETECTED (${guard.percentChange.toFixed(3)}% / -$${Math.abs(guard.absoluteChange).toFixed(2)} USD in ${guard.durationSec.toFixed(1)}s) -> SELL blocked`);

        const ourSellOrders = openOrders.filter(o => o.side && o.side.toLowerCase() === 'sell');

        if (ourSellOrders.length > 0) {
          console.log(`[SYS ] Cancelling ${ourSellOrders.length} active sell order(s) due to DUMP...`);
          this.orderInFlight = true;
          for (const orderToCancel of ourSellOrders) {
            await cancelOrder(orderToCancel.order_id).catch(() => {});
          }
          this.activeOrder = null;
          this.orderInFlight = false;
        }

        this.isTransitioning = false;
        return;
      }
      // 2. Fetch active orderbook from REST API (omit precision to preserve native pair decimals)
      const obRaw = await getOrderBook(this.symbol).catch(() => null);
      const ob = obRaw?.orderbook || (obRaw && !obRaw.error && (obRaw.bids || obRaw.asks) ? obRaw : null);
      if (ob && !obRaw?.error) {
        this.orderbook = {
          bids: ob.bids || [],
          asks: ob.asks || []
        };
      }

      let bids = [...(this.orderbook.bids || [])];
      let asks = [...(this.orderbook.asks || [])];

      // Sort orderbook to guarantee correct descending bid and ascending ask prices
      bids.sort((a, b) => parseFloat(b.price) - parseFloat(a.price));
      asks.sort((a, b) => parseFloat(a.price) - parseFloat(b.price));

      // Deduct all our open orders from the orderbook to get the real best bid/ask
      for (const ourOrder of openOrders) {
        const ourPrice = parseFloat(ourOrder.price);
        const ourQty = parseFloat(ourOrder.quantity || 0);

        bids = bids.map(b => {
          if (parseFloat(b.price) === ourPrice) {
            return { price: b.price, quantity: Math.max(0, parseFloat(b.quantity || 0) - ourQty) };
          }
          return b;
        }).filter(b => parseFloat(b.quantity) > 0.000001);

        asks = asks.map(a => {
          if (parseFloat(a.price) === ourPrice) {
            return { price: a.price, quantity: Math.max(0, parseFloat(a.quantity || 0) - ourQty) };
          }
          return a;
        }).filter(a => parseFloat(a.quantity) > 0.000001);
      }

      // ==================== EXTERNAL LIQUIDITY CHECK ====================
      // Check if there is any external liquidity (other participants' orders) in the book
      if (bids.length === 0 || asks.length === 0) {
        console.warn(`[Guardrail] Orderbook lacks external liquidity for ${this.symbol} (Bids: ${bids.length}, Asks: ${asks.length}). Waiting for external participants to return...`);
        
        this.orderInFlight = true;
        const activeOrders = openOrders.filter(o => o.symbol === this.symbol);
        if (activeOrders.length > 0) {
          console.log(`[Guardrail] Cancelling ${activeOrders.length} active order(s) for safety...`);
          for (const o of activeOrders) {
            await cancelOrder(o.order_id).catch(() => {});
          }
          this.activeOrder = null;
        }
        this.orderInFlight = false;
        this.isTransitioning = false;
        return;
      }
      // ==================================================================

      const oraclePrice = this.oracle ? this.oracle.getPrice() : null;
      let currentMode  = pricingMode.mode;

      // Force orderbook mode if oracle is not available for this pair
      if (!this.oracle) {
        currentMode = 'orderbook';
      }

      // If the strategy has an oracle configured, we MUST have a valid oracle price to trade in any mode.
      if (this.oracle && (!oraclePrice || oraclePrice <= 0)) {
        console.warn(`[Evaluate] Oracle price is unavailable for ${this.symbol}. Trading halted for safety.`);
        this.isTransitioning = false;
        return;
      }

      let targetBid, targetAsk;

      if (currentMode === 'orderbook') {
        let bestBid = bids[0]?.price ? parseFloat(bids[0].price) : null;
        let bestAsk = asks[0]?.price ? parseFloat(asks[0].price) : null;

        // 1% Deviation Guard: If the best bid/ask is >1% away from the oracle price,
        // it means the orderbook is completely illiquid/empty or deviated.
        if (oraclePrice && oraclePrice > 0) {
          const deviationLimit = config.MAX_SPREAD_FROM_ORACLE || 0.01;
          if (bestBid && (bestBid < oraclePrice * (1 - deviationLimit) || bestBid > oraclePrice * (1 + deviationLimit))) {
            console.log(`[Mode: TEMPLE ORDERBOOK] Best Bid $${bestBid.toLocaleString()} has >${(deviationLimit * 100).toFixed(1)}% deviation from Oracle $${oraclePrice.toLocaleString()}. Ignoring.`);
            bestBid = null;
          }
          if (bestAsk && (bestAsk < oraclePrice * (1 - deviationLimit) || bestAsk > oraclePrice * (1 + deviationLimit))) {
            console.log(`[Mode: TEMPLE ORDERBOOK] Best Ask $${bestAsk.toLocaleString()} has >${(deviationLimit * 100).toFixed(1)}% deviation from Oracle $${oraclePrice.toLocaleString()}. Ignoring.`);
            bestAsk = null;
          }
        }

        if (!bestBid || !bestAsk) { 
          console.log(`[Evaluate] Best bid/ask deviated too far from oracle or is unavailable for ${this.symbol}. Waiting for normal conditions...`);
          this.isTransitioning = false; 
          return; 
        }

        targetBid = this.roundPriceDown(bestBid);   // Match the highest bid level exactly
        targetAsk = this.roundPriceUp(bestAsk);    // Match the lowest ask level exactly

        console.log(`[Mode: TEMPLE ORDERBOOK][State: ${this.state}][Paused: ${this.isPaused}] Best Bid (excl. ours): ${bestBid} → Buy: ${targetBid} | Best Ask (excl. ours): ${bestAsk} → Sell: ${targetAsk}`);

        // Emit updated event for the dashboard display
        botEvents.emit('orderbook_midprice', {
          bestBid: bestBid,
          bestAsk: bestAsk,
          targetBid: targetBid,
          targetAsk: targetAsk,
          midprice: (bestBid + bestAsk) / 2
        });
      } else {
        // Oracle mode
        const baseBid = oraclePrice - spreadConfig.buyOffset;
        const baseAsk = oraclePrice + spreadConfig.sellOffset;
        targetBid = this.roundPriceDown(baseBid);
        targetAsk = this.roundPriceUp(baseAsk);
      }

      // Final price checks
      if (!targetBid || !targetAsk) {
        // For fixed-price pairs, use fixed prices even if orderbook/oracle is unavailable
        if (this.fixedBuyPrice && this.fixedSellPrice) {
          targetBid = this.fixedSellPrice;
          targetAsk = this.fixedBuyPrice;
        } else {
          this.isTransitioning = false;
          return;
        }
      }

      // Fixed pricing override for market-making pairs (e.g. USDCx/USDA)
      // BUYING code uses targetAsk, SELLING code uses targetBid (aggressive mode)
      // So: targetAsk = fixedBuyPrice, targetBid = fixedSellPrice
      if (this.fixedBuyPrice) targetAsk = this.fixedBuyPrice;
      if (this.fixedSellPrice) targetBid = this.fixedSellPrice;

      // ==================== GUARDRAILS LAYER ====================
      // Guardrail 1: Peg & Spread Guard for stablecoin pairs (e.g. SBC/USDCx)
      if (this.isStablecoin) {
        const minPeg = 0.9995;
        const maxPeg = 1.0005;
        const maxStableSpread = 0.0005; // Maximum 0.0005 distance in orderbook
        
        const currentSpread = targetAsk - targetBid;
        
        if (targetBid < minPeg || targetBid > maxPeg || targetAsk < minPeg || targetAsk > maxPeg || currentSpread > maxStableSpread) {
          console.warn(`[Guardrail] Stablecoin guard triggered for ${this.symbol}! Target Bid: ${targetBid}, Target Ask: ${targetAsk}, Distance: ${currentSpread.toFixed(4)} (Max Allowed Distance: ${maxStableSpread}). Safe Peg Bounds: [${minPeg}, ${maxPeg}]. Aborting trade execution.`);
          
          this.orderInFlight = true;
          const activeOrders = openOrders.filter(o => o.symbol === this.symbol);
          if (activeOrders.length > 0) {
            console.log(`[Guardrail] Cancelling ${activeOrders.length} active order(s) for safety...`);
            for (const o of activeOrders) {
              await cancelOrder(o.order_id).catch(() => {});
            }
            this.activeOrder = null;
          }
          this.orderInFlight = false;
          this.isTransitioning = false;
          return;
        }
      }

      // Guardrail 2: Oracle Deviation Guard
      if (oraclePrice && oraclePrice > 0) {
        const deviationLimit = config.MAX_SPREAD_FROM_ORACLE || 0.01;
        const bidDev = Math.abs(targetBid - oraclePrice) / oraclePrice;
        const askDev = Math.abs(targetAsk - oraclePrice) / oraclePrice;
        if (bidDev > deviationLimit || askDev > deviationLimit) {
          console.warn(`[Guardrail] Oracle deviation guard triggered for ${this.symbol}! Bid deviation: ${(bidDev * 100).toFixed(3)}%, Ask deviation: ${(askDev * 100).toFixed(3)}% (Limit: ${(deviationLimit * 100).toFixed(3)}%). Oracle: ${oraclePrice}, Target Bid: ${targetBid}, Target Ask: ${targetAsk}. Aborting trade execution.`);
          
          this.orderInFlight = true;
          const activeOrders = openOrders.filter(o => o.symbol === this.symbol);
          if (activeOrders.length > 0) {
            console.log(`[Guardrail] Cancelling ${activeOrders.length} active order(s) for safety...`);
            for (const o of activeOrders) {
              await cancelOrder(o.order_id).catch(() => {});
            }
            this.activeOrder = null;
          }
          this.orderInFlight = false;
          this.isTransitioning = false;
          return;
        }
      }

      // Guardrail 3: Spread Guard for non-stablecoins
      if (!this.isStablecoin) {
        const midPrice = (targetAsk + targetBid) / 2;
        if (midPrice > 0) {
          const spreadPercent = (targetAsk - targetBid) / midPrice;
          const maxSpread = 0.01; // 1% for other pairs
          
          if (spreadPercent > maxSpread) {
            console.warn(`[Guardrail] Spread guard triggered for ${this.symbol}! Spread: ${(spreadPercent * 100).toFixed(2)}% (Max allowed: ${(maxSpread * 100).toFixed(2)}%). Target Bid: ${targetBid}, Target Ask: ${targetAsk}. Aborting trade execution.`);
            
            this.orderInFlight = true;
            const activeOrders = openOrders.filter(o => o.symbol === this.symbol);
            if (activeOrders.length > 0) {
              console.log(`[Guardrail] Cancelling ${activeOrders.length} active order(s) for safety...`);
              for (const o of activeOrders) {
                await cancelOrder(o.order_id).catch(() => {});
              }
              this.activeOrder = null;
            }
            this.orderInFlight = false;
            this.isTransitioning = false;
            return;
          }
        }
      }
      // ==========================================================

      if (this.state === 'BUYING') {
        const requiredQuote = targetAsk * this.minOrderSize;
        const ourBuyOrders = openOrders.filter(o => o.side && o.side.toLowerCase() === 'buy');

        // Calculate virtual unlocked USDA balance to handle parallel high-frequency order placement
        const inFlightBuyCost = this.inFlightOrders
          .filter(o => o.side === 'buy')
          .reduce((sum, o) => sum + o.price * o.quantity, 0);
        const virtual_quote_unlocked = Math.max(0, this.tradingBalances.quote_unlocked - inFlightBuyCost);

        // Cancel buy orders that are stale OR no longer matching the target ask price (shifted by >= 1 tick)
        const now = Date.now();
        const tickSize = this.priceDecimals === 0 ? 1 : parseFloat((1 / Math.pow(10, this.priceDecimals)).toFixed(this.priceDecimals));
        const staleOrOutOfPriceBuys = ourBuyOrders.filter(o => {
          const orderAge = now - Date.parse(o.created_at);
          const isStale = orderAge > this.orderStaleTimeout;
          const isOutOfPrice = Math.abs(parseFloat(o.price) - targetAsk) >= (tickSize * 0.99);
          return isStale || isOutOfPrice;
        });

        if (staleOrOutOfPriceBuys.length > 0) {
          console.log(`[Phase: BUYING] Found ${staleOrOutOfPriceBuys.length} non-matching or stale buy order(s). Auto-cancelling to track target price $${targetAsk}...`);
          this.orderInFlight = true;
          for (const orderToCancel of staleOrOutOfPriceBuys) {
            await cancelOrder(orderToCancel.order_id).catch(() => {});
          }
          this.orderInFlight = false;
          await this.updateTradingBalances(); // Refresh balances after cancels
        }

        // Only place a new order if we have enough unlocked balance!
        if (virtual_quote_unlocked < requiredQuote) {
          const activeBuyCount = ourBuyOrders.length + this.inFlightOrders.filter(o => o.side === 'buy').length;
          
          if (activeBuyCount > 0) {
            console.log(`[Phase: BUYING] Unlocked ${this.quoteAsset} is low (Virtual: ${virtual_quote_unlocked.toFixed(this.priceDecimals)}, Real: ${this.tradingBalances.quote_unlocked.toFixed(this.priceDecimals)}), waiting for ${activeBuyCount} active buy order(s) to fill or go stale...`);
            this.isTransitioning = false;
            return;
          }

          // Fetch a fresh balance from the REST API to ensure we don't act on stale cached data
          await this.updateTradingBalances();

          // Re-calculate virtual unlocked quote balance after refresh
          const refreshed_inFlightBuyCost = this.inFlightOrders
            .filter(o => o.side === 'buy')
            .reduce((sum, o) => sum + o.price * o.quantity, 0);
          const refreshed_virtual_quote = Math.max(0, this.tradingBalances.quote_unlocked - refreshed_inFlightBuyCost);

          // If we now have enough unlocked quote, we must NOT transition!
          if (refreshed_virtual_quote >= requiredQuote) {
            console.log(`[Phase: BUYING] Refreshed ${this.quoteAsset} unlocked (${refreshed_virtual_quote.toFixed(this.priceDecimals)}) is sufficient. Resuming BUYING...`);
            this.isTransitioning = false;
            return;
          }

          // Wait until Temple locked balances are cleared before changing phase
          const baseLockedThreshold = this.baseAsset === 'CBTC' ? 0.00001 : 0.1;
          if (this.tradingBalances.quote_locked > 1.0 || this.tradingBalances.base_locked > baseLockedThreshold) {
            console.log(`[Phase: BUYING] Waiting for Temple locked balances to clear... (Exchange Locked: ${this.quoteAsset}=${this.tradingBalances.quote_locked.toFixed(4)}, ${this.baseAsset}=${this.tradingBalances.base_locked.toFixed(6)})`);
            this.lockedBalanceClearedAt = 0; // Reset cooldown timer while locked
            this.isTransitioning = false;
            return;
          }

          // 20-second cooldown after Temple locked balance hits 0
          if (this.lockedBalanceClearedAt === 0) {
            this.lockedBalanceClearedAt = Date.now();
            console.log(`[Phase: BUYING] Temple locked balances cleared! Starting 20-second cooldown before changing phase...`);
            this.isTransitioning = false;
            return;
          }
          const elapsedSinceClear = Date.now() - this.lockedBalanceClearedAt;
          if (elapsedSinceClear < this.depositCooldownMs) {
            const remainingSec = Math.ceil((this.depositCooldownMs - elapsedSinceClear) / 1000);
            console.log(`[Phase: BUYING] Cooldown before phase change: ${remainingSec}s remaining...`);
            this.isTransitioning = false;
            return;
          }

          // Cooldown finished: change phase
          this.lockedBalanceClearedAt = 0; // Reset for next cycle

          // Shortcut: If we already have enough base asset in Temple to sell, transition directly to SELLING
          if (this.tradingBalances.base_unlocked >= this.minOrderSize) {
            console.log(`[Phase: BUYING] Depleted ${this.quoteAsset} but found sufficient ${this.baseAsset} in Temple balance (${this.tradingBalances.base_unlocked.toFixed(this.qtyDecimals)}). Transitioning directly to SELLING...`);
            this.isTransitioning = false;
            await this.transitionTo('SELLING');
            return;
          }

          // Otherwise, transition to deposit base asset from Loop Wallet
          console.log(`[Phase: BUYING] ${this.quoteAsset} depleted & 20-s cooldown complete. Transitioning to ${this.depBaseState}...`);
          this.isTransitioning = false;
          await this.transitionTo(this.depBaseState);
          return;
        }

        let qtyToPlace = this.minOrderSize;
        let finalBuyPrice = targetAsk;
        if (virtual_quote_unlocked < 2 * requiredQuote) {
          // This is the last buy order! Spend all remaining quote to avoid leaving dust.
          const qtyFactor = Math.pow(10, this.qtyDecimals);
          const targetVal = Math.round(virtual_quote_unlocked * qtyFactor);
          let foundPerfect = false;

          // For stablecoin pairs, enforce strict peg bounds on the search range
          const isStablePair = this.isStablecoin;
          const pegMin = isStablePair ? 0.9995 : -Infinity;
          const pegMax = isStablePair ? 1.0005 : Infinity;
          
          // Search for a price p within +/- 300 ticks of targetAsk to get a perfect divisor/match
          const tickInterval = this.priceDecimals === 0 ? 1 : (1 / Math.pow(10, this.priceDecimals));
          for (let offset = 0; offset <= 300; offset++) {
            for (const sign of [1, -1]) {
              const p = targetAsk + (offset * tickInterval * sign);
              if (p <= 0) continue;
              // Hard clamp: skip prices outside peg bounds for stablecoin pairs
              if (p < pegMin || p > pegMax) continue;
              const n = Math.round(targetVal / p);
              const qty = n / qtyFactor;
              if (qty >= (1 / qtyFactor)) {
                const actualCost = p * qty;
                if (Math.abs(actualCost - virtual_quote_unlocked) < 0.000001) {
                  qtyToPlace = qty;
                  finalBuyPrice = p;
                  foundPerfect = true;
                  break;
                }
              }
            }
            if (foundPerfect) break;
          }
          
          if (!foundPerfect) {
            // Fallback to standard rounding if no perfect match found within range
            const maxPossibleQty = Math.floor((virtual_quote_unlocked / targetAsk) * qtyFactor) / qtyFactor;
            if (maxPossibleQty >= (1 / qtyFactor)) {
              qtyToPlace = maxPossibleQty;
            }
          }

          // Final safety check: abort if finalBuyPrice is outside stablecoin peg bounds
          if (isStablePair && (finalBuyPrice < pegMin || finalBuyPrice > pegMax)) {
            console.warn(`[Guardrail] Last-order finalBuyPrice ${finalBuyPrice} is outside stablecoin peg bounds [${pegMin}, ${pegMax}]. Aborting order to protect peg.`);
            this.isTransitioning = false;
            return;
          }

          console.log(`[Phase: BUYING] Last order detected! Spending all remaining ${this.quoteAsset}. Price adjusted to ${finalBuyPrice} (from ${targetAsk}), Qty: ${qtyToPlace} ${this.baseAsset} (Cost: ${(finalBuyPrice * qtyToPlace).toFixed(this.priceDecimals)} ${this.quoteAsset}, Remaining Virtual: ${(virtual_quote_unlocked - finalBuyPrice * qtyToPlace).toFixed(this.priceDecimals)})`);
        }

        console.log(`[Phase: BUYING][${currentMode.toUpperCase()}] Placing Buy @ ${finalBuyPrice} for ${qtyToPlace} ${this.baseAsset}`);
        this.lastOrderTime = Date.now();
        this.orderInFlight = true;
        try {
          const newBid = await createOrderRequest({ symbol: this.symbol, side: 'buy', quantity: qtyToPlace, price: finalBuyPrice, order_type: 'limit' });
          if (newBid && newBid.error) {
            console.error(`[Phase: BUYING] Order Failed:`, JSON.stringify(newBid.message));
            this.orderInFlight = false;
            if (qtyToPlace < this.minOrderSize) {
              console.log(`[Phase: BUYING] Dust order failed. Skipping dust cleanup...`);
              this.orderInFlight = false;
              await this.updateTradingBalances();
              if (this.tradingBalances.quote_locked > 0.01 || this.tradingBalances.base_locked > 0.000001) {
                console.log(`[Phase: BUYING] Dust order failed, but locked balances still exist (Locked ${this.quoteAsset}: ${this.tradingBalances.quote_locked.toFixed(4)}, Locked ${this.baseAsset}: ${this.tradingBalances.base_locked.toFixed(6)}). Waiting for locked balances to clear...`);
                this.isTransitioning = false;
                return;
              }
              console.log(`[Phase: BUYING] Dust order failed and no locked balances remaining. Transitioning to ${this.depBaseState}...`);
              this.isTransitioning = false;
              await this.transitionTo(this.depBaseState);
              return;
            }
            if (String(newBid.code || newBid.message || '').toLowerCase().includes('insufficient_fee_balance')) {
              console.error(`[Fee System] ❌ Insufficient prepaid ${this.tradingBalances.feeAsset} fee balance on Temple! Top up your prepaid fee balance before resuming.`);
              this.isTransitioning = false;
              await this.pause();
              return;
            }
            if (JSON.stringify(newBid.message).includes('insufficient_balance')) {
              await this.updateTradingBalances();
            }
          } else if (newBid && newBid.order_id) {
            this.lastSubmittedOrderTime = Date.now();
            this.activeOrder = newBid;
            this.activeOrder.price = finalBuyPrice;
            this.inFlightOrders.push({ side: 'buy', quantity: qtyToPlace, price: finalBuyPrice, timestamp: Date.now() });
            this.orderInFlight = false;
          } else {
            this.orderInFlight = false;
          }
        } catch (err) { 
          console.error(`[Phase: BUYING] Order Failed:`, err.message); 
          this.orderInFlight = false;
          if (qtyToPlace < this.minOrderSize) {
            console.log(`[Phase: BUYING] Dust order exception. Skipping dust cleanup...`);
            this.orderInFlight = false;
            await this.updateTradingBalances();
            if (this.tradingBalances.quote_locked > 0.01 || this.tradingBalances.base_locked > 0.000001) {
              console.log(`[Phase: BUYING] Dust order exception, but locked balances still exist. Waiting for locked balances to clear...`);
              this.isTransitioning = false;
              return;
            }
            console.log(`[Phase: BUYING] Dust order exception and no locked balances remaining. Transitioning to ${this.depBaseState}...`);
            this.isTransitioning = false;
            await this.transitionTo(this.depBaseState);
            return;
          }
        }
      } 
      else if (this.state === 'SELLING') {


        const ourSellOrders = openOrders.filter(o => o.side && o.side.toLowerCase() === 'sell');

        // Calculate virtual unlocked base balance to handle parallel high-frequency order placement
        const inFlightSellQty = this.inFlightOrders
          .filter(o => o.side === 'sell')
          .reduce((sum, o) => sum + o.quantity, 0);
        const virtual_base_unlocked = Math.max(0, this.tradingBalances.base_unlocked - inFlightSellQty);

        // Cancel sell orders that are stale OR no longer matching the target bid price (shifted by >= 1 tick)
        const now = Date.now();
        const tickSize = this.priceDecimals === 0 ? 1 : parseFloat((1 / Math.pow(10, this.priceDecimals)).toFixed(this.priceDecimals));
        const staleOrOutOfPriceSells = ourSellOrders.filter(o => {
          const orderAge = now - Date.parse(o.created_at);
          const isStale = orderAge > this.orderStaleTimeout;
          const isOutOfPrice = Math.abs(parseFloat(o.price) - targetBid) >= (tickSize * 0.99);
          return isStale || isOutOfPrice;
        });

        if (staleOrOutOfPriceSells.length > 0) {
          console.log(`[Phase: SELLING] Found ${staleOrOutOfPriceSells.length} non-matching or stale sell order(s). Auto-cancelling to track target price $${targetBid}...`);
          this.orderInFlight = true;
          for (const orderToCancel of staleOrOutOfPriceSells) {
            await cancelOrder(orderToCancel.order_id).catch(() => {});
          }
          this.orderInFlight = false;
          await this.updateTradingBalances(); // Refresh balances after cancels
        }

        // Only place a new order if we have enough unlocked balance!
        if (virtual_base_unlocked < this.minOrderSize) {
          const activeSellCount = ourSellOrders.length + this.inFlightOrders.filter(o => o.side === 'sell').length;
          
          if (activeSellCount > 0) {
            console.log(`[Phase: SELLING] Unlocked ${this.baseAsset} is low (Virtual: ${virtual_base_unlocked.toFixed(this.qtyDecimals)}, Real: ${this.tradingBalances.base_unlocked.toFixed(this.qtyDecimals)}), waiting for ${activeSellCount} active sell order(s) to fill or go stale...`);
            this.isTransitioning = false;
            return;
          }

          // Fetch a fresh balance from the REST API to ensure we don't act on stale cached data
          await this.updateTradingBalances();

          // Re-calculate virtual unlocked base balance after refresh
          const refreshed_inFlightSellQty = this.inFlightOrders
            .filter(o => o.side === 'sell')
            .reduce((sum, o) => sum + o.quantity, 0);
          const refreshed_virtual_base = Math.max(0, this.tradingBalances.base_unlocked - refreshed_inFlightSellQty);

          // If we now have enough unlocked base, we must NOT transition!
          if (refreshed_virtual_base >= this.minOrderSize) {
            console.log(`[Phase: SELLING] Refreshed ${this.baseAsset} unlocked (${refreshed_virtual_base.toFixed(this.qtyDecimals)}) is sufficient. Resuming SELLING...`);
            this.isTransitioning = false;
            return;
          }

          // Wait until Temple locked balances are cleared before changing phase
          const baseLockedThreshold = this.baseAsset === 'CBTC' ? 0.00001 : 0.1;
          if (this.tradingBalances.quote_locked > 1.0 || this.tradingBalances.base_locked > baseLockedThreshold) {
            console.log(`[Phase: SELLING] Waiting for Temple locked balances to clear... (Exchange Locked: ${this.quoteAsset}=${this.tradingBalances.quote_locked.toFixed(4)}, ${this.baseAsset}=${this.tradingBalances.base_locked.toFixed(6)})`);
            this.lockedBalanceClearedAt = 0; // Reset cooldown timer while locked
            this.isTransitioning = false;
            return;
          }

          // 20-second cooldown after Temple locked balance hits 0
          if (this.lockedBalanceClearedAt === 0) {
            this.lockedBalanceClearedAt = Date.now();
            console.log(`[Phase: SELLING] Temple locked balances cleared! Starting 20-second cooldown before changing phase...`);
            this.isTransitioning = false;
            return;
          }
          const elapsedSinceClearSell = Date.now() - this.lockedBalanceClearedAt;
          if (elapsedSinceClearSell < this.depositCooldownMs) {
            const remainingSec = Math.ceil((this.depositCooldownMs - elapsedSinceClearSell) / 1000);
            console.log(`[Phase: SELLING] Cooldown before phase change: ${remainingSec}s remaining...`);
            this.isTransitioning = false;
            return;
          }

          // Cooldown finished: change phase
          this.lockedBalanceClearedAt = 0; // Reset for next cycle

          // Shortcut: If we already have enough quote asset in Temple to buy, transition directly to BUYING
          const requiredQuote = targetAsk * this.minOrderSize;
          if (this.tradingBalances.quote_unlocked >= requiredQuote) {
            console.log(`[Phase: SELLING] Depleted ${this.baseAsset} but found sufficient ${this.quoteAsset} in Temple balance (${this.tradingBalances.quote_unlocked.toFixed(this.priceDecimals)}). Transitioning directly to BUYING...`);
            this.isTransitioning = false;
            await this.transitionTo('BUYING');
            return;
          }

          // Otherwise, transition to deposit quote asset from Loop Wallet
          console.log(`[Phase: SELLING] ${this.baseAsset} depleted & 20-s cooldown complete. Transitioning to ${this.depQuoteState}...`);
          this.isTransitioning = false;
          await this.transitionTo(this.depQuoteState);
          return;
        }

        let qtyToPlace = this.minOrderSize;
        if (virtual_base_unlocked < 2 * this.minOrderSize) {
          // This is the last sell order! Sell all remaining base asset to avoid leaving dust.
          const maxPossibleQty = this.truncateQty(virtual_base_unlocked);
          if (maxPossibleQty >= (1 / Math.pow(10, this.qtyDecimals))) {
            qtyToPlace = maxPossibleQty;
            console.log(`[Phase: SELLING] Last order detected! Selling all remaining ${this.baseAsset}. Calculated qty: ${qtyToPlace} ${this.baseAsset} (instead of standard ${this.minOrderSize})`);
          }
        }

        console.log(`[Phase: SELLING][${currentMode.toUpperCase()}] Placing Sell @ ${targetBid} for ${qtyToPlace} ${this.baseAsset}`);
        this.lastOrderTime = Date.now();
        this.orderInFlight = true;
        try {
          const newAsk = await createOrderRequest({ symbol: this.symbol, side: 'sell', quantity: qtyToPlace, price: targetBid, order_type: 'limit' });
          if (newAsk && newAsk.error) {
            console.error(`[Phase: SELLING] Order Failed:`, JSON.stringify(newAsk.message));
            this.orderInFlight = false;
            if (qtyToPlace < this.minOrderSize) {
              console.log(`[Phase: SELLING] Dust order failed. Skipping dust cleanup...`);
              this.orderInFlight = false;
              await this.updateTradingBalances();
              if (this.tradingBalances.quote_locked > 0.01 || this.tradingBalances.base_locked > 0.000001) {
                console.log(`[Phase: SELLING] Dust order failed, but locked balances still exist (Locked ${this.quoteAsset}: ${this.tradingBalances.quote_locked.toFixed(this.priceDecimals)}, Locked ${this.baseAsset}: ${this.tradingBalances.base_locked.toFixed(this.qtyDecimals)}). Waiting for locked balances to clear...`);
                this.isTransitioning = false;
                return;
              }
              console.log(`[Phase: SELLING] Dust order failed and no locked balances remaining. Transitioning to ${this.depQuoteState}...`);
              this.isTransitioning = false;
              await this.transitionTo(this.depQuoteState);
              return;
            }
            if (String(newAsk.code || newAsk.message || '').toLowerCase().includes('insufficient_fee_balance')) {
              console.error(`[Fee System] ❌ Insufficient prepaid ${this.tradingBalances.feeAsset} fee balance on Temple! Top up your prepaid fee balance before resuming.`);
              this.isTransitioning = false;
              await this.pause();
              return;
            }
            if (JSON.stringify(newAsk.message).includes('insufficient_balance')) {
              await this.updateTradingBalances();
            }
          } else if (newAsk && newAsk.order_id) {
            this.lastSubmittedOrderTime = Date.now();
            this.activeOrder = newAsk;
            this.activeOrder.price = targetBid;
            this.inFlightOrders.push({ side: 'sell', quantity: qtyToPlace, price: targetBid, timestamp: Date.now() });
            this.orderInFlight = false;
          } else {
            this.orderInFlight = false;
          }
        } catch (err) { 
          console.error(`[Phase: SELLING] Order Failed:`, err.message); 
          this.orderInFlight = false;
          if (qtyToPlace < this.minOrderSize) {
            console.log(`[Phase: SELLING] Dust order exception. Skipping dust cleanup...`);
            this.orderInFlight = false;
            await this.updateTradingBalances();
            if (this.tradingBalances.quote_locked > 0.01 || this.tradingBalances.base_locked > 0.000001) {
              console.log(`[Phase: SELLING] Dust order exception, but locked balances still exist. Waiting for locked balances to clear...`);
              this.isTransitioning = false;
              return;
            }
            console.log(`[Phase: SELLING] Dust order exception and no locked balances remaining. Transitioning to ${this.depQuoteState}...`);
            this.isTransitioning = false;
            await this.transitionTo(this.depQuoteState);
            return;
          }
        }
      }

    } catch (e) {
      console.error(`[Strategy Error]`, e);
    } finally {
      this.isTransitioning = false;
    }
  }

  setOrdersPerMinute(limit) {
    this.ordersPerMinute = Math.max(1, Math.min(limit, 30));
    this.evaluationIntervalMs = Math.floor(60000 / this.ordersPerMinute);
    console.log(`[Strategy] Rate limit updated manually to ${this.ordersPerMinute} orders/minute (${this.evaluationIntervalMs}ms interval).`);
    
    if (this.evaluationInterval) {
      clearInterval(this.evaluationInterval);
      this.evaluationInterval = setInterval(() => {
        if (this.state !== 'INIT' && !this.isTransitioning && !this.isPaused) {
          this.evaluate();
        }
      }, this.evaluationIntervalMs);
    }
  }
}
