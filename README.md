# Temple Canton Auto Trade Bot & Dashboard

An automated Market Maker & Swing Trading Bot built with Node.js for **Temple Exchange (Canton Network)**, featuring a real-time **Web Dashboard (Port 3001)** and an interactive **Terminal UI (TUI)**.

Updated for **Temple SDK `v2.1.19`**, **Loop SDK `v0.18.0`**, **Token Standard V2 (Standing Allocations)**, **Prepaid Fee Balance (`USDCx`)**, and the latest **live `USDCx` trading pairs** on Temple Mainnet.

---

## ✨ Key Features

1. **Multi-Pair Support (Live Temple `USDCx` Markets)**:
   - `CBTC/USDCx` (Canton Bitcoin) — Bybit Oracle `BTCUSDT`
   - `CC/USDCx` (Canton Coin) — Bybit Oracle `CCUSDT`
   - `BETH/USDCx` (Wrapped ETH) — Bybit Oracle `ETHUSDT`
   - `cSOL/USDCx` (Tokenized SOL) — Bybit Oracle `SOLUSDT`
   - `CHYPE/USDCx` (Tokenized HYPE) — Bybit Oracle `HYPEUSDT`
   - `eXAU/USDCx` (Ember Gold) — Bybit Oracle `XAUTUSDT`
   - `eXAG/USDCx` (Ember Silver) — Orderbook Mode
   - `SBC/USDCx` (Stablecoin) — Orderbook Mode + Peg Guard (`$0.9995 – $1.0005`)
2. **Dual Pricing Mode**:
   - **Oracle Mode**: Dynamically prices buy/sell orders from live **Bybit** WebSocket spot feeds ± configurable spread offsets.
   - **Temple Price (Orderbook) Mode**: Tracks live best bids/asks directly on the Temple orderbook (excluding own orders, with external liquidity checks).
3. **Token Standard V2 Auto-Deposit (Loop Wallet)**:
   - Monitors both on-chain **Loop Wallet** balances and **Temple Trading Account** balances.
   - Automatically submits Token Standard V2 standing-allocation deposits when trading balances run low, with settlement cooldowns and precision retries.
   - Automatically pays pending Loop Wallet network gas (`checkDueGas` / `payGas`).
4. **Prepaid Fee Balance Monitoring (`USDCx`)**:
   - Checks platform fee configuration (`getFeeConfig`) on startup and tracks live prepaid `fee_balances` from `getTradingBalance()`.
   - Automatically pauses trading on `insufficient_fee_balance` to prevent order spam.
5. **Pump & Dump Guard + Guardrails Layer**:
   - Blocks BUY orders during rapid pumps and SELL orders during rapid dumps within a configurable rolling window.
   - Includes **External Liquidity Guard**, **Oracle Deviation Guard**, **Spread Guard**, and **Stablecoin Peg Guard**.
6. **Interactive Web Dashboard & Terminal UI (TUI)**:
   - Safe startup: the bot always boots in **PAUSED** state until you explicitly start it.
   - Live pair switching via Web UI or `[P]` in the TUI.
   - Real-time controls for execution speed (`orders/min`), spread offsets, pricing mode, and Pump/Dump Guard thresholds.
   - Live **MTD Rewards (30d)** tracking with USD/IDR estimates and a local **Daily History Ledger (`ledger.json`)**.

---

## 📁 Project Structure

```text
temple-auto-trade-bot/
├── src/
│   ├── bot.js        # Main entry point: Temple SDK v2.1.19, Loop SDK v0.18.0, WS subscriptions & pair switching
│   ├── strategy.js   # Core trading engine (BUYING/SELLING/DEPOSITING, guardrails, fee & reward tracking, ledger)
│   ├── server.js     # Express + Socket.IO server for Web Dashboard & pair configurations
│   ├── tui.js        # Interactive Terminal Dashboard (keyboard controls: S/P/M/G/Q)
│   ├── bybit.js      # Bybit spot WebSocket price oracle with multi-endpoint fallback
│   ├── binance.js    # Alternative Binance spot WebSocket price oracle
│   ├── config.js     # Environment variable loader & strict network validator (.env)
│   └── logger.js     # Event emitter & log multiplexer for Web Dashboard and TUI
├── public/
│   ├── index.html    # Dark-mode Web Dashboard UI
│   ├── app.js        # Client-side Socket.IO handlers, live controls & daily ledger table
│   └── style.css     # Dashboard styles
├── .env.example      # Sanitized environment variable template (no real credentials)
├── .gitignore        # Excludes .env, ledger.json, *.log, *.csv, node_modules
├── package.json      # Dependencies & start script
└── LICENSE           # MIT License
```

---

## 🛠️ Installation & Setup

### Prerequisites
- **Node.js** v18+ (v20 or v22+ recommended)
- **Temple Exchange** account & API Key (`https://app.templedigitalgroup.com` → Developers)
- **Loop Wallet** Private Key & Canton `PARTY_ID`
- Funded **Prepaid Fee Balance (`USDCx`)** on Temple Exchange (required when `fee_enabled: true`)

### Setup Steps
1. **Clone the repository & install dependencies:**
   ```bash
   git clone https://github.com/sannshii/temple-auto-trade-bot.git
   cd temple-auto-trade-bot
   npm install
   ```

2. **Create `.env` from the template:**
   ```bash
   cp .env.example .env
   ```
   Fill in your credentials in `.env`:
   ```env
   API_KEY=your-temple-api-key-here
   PRIVATE_KEY=your-loop-wallet-private-key-here
   PARTY_ID=your-canton-party-id-here
   NETWORK=mainnet
   MAX_SPREAD_FROM_ORACLE=0.01
   DASHBOARD_PORT=3001
   TIMEZONE=UTC
   ```
   > ⚠️ **IMPORTANT:** Never commit or share your `.env`, `ledger.json`, `.csv`, or `.log` files.

3. **Run the Bot:**
   ```bash
   npm start
   ```
   Open **[http://localhost:3001](http://localhost:3001)** in your browser, select a pair & pricing mode, and click **▶ Start Bot**.

---

## ⚠️ Disclaimer

This software is an automated trading bot that interacts directly with real funds and smart contracts on the Canton Network. Always test on `NETWORK=testnet` first and verify your prepaid `USDCx` fee balance before trading on mainnet. All financial risks and trading outcomes are solely the responsibility of the user.
