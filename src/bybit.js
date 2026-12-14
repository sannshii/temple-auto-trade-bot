import WebSocket from 'ws';
import EventEmitter from 'events';
import { botEvents } from './logger.js';

export class BybitOracle extends EventEmitter {
  constructor(symbol = 'CCUSDT') {
    super();
    this.symbol = symbol.toUpperCase();
    this.price = null;
    this.ws = null;
    this.endpoints = [
      `wss://stream.bytick.com/v5/public/spot`,
      `wss://stream.bybit.com/v5/public/spot`
    ];
    this.currentEndpointIndex = 0;
  }

  start() {
    this.isClosed = false;
    const url = this.endpoints[this.currentEndpointIndex];
    console.log(`[Bybit Oracle] Connecting to Bybit WS for ${this.symbol} using ${url}...`);
    this.ws = new WebSocket(url);
    let hasConnected = false;

    this.ws.on('open', () => {
      console.log(`[Bybit Oracle] Connected to Bybit WS at ${url}`);
      hasConnected = true;
      // Subscribe to the tickers topic
      const subMsg = {
        op: 'subscribe',
        args: [`tickers.${this.symbol}`]
      };
      this.ws.send(JSON.stringify(subMsg));
    });

    this.ws.on('message', (data) => {
      try {
        const parsed = JSON.parse(data);
        if (parsed.data) {
          // If data is an array (sometimes delta updates can be arrays or objects depending on category)
          const info = Array.isArray(parsed.data) ? parsed.data[0] : parsed.data;
          if (info && info.lastPrice) {
            this.price = parseFloat(info.lastPrice);
            this.emit('price', this.price);
            botEvents.emit('oracle_update', { price: this.price });
          }
        }
      } catch (err) {
        // Ignore parse errors
      }
    });

    this.ws.on('close', () => {
      if (this.isClosed) return;
      if (!hasConnected) {
        this.currentEndpointIndex = (this.currentEndpointIndex + 1) % this.endpoints.length;
      }
      console.log(`[Bybit Oracle] Disconnected. Reconnecting in 5s...`);
      setTimeout(() => this.start(), 5000);
    });

    this.ws.on('error', (err) => {
      console.error(`[Bybit Oracle] WS Error:`, err.message);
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
