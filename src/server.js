import express from 'express';
import fs from 'fs';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { botEvents } from './logger.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { config } from './config.js';
import { execSync } from 'child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Active Temple Exchange trading pairs (updated for Temple SDK v2.1.19 / live USDCx markets)
export const PAIR_CONFIG = {
  'CBTC/USDCx':  { symbol: 'CBTC/USDCx',  minOrderSize: 0.0002, qtyDecimals: 6, priceDecimals: 0, baseAsset: 'CBTC',  quoteAsset: 'USDCx', ordersPerMinute: 14, depositReserve: 0,   oracleSymbol: 'BTCUSDT',  isStablecoin: false },
  'CC/USDCx':    { symbol: 'CC/USDCx',    minOrderSize: 150,    qtyDecimals: 0, priceDecimals: 5, baseAsset: 'CC',    quoteAsset: 'USDCx', ordersPerMinute: 25, depositReserve: 200, oracleSymbol: 'CCUSDT',   isStablecoin: false },
  'BETH/USDCx':  { symbol: 'BETH/USDCx',  minOrderSize: 0.007,  qtyDecimals: 4, priceDecimals: 2, baseAsset: 'BETH',  quoteAsset: 'USDCx', ordersPerMinute: 14, depositReserve: 0,   oracleSymbol: 'ETHUSDT',  isStablecoin: false },
  'cSOL/USDCx':  { symbol: 'cSOL/USDCx',  minOrderSize: 0.18,   qtyDecimals: 2, priceDecimals: 2, baseAsset: 'cSOL',  quoteAsset: 'USDCx', ordersPerMinute: 14, depositReserve: 0,   oracleSymbol: 'SOLUSDT',  isStablecoin: false },
  'CHYPE/USDCx': { symbol: 'CHYPE/USDCx', minOrderSize: 0.16,   qtyDecimals: 2, priceDecimals: 2, baseAsset: 'CHYPE', quoteAsset: 'USDCx', ordersPerMinute: 14, depositReserve: 0,   oracleSymbol: 'HYPEUSDT', isStablecoin: false },
  'eXAU/USDCx':  { symbol: 'eXAU/USDCx',  minOrderSize: 0.003,  qtyDecimals: 4, priceDecimals: 3, baseAsset: 'eXAU',  quoteAsset: 'USDCx', ordersPerMinute: 10, depositReserve: 0,   oracleSymbol: 'XAUTUSDT', isStablecoin: false },
  'eXAG/USDCx':  { symbol: 'eXAG/USDCx',  minOrderSize: 0.25,   qtyDecimals: 2, priceDecimals: 3, baseAsset: 'eXAG',  quoteAsset: 'USDCx', ordersPerMinute: 10, depositReserve: 0,   oracleSymbol: null,       isStablecoin: false },
  'SBC/USDCx':   { symbol: 'SBC/USDCx',   minOrderSize: 10,     qtyDecimals: 2, priceDecimals: 4, baseAsset: 'SBC',   quoteAsset: 'USDCx', ordersPerMinute: 1,  depositReserve: 0,   oracleSymbol: null,       isStablecoin: true  },
};

export const DEFAULT_PAIR = 'CBTC/USDCx';

// Per-pair persisted dashboard control settings
const PAIR_CONFIGS_STATE = {
  'CBTC/USDCx':  { pricingMode: 'oracle',    buyOffset: 0,      sellOffset: 0, windowSeconds: 10, thresholdPercent: 0.05, guardEnabled: true  },
  'CC/USDCx':    { pricingMode: 'oracle',    buyOffset: 0.0010, sellOffset: 0, windowSeconds: 10, thresholdPercent: 0.50, guardEnabled: true  },
  'BETH/USDCx':  { pricingMode: 'oracle',    buyOffset: 0,      sellOffset: 0, windowSeconds: 10, thresholdPercent: 0.10, guardEnabled: true  },
  'cSOL/USDCx':  { pricingMode: 'oracle',    buyOffset: 0,      sellOffset: 0, windowSeconds: 10, thresholdPercent: 0.15, guardEnabled: true  },
  'CHYPE/USDCx': { pricingMode: 'oracle',    buyOffset: 0,      sellOffset: 0, windowSeconds: 10, thresholdPercent: 0.20, guardEnabled: true  },
  'eXAU/USDCx':  { pricingMode: 'oracle',    buyOffset: 0,      sellOffset: 0, windowSeconds: 10, thresholdPercent: 0.05, guardEnabled: true  },
  'eXAG/USDCx':  { pricingMode: 'orderbook', buyOffset: 0,      sellOffset: 0, windowSeconds: 10, thresholdPercent: 0.20, guardEnabled: false },
  'SBC/USDCx':   { pricingMode: 'orderbook', buyOffset: 0,      sellOffset: 0, windowSeconds: 10, thresholdPercent: 0.50, guardEnabled: false },
};

let _activePair = DEFAULT_PAIR;
try {
  const ledgerPath = path.resolve('./ledger.json');
  if (fs.existsSync(ledgerPath)) {
    const data = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    if (data && data.lastActivePair && PAIR_CONFIG[data.lastActivePair]) {
      _activePair = data.lastActivePair;
    }
  }
} catch (_) {
  // ignore
}

// Global spread & pricing mode synced to active pair at module load time
export const spreadConfig = {
  buyOffset: PAIR_CONFIGS_STATE[_activePair].buyOffset,
  sellOffset: PAIR_CONFIGS_STATE[_activePair].sellOffset,
};

export const pricingMode = {
  mode: PAIR_CONFIGS_STATE[_activePair].pricingMode,
};

config.PUMP_DUMP_WINDOW_SECONDS = PAIR_CONFIGS_STATE[_activePair].windowSeconds;
config.PUMP_THRESHOLD_PERCENT = PAIR_CONFIGS_STATE[_activePair].thresholdPercent;
config.GUARD_ENABLED = PAIR_CONFIGS_STATE[_activePair].guardEnabled;

let _io = null;
export function getIo() { return _io; }

// Bot starts in STOPPED/PAUSED state until user clicks Start
let _botRunning = false;
export function isBotRunning() { return _botRunning; }

// Cached real-time state for newly connected dashboard clients
let _lastRecap = { totalFees: 0, totalRewards: 0 };
let _lastDailyLedger = {};
let _lastGuardStatus = { isPump: false, isDump: false, percentChange: 0, absoluteChange: 0, currentPrice: 0, basePrice: 0, durationSec: 0 };
let _lastFeeStatus = { enabled: false, asset: 'USDCx', available: 0, locked: 0, inFlight: 0 };
let _currentRateLimit = PAIR_CONFIG[_activePair].ordersPerMinute;

export function getCurrentRateLimit() { return _currentRateLimit; }

export function startDashboard() {
  const PORT = parseInt(config.DASHBOARD_PORT || '3001', 10);

  // Clean up any orphaned Windows process using the dashboard port
  try {
    if (process.platform === 'win32') {
      const output = execSync(`netstat -ano | findstr :${PORT}`, { encoding: 'utf8' });
      const lines = output.split('\n');
      for (const line of lines) {
        if (line.includes('LISTENING')) {
          const parts = line.trim().split(/\s+/);
          const pid = parts[parts.length - 1];
          if (pid && parseInt(pid, 10) !== process.pid) {
            console.log(`[SYS ] Port ${PORT} is currently in use by PID ${pid}. Terminating old process...`);
            execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
          }
        }
      }
    }
  } catch (_) {
    // Port is free
  }

  const app = express();
  const server = createServer(app);
  const io = new Server(server);
  _io = io;

  app.use(express.static(path.join(__dirname, '../public')));

  // REST: GET /api/pair-config
  app.get('/api/pair-config', (_req, res) => {
    res.json(PAIR_CONFIG);
  });

  io.on('connection', (socket) => {
    socket.emit('connected', { time: new Date().toISOString() });

    socket.emit('active_pair', { pair: _activePair, config: PAIR_CONFIG[_activePair] });
    socket.emit('current_spread', { buyOffset: spreadConfig.buyOffset, sellOffset: spreadConfig.sellOffset });
    socket.emit('bot_status', { running: _botRunning });
    socket.emit('pricing_mode_update', { mode: pricingMode.mode });
    socket.emit('recap_24h_update', _lastRecap);
    socket.emit('daily_ledger_update', _lastDailyLedger);
    socket.emit('pump_dump_status', _lastGuardStatus);
    socket.emit('fee_status_update', _lastFeeStatus);
    socket.emit('pump_dump_config', { windowSeconds: config.PUMP_DUMP_WINDOW_SECONDS, thresholdPercent: config.PUMP_THRESHOLD_PERCENT });
    socket.emit('guard_toggle_status', { enabled: config.GUARD_ENABLED !== false });
    socket.emit('rate_limit_updated', { ordersPerMinute: _currentRateLimit });

    socket.on('apply_guard_settings', (data) => {
      const windowSeconds = parseInt(data.windowSeconds, 10);
      const thresholdPercent = parseFloat(data.thresholdPercent);

      if (isNaN(windowSeconds) || windowSeconds < 3 || windowSeconds > 60) {
        return socket.emit('guard_settings_error', { message: 'Window seconds must be between 3 and 60!' });
      }
      if (isNaN(thresholdPercent) || thresholdPercent < 0.001 || thresholdPercent > 5.0) {
        return socket.emit('guard_settings_error', { message: 'Threshold percentage must be between 0.001% and 5.0%!' });
      }

      config.PUMP_DUMP_WINDOW_SECONDS = windowSeconds;
      config.PUMP_THRESHOLD_PERCENT = thresholdPercent;

      botEvents.emit('guard_settings_update');
      console.log(`[SYS ] Guard settings updated via dashboard: Window ${windowSeconds}s, Threshold ${thresholdPercent}%`);
      io.emit('guard_settings_applied', { windowSeconds, thresholdPercent });
    });

    socket.on('toggle_guard', (data) => {
      botEvents.emit('toggle_guard', data);
    });

    socket.on('bot_start', () => {
      console.log('[Bot] ▶ Start command received from dashboard.');
      botEvents.emit('bot_resume');
    });

    socket.on('bot_stop', () => {
      console.log('[Bot] ⏸ Stop command received from dashboard.');
      botEvents.emit('bot_pause');
    });

    socket.on('set_pricing_mode', (data) => {
      botEvents.emit('set_pricing_mode', data);
    });

    socket.on('switch_pair', (data) => {
      botEvents.emit('switch_pair', data);
    });

    socket.on('set_rate_limit', (data) => {
      const limit = parseInt(data.ordersPerMinute, 10);
      if (!isNaN(limit) && limit >= 1 && limit <= 30) {
        _currentRateLimit = limit;
        botEvents.emit('set_rate_limit_backend', limit);
        io.emit('rate_limit_updated', { ordersPerMinute: limit });
      }
    });

    socket.on('set_spread', (data) => {
      const buyOffset = parseFloat(data.buyOffset) || 0;
      const sellOffset = parseFloat(data.sellOffset) || 0;
      spreadConfig.buyOffset = buyOffset;
      spreadConfig.sellOffset = sellOffset;
      console.log(`[Spread] Updated: Buy offset -${buyOffset}, Sell offset +${sellOffset}`);
      io.emit('spread_applied', { buyOffset, sellOffset });
    });
  });

  botEvents.on('log', (log) => io.emit('log', log));
  botEvents.on('state_update', (state) => io.emit('state_update', state));
  botEvents.on('balance_update', (balances) => io.emit('balance_update', balances));
  botEvents.on('stats_update', (stats) => io.emit('stats_update', stats));
  botEvents.on('oracle_update', (data) => io.emit('oracle_update', data));
  botEvents.on('reward_update', (data) => io.emit('reward_update', data));
  botEvents.on('orderbook_midprice', (data) => io.emit('orderbook_midprice', data));
  botEvents.on('fee_status_update', (data) => {
    _lastFeeStatus = { ..._lastFeeStatus, ...data };
    io.emit('fee_status_update', _lastFeeStatus);
  });
  botEvents.on('recap_24h_update', (data) => {
    _lastRecap = data;
    io.emit('recap_24h_update', data);
  });
  botEvents.on('daily_ledger_update', (data) => {
    _lastDailyLedger = data;
    io.emit('daily_ledger_update', data);
  });
  botEvents.on('bot_status', (data) => {
    _botRunning = data.running;
    io.emit('bot_status', data);
  });
  botEvents.on('pump_dump_status', (data) => {
    _lastGuardStatus = data;
    io.emit('pump_dump_status', data);
  });

  botEvents.on('toggle_guard', (data) => {
    config.GUARD_ENABLED = data.enabled;
    console.log(`[SYS ] Pump/Dump Guard turned ${data.enabled ? 'ON' : 'OFF'}.`);
    io.emit('guard_toggle_status', { enabled: config.GUARD_ENABLED });
    botEvents.emit('guard_settings_update');
  });

  botEvents.on('set_pricing_mode', (data) => {
    const mode = data.mode === 'orderbook' ? 'orderbook' : 'oracle';
    pricingMode.mode = mode;
    console.log(`[Mode] Pricing mode switched to: ${mode.toUpperCase()}`);
    io.emit('pricing_mode_update', { mode });
  });

  botEvents.on('switch_pair', (data) => {
    const pair = data.pair;
    if (PAIR_CONFIG[pair]) {
      console.log(`[Switch] Active pair switching from ${_activePair} to ${pair}`);

      if (_activePair && PAIR_CONFIGS_STATE[_activePair]) {
        PAIR_CONFIGS_STATE[_activePair].pricingMode = pricingMode.mode;
        PAIR_CONFIGS_STATE[_activePair].buyOffset = spreadConfig.buyOffset;
        PAIR_CONFIGS_STATE[_activePair].sellOffset = spreadConfig.sellOffset;
        PAIR_CONFIGS_STATE[_activePair].windowSeconds = config.PUMP_DUMP_WINDOW_SECONDS;
        PAIR_CONFIGS_STATE[_activePair].thresholdPercent = config.PUMP_THRESHOLD_PERCENT;
        PAIR_CONFIGS_STATE[_activePair].guardEnabled = config.GUARD_ENABLED;
      }

      _activePair = pair;
      const newState = PAIR_CONFIGS_STATE[pair];
      pricingMode.mode = newState.pricingMode;
      spreadConfig.buyOffset = newState.buyOffset;
      spreadConfig.sellOffset = newState.sellOffset;
      config.PUMP_DUMP_WINDOW_SECONDS = newState.windowSeconds;
      config.PUMP_THRESHOLD_PERCENT = newState.thresholdPercent;
      config.GUARD_ENABLED = newState.guardEnabled;

      _currentRateLimit = PAIR_CONFIG[pair].ordersPerMinute;

      io.emit('pair_switched', { pair, config: PAIR_CONFIG[pair] });
      io.emit('pricing_mode_update', { mode: pricingMode.mode });
      io.emit('current_spread', { buyOffset: spreadConfig.buyOffset, sellOffset: spreadConfig.sellOffset });
      io.emit('pump_dump_config', { windowSeconds: config.PUMP_DUMP_WINDOW_SECONDS, thresholdPercent: config.PUMP_THRESHOLD_PERCENT });
      io.emit('guard_toggle_status', { enabled: config.GUARD_ENABLED });
      io.emit('rate_limit_updated', { ordersPerMinute: _currentRateLimit });
    }
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[Dashboard] Server running at http://localhost:${PORT}`);
  });

  return io;
}
