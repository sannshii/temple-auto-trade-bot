import dotenv from 'dotenv';
dotenv.config();

const ALLOWED_NETWORKS = ['mainnet', 'testnet', 'devnet', 'localhost'];

export const config = {
  API_KEY: (process.env.API_KEY || '').trim(),
  PRIVATE_KEY: (process.env.PRIVATE_KEY || '').trim(),
  NETWORK: (process.env.NETWORK || 'testnet').trim(),
  MAX_SPREAD_FROM_ORACLE: parseFloat(process.env.MAX_SPREAD_FROM_ORACLE || '0.01'),
  PARTY_ID: (process.env.PARTY_ID || '').trim(),
  PUMP_DUMP_WINDOW_SECONDS: parseInt(process.env.PUMP_DUMP_WINDOW_SECONDS || '10', 10),
  PUMP_THRESHOLD_PERCENT: parseFloat(process.env.PUMP_THRESHOLD_PERCENT || '0.05'),
  GUARD_ENABLED: true,
  TIMEZONE: process.env.TIMEZONE || 'Asia/Jakarta',
  DASHBOARD_PORT: process.env.DASHBOARD_PORT || '3001',
};

export function validateConfig() {
  if (!config.API_KEY) {
    throw new Error('API_KEY is required in .env');
  }
  if (!config.PRIVATE_KEY) {
    throw new Error('PRIVATE_KEY is required in .env (for Loop Wallet)');
  }
  if (!config.PARTY_ID) {
    throw new Error('PARTY_ID is required in .env');
  }
  if (!ALLOWED_NETWORKS.includes(config.NETWORK)) {
    throw new Error(`Invalid NETWORK "${config.NETWORK}". Must be one of: ${ALLOWED_NETWORKS.join(', ')}`);
  }
}
