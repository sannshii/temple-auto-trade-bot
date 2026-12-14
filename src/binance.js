import WebSocket from 'ws';
import EventEmitter from 'events';
import { botEvents } from './logger.js';

export class BinanceOracle extends EventEmitter {
  constructor(symbol = 'btcusdt') {
    super();
    this.symbol = symbol;
    this.price = null;
    this.ws = null;
    this.isClosed = false;
  }

  start() {
    this.isClosed = false;
    console.log(`[Binance Oracle] Connecting to Binance WS for ${this.symbol}...`);
    this.ws = new WebSocket(`wss://stream.binance.com:9443/ws/${this.symbol}@trade`);

    this.ws.on('open', () => {
      console.log(`[Binance Oracle] Connected to Binance WS.`);
    });

    this.ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data);
        if (parsed.p) {
          this.price = parseFloat(parsed.p);
          this.emit('price', this.price);
          botEvents.emit('oracle_update', { price: this.price });
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    this.ws.on('close', () => {
      if (this.isClosed) return;
      console.log(`[Binance Oracle] Disconnected. Reconnecting in 5s...`);
      setTimeout(() => this.start(), 5000);
    });

    this.ws.on('error', (err) => {
      console.error(`[Binance Oracle] WS Error:`, err.message);
    });
  }

  stop() {
    this.isClosed = true;
    if (this.ws) {
      this.ws.close();
    }
  }

  getPrice() {
    return this.price;
  }
}
