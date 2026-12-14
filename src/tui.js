import readline from 'readline';
import fs from 'fs';
import path from 'path';
import { botEvents } from './logger.js';
import { PAIR_CONFIG, pricingMode, spreadConfig, isBotRunning } from './server.js';
import { config } from './config.js';

// Activate TUI mode flag
global.tuiActive = true;

const logFilePath = path.resolve('./bot.log');
fs.writeFileSync(logFilePath, `=== Bot Session Started: ${new Date().toISOString()} ===\n`, 'utf8');

const state = {
  pair: 'CBTC/USDCx',
  botRunning: false,
  phase: 'INIT',
  speed: 14,
  successfulTrades: 0,
  oraclePrice: null,
  tradingBalances: {
    base: 0, base_unlocked: 0, base_locked: 0,
    quote: 0, quote_unlocked: 0, quote_locked: 0,
    CC: 0,
    feeBalance: 0,
    feeAsset: 'USDCx',
    baseAsset: 'CBTC',
    quoteAsset: 'USDCx'
  },
  loopBalances: {
    baseAvailable: 0,
    baseLocked: 0,
    quoteAvailable: 0,
    quoteLocked: 0,
    ccAvailable: 0,
    ccLocked: 0
  },
  feesToday: 0,
  rewardsToday: 0,
  guardStatus: { isPump: false, isDump: false, percentChange: 0, absoluteChange: 0, currentPrice: 0, basePrice: 0, durationSec: 0, enabled: true },
  pricingMode: 'oracle',
  logs: []
};

// Capture logs and save to file + TUI list
botEvents.on('log', (log) => {
  const timeStr = new Date(log.time).toLocaleTimeString([], { hour12: false });
  const logMsg = `[${timeStr}] ${log.message}`;
  
  // Write to log file
  fs.appendFileSync(logFilePath, `${logMsg}\n`, 'utf8');

  // Push to rolling array
  state.logs.push(log);
  if (state.logs.length > 12) {
    state.logs.shift();
  }
  draw();
});

// Update state on bot events
botEvents.on('state_update', (phase) => {
  state.phase = phase;
  draw();
});

botEvents.on('balance_update', (balances) => {
  state.tradingBalances = { ...state.tradingBalances, ...balances };
  draw();
});

botEvents.on('loop_balances', (loopBals) => {
  state.loopBalances = loopBals;
  draw();
});

botEvents.on('stats_update', (stats) => {
  if (stats.successfulTrades !== undefined) {
    state.successfulTrades = stats.successfulTrades;
  }
  draw();
});

botEvents.on('oracle_update', (data) => {
  if (data.price !== undefined) {
    state.oraclePrice = parseFloat(data.price);
  }
  draw();
});

botEvents.on('recap_24h_update', (recap) => {
  if (recap.totalFees !== undefined) state.feesToday = parseFloat(recap.totalFees);
  if (recap.totalRewards !== undefined) state.rewardsToday = parseFloat(recap.totalRewards);
  draw();
});

botEvents.on('bot_status', (data) => {
  state.botRunning = data.running;
  draw();
});

botEvents.on('rate_limit_updated', (data) => {
  state.speed = data.ordersPerMinute;
  draw();
});

botEvents.on('switch_pair', (data) => {
  state.pair = data.pair;
  draw();
});

botEvents.on('pump_dump_status', (data) => {
  state.guardStatus = data;
  draw();
});

botEvents.on('pricing_mode_update', (data) => {
  state.pricingMode = data.mode;
  draw();
});

// Layout formatting functions
function colorText(text, colorCode) {
  return `${colorCode}${text}\x1b[0m`;
}

function stripAnsi(str) {
  return String(str).replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '');
}

function getStringWidth(str) {
  const plain = stripAnsi(str);
  // Normalize double-width characters / emojis to ensure correct terminal alignment calculations
  const normalized = plain
    .replace(/🛡️/g, 'XX')
    .replace(/⚡/g, 'X')
    .replace(/🛑/g, 'XX');
  return normalized.length;
}

function padText(text, length, align = 'left') {
  const plainWidth = getStringWidth(text);
  const diff = length - plainWidth;
  if (diff <= 0) return text;
  
  if (align === 'left') {
    return text + ' '.repeat(diff);
  } else if (align === 'right') {
    return ' '.repeat(diff) + text;
  } else {
    // center
    const leftPad = Math.floor(diff / 2);
    const rightPad = diff - leftPad;
    return ' '.repeat(leftPad) + text + ' '.repeat(rightPad);
  }
}

function draw() {
  if (!global.tuiActive) return;

  const cyan = '\x1b[36m';
  const green = '\x1b[32m';
  const red = '\x1b[31m';
  const yellow = '\x1b[33m';
  const blue = '\x1b[34m';
  const magenta = '\x1b[35m';
  const white = '\x1b[1;37m';
  const gray = '\x1b[90m';
  const reset = '\x1b[0m';

  const width = Math.max(80, process.stdout.columns || 80);
  let out = '';

  // Clear screen and position cursor to home (top-left)
  out += '\x1b[H\x1b[J';

  // Helper to draw single row
  function makeRow(content, align = 'left') {
    return colorText('│ ', cyan) + padText(content, width - 4, align) + colorText(' │\n', cyan);
  }

  // Helper to draw two-column row
  function makeTwoColRow(col1, col2) {
    const col1Width = Math.floor((width - 6) / 2);
    const col2Width = width - 6 - col1Width;
    return colorText('│ ', cyan) + 
           padText(col1, col1Width, 'left') + 
           colorText('│ ', cyan) + 
           padText(col2, col2Width, 'left') + 
           colorText(' │\n', cyan);
  }

  // 1. Header Box
  out += colorText('┌' + '─'.repeat(width - 2) + '┐\n', cyan);
  const titleText = 'TEMPLE AUTO TRADE - TERMINAL DASHBOARD';
  out += makeRow(titleText, 'center');
  out += colorText('├' + '─'.repeat(width - 2) + '┤\n', cyan);

  // 2. Control Status Section
  const pairStr = `Active Pair: ${colorText(state.pair, white)}`;
  const statusStr = `Status: ${state.botRunning ? colorText('RUNNING', green + '\x1b[1m') : colorText('STOPPED / PAUSED', red + '\x1b[1m')}`;
  const phaseStr = `Phase:       ${colorText(state.phase.replace(/_/g, ' '), yellow + '\x1b[1m')}`;
  const speedStr = `Speed:  ${colorText(state.speed + ' orders/min', white)}`;
  
  out += makeTwoColRow(pairStr, statusStr);
  out += makeTwoColRow(phaseStr, speedStr);
  out += colorText('├' + '─'.repeat(width - 2) + '┤\n', cyan);

  // 3. Balance Comparison
  const baseAsset = state.tradingBalances.baseAsset || 'CBTC';
  const quoteAsset = state.tradingBalances.quoteAsset || 'USDCx';

  out += makeTwoColRow(colorText('EXCHANGE BALANCES (TEMPLE)', cyan), colorText('LOOP WALLET BALANCES (CANTON)', cyan));
  
  // Row 1: Base Asset
  const baseEx = `${baseAsset}: ${state.tradingBalances.base.toFixed(4)} (${state.tradingBalances.base_locked.toFixed(4)} Locked)`;
  const baseLoop = `${baseAsset}: ${state.loopBalances.baseAvailable.toFixed(4)} (${state.loopBalances.baseLocked.toFixed(4)} Locked)`;
  out += makeTwoColRow(baseEx, baseLoop);

  // Row 2: Quote Asset
  const quoteEx = `${quoteAsset}: ${state.tradingBalances.quote.toFixed(2)} (${state.tradingBalances.quote_locked.toFixed(2)} Locked)`;
  const quoteLoop = `${quoteAsset}: ${state.loopBalances.quoteAvailable.toFixed(2)} (${state.loopBalances.quoteLocked.toFixed(2)} Locked)`;
  out += makeTwoColRow(quoteEx, quoteLoop);

  // Row 3: CC (Reward token) & Prepaid Fee Balance
  const ccEx = `CC: ${state.tradingBalances.CC.toFixed(4)} | Fee: ${(state.tradingBalances.feeBalance || 0).toFixed(4)} ${state.tradingBalances.feeAsset || 'USDCx'}`;
  const ccLoop = `CC:   ${state.loopBalances.ccAvailable.toFixed(4)} (${state.loopBalances.ccLocked.toFixed(4)} Locked)`;
  out += makeTwoColRow(ccEx, ccLoop);
  
  out += colorText('├' + '─'.repeat(width - 2) + '┤\n', cyan);

  // 4. Statistics and Guard / 24h Recap
  out += makeTwoColRow(colorText('BOT STATISTICS & PRICING', cyan), colorText('TODAY\'S CUMULATIVE RECAP (CC)', cyan));

  const successfulTrades = `Successful Trades: ${colorText(state.successfulTrades, white)}`;
  const feesToday = `Fees Spent (Today): ${colorText(state.feesToday.toFixed(6) + ' CC', red)}`;
  out += makeTwoColRow(successfulTrades, feesToday);

  const mode = state.pricingMode === 'oracle' ? 'ORACLE' : 'ORDERBOOK';
  const priceModeText = `Pricing Mode:      ${colorText(mode, yellow)}`;
  const rewardsToday = `Rewards Earned (Td): ${colorText(state.rewardsToday.toFixed(6) + ' CC', green)}`;
  out += makeTwoColRow(priceModeText, rewardsToday);

  const priceVal = state.oraclePrice !== null ? `$${state.oraclePrice.toFixed(4)}` : '—';
  const oraclePriceText = `Live Price:        ${colorText(priceVal, white)}`;
  
  // Pump/Dump Guard Badge
  let guardBadge = '🛡️  GUARD: ACTIVE';
  let guardColor = green;
  if (!state.guardStatus.enabled) {
    guardBadge = '🛡️  GUARD: DISABLED';
    guardColor = gray;
  } else if (state.guardStatus.isPump) {
    guardBadge = '⚡ PUMP: BUY BLOCKED';
    guardColor = yellow + '\x1b[1m';
  } else if (state.guardStatus.isDump) {
    guardBadge = '🛑 DUMP: SELL BLOCKED';
    guardColor = red + '\x1b[1m';
  }
  
  const guardText = `Guard Status: ${colorText(guardBadge, guardColor)}`;
  out += makeTwoColRow(oraclePriceText, guardText);
  
  out += colorText('├' + '─'.repeat(width - 2) + '┤\n', cyan);

  // 5. Command Guide / Keyboard Controls
  const keysLabel = colorText('KEYBOARD CONTROLS (TUI):', white);
  const keysStr = `[S] Toggle Bot | [P] Switch Pair | [M] Price Mode | [G] Guard | [Q] Quit`;
  out += makeRow(keysLabel, 'left');
  out += makeRow(keysStr, 'left');
  out += colorText('├' + '─'.repeat(width - 2) + '┤\n', cyan);

  // 6. Log Console
  out += makeRow(colorText('ACTIVITY LOG (Last 12 lines):', cyan), 'left');
  
  for (let i = 0; i < 12; i++) {
    const log = state.logs[i];
    if (log) {
      const timeStr = new Date(log.time).toLocaleTimeString([], { hour12: false });
      let message = log.message;
      
      // Truncate message if it exceeds line width (leaving room for border and timestamp)
      const maxMsgLen = (width - 4) - 11; // total visible width minus timestamp
      if (message.length > maxMsgLen) {
        message = message.slice(0, maxMsgLen - 3) + '...';
      }
      
      // Color-code log lines
      let logColor = reset;
      if (log.type === 'error') logColor = red;
      else if (log.type === 'warning') logColor = yellow;
      else if (log.type === 'info' && (message.includes('Recorded user trade') || message.includes('confirmed') || message.includes('Paid successfully'))) logColor = green;
      
      const logLine = `[${timeStr}] ${colorText(message, logColor)}`;
      out += makeRow(logLine, 'left');
    } else {
      out += makeRow('', 'left');
    }
  }

  out += colorText('└' + '─'.repeat(width - 2) + '┘\n', cyan);

  process.stdout.write(out);
}

export function startTui() {
  if (!process.stdout.isTTY) {
    console.log('[TUI] Standard output is not a TTY. Terminal dashboard disabled.');
    global.tuiActive = false;
    return;
  }

  // Clear terminal screen and hide cursor
  process.stdout.write('\x1b[?1049h\x1b[?25l');

  // Keypress event listener setup
  readline.emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }

  process.stdin.on('keypress', (str, key) => {
    if (key.ctrl && key.name === 'c') {
      // Exit cleanly: restore screen, show cursor and terminate
      process.stdout.write('\x1b[?1049l\x1b[?25h');
      process.exit(0);
    }

    if (key.name === 'q') {
      process.stdout.write('\x1b[?1049l\x1b[?25h');
      process.exit(0);
    }

    if (key.name === 's') {
      if (state.botRunning) {
        botEvents.emit('bot_pause');
      } else {
        botEvents.emit('bot_resume');
      }
    }

    if (key.name === 'p') {
      // Cycle active pairs dynamically from PAIR_CONFIG
      const pairs = Object.keys(PAIR_CONFIG);
      const currentIdx = pairs.indexOf(state.pair);
      const nextPair = pairs[(currentIdx + 1) % pairs.length];
      botEvents.emit('switch_pair', { pair: nextPair });
    }

    if (key.name === 'm') {
      // Toggle pricing mode
      const nextMode = state.pricingMode === 'oracle' ? 'orderbook' : 'oracle';
      botEvents.emit('set_pricing_mode', { mode: nextMode });
    }

    if (key.name === 'g') {
      // Toggle guard status
      botEvents.emit('toggle_guard', { enabled: !state.guardStatus.enabled });
    }
  });

  // Handle clean exits on OS stop signals
  const restoreConsole = () => {
    process.stdout.write('\x1b[?1049l\x1b[?25h');
    process.exit(0);
  };
  process.on('SIGINT', restoreConsole);
  process.on('SIGTERM', restoreConsole);

  // Initial draw
  draw();

  // Redraw on terminal resize
  process.stdout.on('resize', () => {
    draw();
  });
}
