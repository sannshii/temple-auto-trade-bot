const socket = io();

// DOM Elements
const phaseDisplay     = document.getElementById('current-phase');
const successTradesEl  = document.getElementById('successful-trades');
const oraclePriceEl    = document.getElementById('oracle-price');
const balCbtcEl        = document.getElementById('bal-cbtc');
const balUsdaEl        = document.getElementById('bal-usda');
const balFeeEl         = document.getElementById('bal-fee');
const feeAssetLabel    = document.getElementById('fee-asset-label');
const balCcEl          = document.getElementById('bal-cc');
const terminalEl       = document.getElementById('terminal');
const pumpDumpGuardEl  = document.getElementById('pump-dump-guard');
const liveIndicator    = document.getElementById('live-indicator');
const botStatusBadge   = document.getElementById('bot-status-badge');

// Pair Switching Elements
const baseAssetLabel     = document.getElementById('base-asset-label');
const quoteAssetLabel    = document.getElementById('quote-asset-label');
const oraclePriceRow     = document.getElementById('oracle-price-row');
const pricingModeCard    = document.getElementById('pricing-mode-card');
const spreadControlCard  = document.getElementById('spread-control-card');
const guardConfigCard    = document.getElementById('guard-config-card');
const phaseGuardContainer = document.getElementById('phase-guard-container');

socket.on('connect', () => {
    if (liveIndicator) {
        liveIndicator.style.opacity = '1';
        liveIndicator.innerHTML = '<div class="pulse"></div><span>Live</span>';
        liveIndicator.style.color = 'var(--success-green)';
    }
});

socket.on('disconnect', () => {
    if (liveIndicator) {
        liveIndicator.style.opacity = '0.5';
        liveIndicator.innerHTML = '<span>Offline</span>';
        liveIndicator.style.color = 'var(--danger-red)';
    }
    if (botStatusBadge) {
        botStatusBadge.textContent = '▶ OFFLINE';
        botStatusBadge.className = 'bot-badge bot-stopped';
    }
});

// Guard Config Elements
const guardWindowSlider  = document.getElementById('guard-window-slider');
const guardWindowInput   = document.getElementById('guard-window-input');
const guardThresholdSlider = document.getElementById('guard-threshold-slider');
const guardThresholdInput  = document.getElementById('guard-threshold-input');
const liveRollingChangeEl = document.getElementById('live-rolling-change');
const liveBasePriceEl    = document.getElementById('live-base-price');
const liveOraclePriceEl  = document.getElementById('live-oracle-price');
const applyGuardBtn      = document.getElementById('apply-guard-btn');
const toggleGuardBtn     = document.getElementById('toggle-guard-btn');
const guardStatusMsg     = document.getElementById('guard-status-msg');

// MTD Rewards Elements
const mtdCc30dEl       = document.getElementById('mtd-cc-30d');
const mtdCcTotalEl     = document.getElementById('mtd-cc-total');
const mtdTxn30dEl      = document.getElementById('mtd-txn-30d');
const mtdTxnTotalEl    = document.getElementById('mtd-txn-total');
const mtdVol30dEl      = document.getElementById('mtd-vol-30d');
const mtdUpdatedEl     = document.getElementById('mtd-updated');
const mtdEstUsdEl      = document.getElementById('mtd-est-usd');
const mtdEstIdrEl      = document.getElementById('mtd-est-idr');
let USD_TO_IDR         = 17790;
let lastRewardCc30d    = 0;

async function fetchUsdIdrRate() {
    try {
        const res = await fetch('https://open.er-api.com/v6/latest/USD');
        const data = await res.json();
        if (data && data.rates && data.rates.IDR) {
            USD_TO_IDR = data.rates.IDR;
            console.log('[FX] USD/IDR rate updated:', USD_TO_IDR);
            updateRewardEstimation();
        }
    } catch (e) {
        console.warn('[FX] Failed to fetch USD/IDR rate, using fallback:', USD_TO_IDR);
    }
}
fetchUsdIdrRate();
setInterval(fetchUsdIdrRate, 1800000); // Refresh every 30 minutes

// ── CC Price (USD) from Bybit ──
let CC_PRICE_USD = 0;
async function fetchCCPrice() {
    try {
        const res = await fetch('https://api.bybit.com/v5/market/tickers?category=spot&symbol=CCUSDT');
        const data = await res.json();
        const price = parseFloat(data?.result?.list?.[0]?.lastPrice || 0);
        if (price > 0) {
            CC_PRICE_USD = price;
            // Re-render table with updated CC price if ledger is loaded
            if (Object.keys(globalLedger).length > 0) renderDailyLedgerTable();
        }
    } catch (e) {
        console.warn('[CC Price] Failed to fetch CCUSDT price from Bybit:', e.message);
    }
}
fetchCCPrice();
setInterval(fetchCCPrice, 60000); // Refresh every 60 seconds

// Bot Control Elements
const botToggleBtn     = document.getElementById('bot-toggle-btn');
const ordersPerMinInput= document.getElementById('orders-per-min');

let botIsRunning = true;

// ── Active Pair State ──
let activePair = {
    pair: 'CBTC/USDCx',
    config: {
        minQty: 0,
        qtyDecimals: 6,
        priceDecimals: 0,
        qtyLabel: 'CBTC',
        priceLabel: 'USDCx',
        isStablecoin: false
    }
};

function applyPairConfig(pairData) {
    activePair = pairData;
    const pair = pairData.pair;
    const config = pairData.config || {};
    const [baseAsset, quoteAsset = 'USDCx'] = pair.split('/');
    const isCCPair = baseAsset === 'CC';
    const isStablePair = Boolean(config.isStablecoin);
    const priceDecimals = config.priceDecimals !== undefined ? config.priceDecimals : 2;

    // Update pair switcher buttons
    document.querySelectorAll('.pair-switch-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.pair === pair);
    });

    // Update balance labels
    if (baseAssetLabel) {
        baseAssetLabel.textContent = baseAsset;
    }
    if (quoteAssetLabel) {
        quoteAssetLabel.textContent = quoteAsset;
    }

    // Hide/show oracle price row (Always show now!)
    if (oraclePriceRow) {
        oraclePriceRow.classList.toggle('hidden-for-pair', false);
    }

    // Hide/show Pricing Mode card (Always show now!)
    if (pricingModeCard) {
        pricingModeCard.classList.toggle('hidden-for-pair', false);
    }

    // Hide/show Spread Control card (Always show now!)
    if (spreadControlCard) {
        spreadControlCard.classList.toggle('hidden-for-pair', false);
    }

    // Hide/show Pump/Dump Guard Config card (Always show now!)
    if (guardConfigCard) {
        guardConfigCard.classList.toggle('hidden-for-pair', false);
    }

    // Hide/show guard badge in phase card (Always show now!)
    if (phaseGuardContainer) {
        phaseGuardContainer.classList.toggle('hidden-for-pair', false);
    }

    // Update oracle price label based on pair type
    const oraclePriceLabel = document.querySelector('#oracle-price-row span:first-child');
    if (oraclePriceLabel) {
        oraclePriceLabel.textContent = isStablePair ? `Peg Price (${baseAsset})` : `Oracle Price (${baseAsset})`;
    }

    // For stablecoin pair: immediately display fixed $1.0000 peg price and reset oracle
    if (isStablePair) {
        currentOraclePrice = 1.0;
        if (oraclePriceEl) oraclePriceEl.textContent = '$1.0000';
        if (modeOraclePrice) modeOraclePrice.textContent = '$1.0000';
        if (modeOracleBuy)   modeOracleBuy.textContent   = '$0.9995';
        if (modeOracleSell)  modeOracleSell.textContent  = '$1.0005';
    }

    const modeInfoOracleLabel = document.querySelector('#mode-info-oracle .mode-info-label');
    if (modeInfoOracleLabel) {
        modeInfoOracleLabel.textContent = isStablePair ? 'Peg Price (Fixed)' : (isCCPair ? 'Oracle Price (Bybit)' : 'Oracle Price (Bybit)');
    }

    const oracleDescSpan = document.querySelector('#btn-mode-oracle .mode-desc');
    if (oracleDescSpan) {
        oracleDescSpan.textContent = isStablePair ? 'Fixed $1.00 peg ± slippage' : 'Live Bybit price ± offset';
    }

    // Configure dynamic sliders/inputs min/max/step values based on pair decimals
    if (buySlider && buyInput && sellSlider && sellInput) {
        let maxVal = '500', stepVal = '1';
        if (priceDecimals >= 4) {
            maxVal = '0.05'; stepVal = '0.0001';
        } else if (priceDecimals >= 2) {
            maxVal = '20'; stepVal = '0.01';
        }
        [buySlider, sellSlider, buyInput, sellInput].forEach(el => {
            el.min = '0';
            el.max = maxVal;
            el.step = stepVal;
        });
    }

    if (guardThresholdSlider && guardThresholdInput) {
        if (isCCPair) {
            guardThresholdSlider.max = '5.00';
            guardThresholdSlider.step = '0.05';
            guardThresholdInput.max = '5.00';
            guardThresholdInput.step = '0.05';
        } else {
            guardThresholdSlider.max = '1.00';
            guardThresholdSlider.step = '0.01';
            guardThresholdInput.max = '1.00';
            guardThresholdInput.step = '0.01';
        }
    }

    appendLog({
        type: 'info',
        message: `Active pair: ${pair}`,
        time: new Date().toISOString()
    });
}

if (ordersPerMinInput) {
    ordersPerMinInput.addEventListener('change', () => {
        let val = parseInt(ordersPerMinInput.value);
        if (isNaN(val) || val < 1) val = 1;
        if (val > 30) val = 30; // Expanded limit
        ordersPerMinInput.value = val;
        socket.emit('set_rate_limit', { ordersPerMinute: val });
    });
}

socket.on('rate_limit_updated', (data) => {
    if (ordersPerMinInput) {
        ordersPerMinInput.value = data.ordersPerMinute;
    }
});

// Pricing Mode Elements
const modeBadge          = document.getElementById('mode-badge');
const modeInfoOracle     = document.getElementById('mode-info-oracle');
const modeInfoOrderbook  = document.getElementById('mode-info-orderbook');
const modeOraclePrice    = document.getElementById('mode-oracle-price');
const modeOracleBuy      = document.getElementById('mode-oracle-buy');
const modeOracleSell     = document.getElementById('mode-oracle-sell');
const modeObMidprice     = document.getElementById('mode-ob-midprice');
const modeObBuyTarget    = document.getElementById('mode-ob-buy-target');
const modeObSellTarget   = document.getElementById('mode-ob-sell-target');

let currentPricingMode = 'oracle';

// Spread Controls
const buySlider      = document.getElementById('buy-offset-slider');
const buyInput       = document.getElementById('buy-offset-input');
const sellSlider     = document.getElementById('sell-offset-slider');
const sellInput      = document.getElementById('sell-offset-input');
const applyBtn       = document.getElementById('apply-spread-btn');
const spreadStatus   = document.getElementById('spread-status');
const totalSpreadEl  = document.getElementById('total-spread');
const buyPreviewEl   = document.getElementById('buy-price-preview');
const sellPreviewEl  = document.getElementById('sell-price-preview');

// 24h Recap Elements
const recapFeesEl    = document.getElementById('recap-fees');
const recapRewardsEl = document.getElementById('recap-rewards');

let currentOraclePrice  = 0;
let currentBuyOffset    = 20;
let currentSellOffset   = 0;
let ccPriceUsd          = 0;

function updateRewardEstimation() {
    if (ccPriceUsd > 0 && lastRewardCc30d > 0) {
        const estUsd = lastRewardCc30d * ccPriceUsd;
        const estIdr = estUsd * USD_TO_IDR;
        if (mtdEstUsdEl) mtdEstUsdEl.textContent = '$' + estUsd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (mtdEstIdrEl) mtdEstIdrEl.textContent = 'Rp ' + estIdr.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    }
}

// ── Spread Control Logic ──
function syncSpreadInputs(source, type) {
    const val = parseFloat(source.value) || 0;
    if (type === 'buy') {
        currentBuyOffset = val;
        buySlider.value  = val;
        buyInput.value   = val;
    } else {
        currentSellOffset = val;
        sellSlider.value  = val;
        sellInput.value   = val;
    }
    updateSpreadPreviews();
}

function updateSpreadPreviews() {
    const decimals = activePair.config.priceDecimals !== undefined ? activePair.config.priceDecimals : 2;
    const totalSpread = currentBuyOffset + currentSellOffset;
    totalSpreadEl.textContent = decimals > 0 ? totalSpread.toFixed(decimals) : totalSpread.toFixed(0);

    if (currentOraclePrice > 0) {
        const buyPrice = currentOraclePrice - currentBuyOffset;
        const sellPrice = currentOraclePrice + currentSellOffset;
        buyPreviewEl.textContent  = `$${buyPrice.toFixed(decimals)}`;
        sellPreviewEl.textContent = `$${sellPrice.toFixed(decimals)}`;
    } else {
        buyPreviewEl.textContent  = '—';
        sellPreviewEl.textContent = '—';
    }
}

buySlider.addEventListener('input',  () => syncSpreadInputs(buySlider, 'buy'));
buyInput.addEventListener('change',  () => syncSpreadInputs(buyInput,  'buy'));
sellSlider.addEventListener('input', () => syncSpreadInputs(sellSlider, 'sell'));
sellInput.addEventListener('change', () => syncSpreadInputs(sellInput,  'sell'));

applyBtn.addEventListener('click', () => {
    socket.emit('set_spread', { buyOffset: currentBuyOffset, sellOffset: currentSellOffset });
    applyBtn.disabled     = true;
    applyBtn.textContent  = 'Applying...';
    spreadStatus.textContent = '';
});

socket.on('spread_applied', (data) => {
    applyBtn.disabled    = false;
    applyBtn.textContent = 'Apply';
    spreadStatus.textContent = `✓ Applied: Buy -${data.buyOffset} / Sell +${data.sellOffset}`;
    spreadStatus.style.color = '#4ade80';
    setTimeout(() => { spreadStatus.textContent = ''; }, 3000);
});

// ── 24h Recap Listener ──
socket.on('recap_24h_update', (data) => {
    if (recapFeesEl && data.totalFees !== undefined) {
        recapFeesEl.textContent = `${parseFloat(data.totalFees).toFixed(6)} CC`;
    }
    if (recapRewardsEl && data.totalRewards !== undefined) {
        recapRewardsEl.textContent = `${parseFloat(data.totalRewards).toFixed(6)} CC`;
    }
});

// ── Daily Ledger Listener ──
let globalLedger = {};
let selectedLedgerMonth = '';

function renderDailyLedgerTable() {
    const tbody = document.getElementById('daily-ledger-tbody');
    if (!tbody) return;

    const select = document.getElementById('ledger-month-select');
    const activeMonth = select ? select.value : selectedLedgerMonth;

    if (!activeMonth) {
        tbody.innerHTML = `<tr><td colspan="5" style="padding: 1rem; text-align: center; color: var(--text-gray);">No historical data yet.</td></tr>`;
        updateLedgerTotals(0, 0, 0);
        return;
    }

    const filteredDates = Object.keys(globalLedger)
        .filter(dateStr => dateStr.startsWith(activeMonth))
        .sort()
        .reverse();

    if (filteredDates.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" style="padding: 1rem; text-align: center; color: var(--text-gray);">No historical data for this month.</td></tr>`;
        updateLedgerTotals(0, 0, 0);
        return;
    }

    // Calculate month totals
    let totalTx = 0;
    let totalFees = 0;
    let totalRewards = 0;

    tbody.innerHTML = filteredDates.map(dateStr => {
        const item = globalLedger[dateStr];
        const txCount = item.txCount || 0;
        const feesVal = parseFloat(item.fees || 0);
        const rewardsVal = parseFloat(item.rewards || 0);
        const netProfit = rewardsVal - feesVal;
        const netUSD = CC_PRICE_USD > 0 ? netProfit * CC_PRICE_USD : null;

        totalTx += txCount;
        totalFees += feesVal;
        totalRewards += rewardsVal;

        // Format date correctly without timezone shift
        const parts = dateStr.split('-');
        const year = parseInt(parts[0], 10);
        const month = parseInt(parts[1], 10) - 1;
        const day = parseInt(parts[2], 10);
        const dateObj = new Date(year, month, day);
        const formattedDate = dateObj.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

        const profitColor = netProfit >= 0 ? '#a78bfa' : '#f97316';
        const profitSign  = netProfit >= 0 ? '+' : '';
        const usdStr      = netUSD !== null ? `<span style="font-size:0.72rem; color:rgba(255,255,255,0.4); margin-left:4px">(${netProfit>=0?'+':''}$${Math.abs(netUSD).toFixed(2)})</span>` : '';

        return `
            <tr style="border-bottom: 1px solid rgba(255, 255, 255, 0.03);">
                <td style="padding: 0.5rem 0.75rem; font-weight: 600; color: #ffffff;">${formattedDate}</td>
                <td style="padding: 0.5rem 0.75rem; text-align: center; color: var(--accent-blue); font-family: monospace; font-weight: bold;">${txCount}</td>
                <td style="padding: 0.5rem 0.75rem; text-align: right; color: #ef4444; font-family: monospace;">${feesVal.toFixed(6)} CC</td>
                <td style="padding: 0.5rem 0.75rem; text-align: right; color: #10b981; font-family: monospace;">${rewardsVal.toFixed(6)} CC</td>
                <td style="padding: 0.5rem 0.75rem; text-align: right; font-family: monospace; font-weight: 700; color: ${profitColor};">${profitSign}${netProfit.toFixed(6)} CC ${usdStr}</td>
            </tr>
        `;
    }).join('');

    // Update the summary totals below the table
    updateLedgerTotals(totalTx, totalFees, totalRewards);
}

function updateLedgerTotals(totalTx, totalFees, totalRewards) {
    const txEl       = document.getElementById('ledger-total-tx');
    const feesEl     = document.getElementById('ledger-total-fees');
    const rewardEl   = document.getElementById('ledger-total-rewards');
    const profitEl   = document.getElementById('ledger-total-profit');
    const profitUsdEl= document.getElementById('ledger-total-profit-usd');

    const netProfit  = totalRewards - totalFees;
    const netUSD     = CC_PRICE_USD > 0 ? netProfit * CC_PRICE_USD : null;

    if (txEl)       txEl.textContent       = totalTx.toLocaleString('en-US');
    if (feesEl)     feesEl.textContent     = totalFees.toFixed(6) + ' CC';
    if (rewardEl)   rewardEl.textContent   = totalRewards.toFixed(6) + ' CC';
    if (profitEl) {
        const sign = netProfit >= 0 ? '+' : '';
        profitEl.textContent = sign + netProfit.toFixed(6) + ' CC';
        profitEl.style.color = netProfit >= 0 ? '#a78bfa' : '#f97316';
    }
    if (profitUsdEl) {
        if (netUSD !== null) {
            const sign = netUSD >= 0 ? '+' : '';
            profitUsdEl.textContent = `(${sign}$${Math.abs(netUSD).toFixed(2)})`;
            profitUsdEl.style.color = netUSD >= 0 ? '#a78bfa' : '#f97316';
        } else {
            profitUsdEl.textContent = '';
        }
    }
}

socket.on('daily_ledger_update', (ledger) => {
    globalLedger = ledger || {};
    const select = document.getElementById('ledger-month-select');

    // Extract all unique months from ledger keys (format: YYYY-MM)
    const monthsSet = new Set();
    Object.keys(globalLedger).forEach(dateStr => {
        const parts = dateStr.split('-');
        if (parts.length >= 2) {
            monthsSet.add(`${parts[0]}-${parts[1]}`);
        }
    });

    const months = Array.from(monthsSet).sort().reverse(); // Newest first

    // Month names map
    const monthNames = {
        '01': 'January', '02': 'February', '03': 'March', '04': 'April',
        '05': 'May', '06': 'June', '07': 'July', '08': 'August',
        '09': 'September', '10': 'October', '11': 'November', '12': 'December'
    };

    if (select) {
        // Backup current selection
        const prevSelection = selectedLedgerMonth || select.value;
        select.innerHTML = months.map(m => {
            const [yr, mn] = m.split('-');
            const name = monthNames[mn] || mn;
            return `<option value="${m}">${name} ${yr}</option>`;
        }).join('');

        // If previous selection is still valid, keep it; otherwise default to the newest month (first option)
        if (prevSelection && months.includes(prevSelection)) {
            select.value = prevSelection;
        } else if (months.length > 0) {
            select.value = months[0];
        }
        selectedLedgerMonth = select.value;

        // Ensure we listen to the change event if not already attached
        if (!select.dataset.listenerAttached) {
            select.addEventListener('change', (e) => {
                selectedLedgerMonth = e.target.value;
                renderDailyLedgerTable();
            });
            select.dataset.listenerAttached = 'true';
        }
    } else if (months.length > 0 && !selectedLedgerMonth) {
        selectedLedgerMonth = months[0];
    }

    renderDailyLedgerTable();
});

// ── Format Time ──
function formatTime(isoString) {
    const d = new Date(isoString);
    return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// ── Append Log to Terminal ──
function appendLog(log) {
    const entry   = document.createElement('div');
    entry.className = `log-entry log-${log.type}`;

    const timeSpan = document.createElement('span');
    timeSpan.className   = 'log-time';
    timeSpan.textContent = `[${formatTime(log.time)}]`;

    const msgSpan = document.createElement('span');
    msgSpan.textContent  = log.message;

    entry.appendChild(timeSpan);
    entry.appendChild(msgSpan);
    terminalEl.appendChild(entry);
    terminalEl.scrollTop = terminalEl.scrollHeight;
}

// ── Socket Events ──
socket.on('connect', () => {
    // Restore live indicator green styling
    liveIndicator.style.color = 'var(--success-green)';
    const pulse = liveIndicator.querySelector('.pulse');
    if (pulse) {
        pulse.style.backgroundColor = 'var(--success-green)';
        pulse.style.boxShadow = '0 0 10px var(--success-green)';
    }
    const textSpan = liveIndicator.querySelector('span');
    if (textSpan) textSpan.textContent = 'Live';
    appendLog({ type: 'info', message: 'Connected to Bot Backend WebSocket', time: new Date().toISOString() });
});

socket.on('disconnect', () => {
    applyBotStatus(false);
    // Make connection status visually obvious:
    botStatusBadge.textContent = '🔌 OFFLINE';
    botStatusBadge.className   = 'bot-badge bot-stopped';
    phaseDisplay.textContent = 'DISCONNECTED';
    phaseDisplay.className   = 'phase-display text-glow phase-STOPPED';
    
    // Change live indicator to offline/red
    liveIndicator.style.color = 'var(--danger-red)';
    const pulse = liveIndicator.querySelector('.pulse');
    if (pulse) {
        pulse.style.backgroundColor = 'var(--danger-red)';
        pulse.style.boxShadow = '0 0 10px var(--danger-red)';
    }
    const textSpan = liveIndicator.querySelector('span');
    if (textSpan) textSpan.textContent = 'Offline';
    
    appendLog({ type: 'error', message: 'Connection to bot backend lost! (Bot stopped in terminal)', time: new Date().toISOString() });
});

socket.on('connected', (data) => {
    // Legacy support for custom event
});

socket.on('log', (log) => {
    appendLog(log);
});

socket.on('state_update', (state) => {
    phaseDisplay.textContent = state.replace(/_/g, ' ');
    phaseDisplay.className   = 'phase-display text-glow';
    phaseDisplay.classList.add(`phase-${state}`);
});

socket.on('balance_update', (balances) => {
    if (balances.base !== undefined) {
        balCbtcEl.textContent = parseFloat(balances.base).toFixed(activePair.config.qtyDecimals ?? 6);
    }
    if (balances.quote !== undefined) {
        balUsdaEl.textContent = parseFloat(balances.quote).toFixed(activePair.config.priceDecimals ?? 2);
    }
    if (balances.feeBalance !== undefined && balFeeEl) {
        balFeeEl.textContent = parseFloat(balances.feeBalance).toFixed(4);
    }
    if (balances.feeAsset && feeAssetLabel) {
        feeAssetLabel.textContent = balances.feeAsset;
    }
    if (balances.CC !== undefined) {
        balCcEl.textContent = parseFloat(balances.CC).toFixed(4);
    }
});

socket.on('fee_status_update', (data) => {
    if (!data) return;
    if (feeAssetLabel && data.asset) feeAssetLabel.textContent = data.asset;
    if (balFeeEl && data.available !== undefined) {
        balFeeEl.textContent = parseFloat(data.available).toFixed(4);
    }
});

socket.on('reward_update', (data) => {
    if (data.canton_coin_earned_30d !== undefined) {
        const cc30d = parseFloat(data.canton_coin_earned_30d);
        lastRewardCc30d = cc30d;
        balCcEl.textContent      = cc30d.toLocaleString(undefined, { minimumFractionDigits: 3, maximumFractionDigits: 3 });
        if (mtdCc30dEl)    mtdCc30dEl.textContent    = cc30d.toLocaleString(undefined, { minimumFractionDigits: 3, maximumFractionDigits: 3 });
        if (mtdCcTotalEl)  mtdCcTotalEl.textContent   = parseFloat(data.total_canton_coin_earned || 0).toLocaleString(undefined, { minimumFractionDigits: 3, maximumFractionDigits: 3 });
        if (mtdTxn30dEl)   mtdTxn30dEl.textContent    = parseInt(data.transactions_30d || 0).toLocaleString();
        if (mtdTxnTotalEl) mtdTxnTotalEl.textContent  = parseInt(data.total_transactions || 0).toLocaleString();
        if (mtdVol30dEl)   mtdVol30dEl.textContent    = '$' + parseFloat(data.volume_30d || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (mtdUpdatedEl && data.calculated_at) {
            mtdUpdatedEl.textContent = new Date(data.calculated_at).toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
        }
        if (data.ccPriceUsd) ccPriceUsd = parseFloat(data.ccPriceUsd);
        updateRewardEstimation();
    }
});

// ── Bot Start/Stop Control ──
function applyBotStatus(running) {
    botIsRunning = running;
    if (running) {
        botStatusBadge.textContent = '▶ RUNNING';
        botStatusBadge.className   = 'bot-badge bot-running';
        botToggleBtn.textContent   = '⏸ Stop Bot';
        botToggleBtn.className     = 'bot-stop-btn';
        botToggleBtn.title         = 'Stop trading bot';
        liveIndicator.style.opacity = '1';
    } else {
        botStatusBadge.textContent = '⏸ STOPPED';
        botStatusBadge.className   = 'bot-badge bot-stopped';
        botToggleBtn.textContent   = '▶ Start Bot';
        botToggleBtn.className     = 'bot-start-btn';
        botToggleBtn.title         = 'Start trading bot';
        liveIndicator.style.opacity = '0.35';
        // Clear phase display when stopped
        phaseDisplay.textContent = 'STOPPED';
        phaseDisplay.className   = 'phase-display text-glow phase-STOPPED';
    }
}

botToggleBtn.addEventListener('click', () => {
    if (botIsRunning) {
        // Confirm before stopping
        if (!confirm('Are you sure you want to stop the bot? All active orders will be cancelled.')) return;
        socket.emit('bot_stop');
    } else {
        socket.emit('bot_start');
    }
    botToggleBtn.disabled = true;
    setTimeout(() => { botToggleBtn.disabled = false; }, 2000);
});

socket.on('bot_status', (data) => {
    applyBotStatus(data.running);
});

socket.on('stats_update', (stats) => {
    if (stats.successfulTrades !== undefined) {
        successTradesEl.textContent = stats.successfulTrades;
    }
});

socket.on('oracle_update', (data) => {
    // Ignore oracle updates when on stablecoin pair — it uses a fixed $1.0000 peg
    if (activePair.config && activePair.config.isStablecoin) return;
    if (data.price !== undefined) {
        currentOraclePrice        = parseFloat(data.price);
        const decimals = activePair.config.priceDecimals !== undefined ? activePair.config.priceDecimals : 2;
        oraclePriceEl.textContent = `$${currentOraclePrice.toFixed(decimals)}`;
        // Update oracle mode info panel
        if (modeOraclePrice)  modeOraclePrice.textContent = `$${currentOraclePrice.toFixed(decimals)}`;
        if (modeOracleBuy)    modeOracleBuy.textContent   = `$${(currentOraclePrice - currentBuyOffset).toFixed(decimals)}`;
        if (modeOracleSell)   modeOracleSell.textContent  = `$${(currentOraclePrice + currentSellOffset).toFixed(decimals)}`;
        updateSpreadPreviews();
    }
});

socket.on('orderbook_midprice', (data) => {
    if (!data) return;
    const bid   = parseFloat(data.bestBid || 0);
    const ask   = parseFloat(data.bestAsk || 0);
    const buyT  = parseFloat(data.targetBid || 0);
    const sellT = parseFloat(data.targetAsk || 0);
    const decimals = activePair.config.priceDecimals !== undefined ? activePair.config.priceDecimals : 2;

    if (modeObMidprice) {
        modeObMidprice.textContent = `Bid: $${bid.toFixed(decimals)} | Ask: $${ask.toFixed(decimals)}`;
    }
    if (modeObBuyTarget) {
        modeObBuyTarget.textContent = `$${buyT.toFixed(decimals)}`;
    }
    if (modeObSellTarget) {
        modeObSellTarget.textContent = `$${sellT.toFixed(decimals)}`;
    }
});

socket.on('current_spread', (data) => {
    currentBuyOffset  = data.buyOffset;
    currentSellOffset = data.sellOffset;
    buySlider.value   = data.buyOffset;
    buyInput.value    = data.buyOffset;
    sellSlider.value  = data.sellOffset;
    sellInput.value   = data.sellOffset;
    updateSpreadPreviews();
});

socket.on('pump_dump_status', (data) => {
    if (!pumpDumpGuardEl) return;
    
    // Update badge
    if (data.enabled === false) {
        pumpDumpGuardEl.textContent = '🛡️ GUARD: DISABLED';
        pumpDumpGuardEl.className = 'guard-badge guard-normal';
        pumpDumpGuardEl.style.color = '#9ca3af';
        pumpDumpGuardEl.style.background = 'rgba(255,255,255,0.05)';
        pumpDumpGuardEl.style.borderColor = 'rgba(255,255,255,0.1)';
    } else {
        pumpDumpGuardEl.style.color = '';
        pumpDumpGuardEl.style.background = '';
        pumpDumpGuardEl.style.borderColor = '';
        if (data.isPump) {
            pumpDumpGuardEl.textContent = '⚡ PUMP: BUY BLOCKED';
            pumpDumpGuardEl.className = 'guard-badge guard-pump';
        } else if (data.isDump) {
            pumpDumpGuardEl.textContent = '🛑 DUMP: SELL BLOCKED';
            pumpDumpGuardEl.className = 'guard-badge guard-dump';
        } else {
            pumpDumpGuardEl.textContent = '🛡️ GUARD: ACTIVE';
            pumpDumpGuardEl.className = 'guard-badge guard-normal';
        }
    }

    // Update live analytics card
    const decimals = activePair.config.priceDecimals !== undefined ? activePair.config.priceDecimals : 2;
    if (liveRollingChangeEl) {
        const prefix = data.percentChange >= 0 ? '+' : '';
        liveRollingChangeEl.textContent = `${prefix}${data.percentChange.toFixed(3)}% (${prefix}$${data.absoluteChange.toFixed(decimals)} USD)`;
        
        if (data.isPump) {
            liveRollingChangeEl.style.color = 'var(--warning-yellow)';
        } else if (data.isDump) {
            liveRollingChangeEl.style.color = 'var(--danger-red)';
        } else {
            liveRollingChangeEl.style.color = 'var(--success-green)';
        }
    }
    if (liveBasePriceEl) {
        liveBasePriceEl.textContent = data.basePrice ? data.basePrice.toFixed(decimals) : '—';
    }
    if (liveOraclePriceEl) {
        liveOraclePriceEl.textContent = data.currentPrice ? data.currentPrice.toFixed(decimals) : '—';
    }
});

// ── Pump/Dump Guard Configuration Listeners & Events ──
socket.on('guard_toggle_status', (data) => {
    if (!toggleGuardBtn) return;
    if (data.enabled) {
        toggleGuardBtn.textContent = 'Turn OFF Guard';
        toggleGuardBtn.style.background = '#ef4444'; // Red
    } else {
        toggleGuardBtn.textContent = 'Turn ON Guard';
        toggleGuardBtn.style.background = '#10b981'; // Green
    }
});

socket.on('pump_dump_config', (data) => {
    if (guardWindowSlider) {
        guardWindowSlider.value = data.windowSeconds;
        guardWindowInput.value = data.windowSeconds;
    }
    if (guardThresholdSlider) {
        guardThresholdSlider.value = data.thresholdPercent;
        guardThresholdInput.value = data.thresholdPercent;
    }
});

socket.on('guard_settings_applied', (data) => {
    if (guardWindowSlider) {
        guardWindowSlider.value = data.windowSeconds;
        guardWindowInput.value = data.windowSeconds;
    }
    if (guardThresholdSlider) {
        guardThresholdSlider.value = data.thresholdPercent;
        guardThresholdInput.value = data.thresholdPercent;
    }
    if (guardStatusMsg) {
        guardStatusMsg.textContent = 'Settings applied successfully!';
        guardStatusMsg.style.color = 'var(--success-green)';
        setTimeout(() => { guardStatusMsg.textContent = ''; }, 3000);
    }
});

socket.on('guard_settings_error', (data) => {
    if (guardStatusMsg) {
        guardStatusMsg.textContent = data.message;
        guardStatusMsg.style.color = 'var(--danger-red)';
        setTimeout(() => { guardStatusMsg.textContent = ''; }, 4000);
    }
});

if (guardWindowSlider && guardWindowInput) {
    guardWindowSlider.addEventListener('input', () => {
        guardWindowInput.value = guardWindowSlider.value;
    });
    guardWindowInput.addEventListener('input', () => {
        guardWindowSlider.value = guardWindowInput.value;
    });
}

if (guardThresholdSlider && guardThresholdInput) {
    guardThresholdSlider.addEventListener('input', () => {
        guardThresholdInput.value = guardThresholdSlider.value;
    });
    guardThresholdInput.addEventListener('input', () => {
        guardThresholdSlider.value = guardThresholdInput.value;
    });
}

if (applyGuardBtn) {
    applyGuardBtn.addEventListener('click', () => {
        const windowSeconds = parseInt(guardWindowInput.value);
        const thresholdPercent = parseFloat(guardThresholdInput.value);
        socket.emit('apply_guard_settings', { windowSeconds, thresholdPercent });
    });
}

if (toggleGuardBtn) {
    toggleGuardBtn.addEventListener('click', () => {
        const isCurrentlyEnabled = toggleGuardBtn.textContent.includes('OFF');
        socket.emit('toggle_guard', { enabled: !isCurrentlyEnabled });
    });
}

// ── Pricing Mode Control ──
function applyPricingMode(mode) {
    currentPricingMode = mode;

    // Badge
    modeBadge.textContent = mode === 'oracle' ? 'ORACLE' : 'ORDERBOOK';
    modeBadge.className   = `mode-badge mode-${mode}`;

    // Toggle buttons
    document.querySelectorAll('.mode-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.mode === mode);
    });

    // Info panels
    modeInfoOracle.classList.toggle('mode-info-hidden',    mode !== 'oracle');
    modeInfoOrderbook.classList.toggle('mode-info-hidden', mode !== 'orderbook');
}

document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        const mode = btn.dataset.mode;
        if (mode === currentPricingMode) return;
        socket.emit('set_pricing_mode', { mode });
        applyPricingMode(mode); // optimistic update
    });
});

socket.on('pricing_mode_update', (data) => {
    applyPricingMode(data.mode);
});

// ── Pair Switching ──
document.querySelectorAll('.pair-switch-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        const pair = btn.dataset.pair;
        if (pair === activePair.pair) return;
        socket.emit('switch_pair', { pair });
        // Disable buttons briefly to prevent spam
        document.querySelectorAll('.pair-switch-btn').forEach(b => b.disabled = true);
        setTimeout(() => {
            document.querySelectorAll('.pair-switch-btn').forEach(b => b.disabled = false);
        }, 2000);
    });
});

socket.on('pair_switched', (data) => {
    applyPairConfig(data);
});

socket.on('pair_switch_blocked', (data) => {
    const msg = data.message || 'Pair switch blocked due to locked balances.';
    alert(msg);
    appendLog({
        type: 'warning',
        message: `Pair switch blocked: ${msg}`,
        time: new Date().toISOString()
    });
});

socket.on('active_pair', (data) => {
    applyPairConfig(data);
});
