import { EventEmitter } from 'events';

export const botEvents = new EventEmitter();

const originalLog = console.log;
const originalWarn = console.warn;
const originalError = console.error;

// Format objects safely
function formatArgs(args) {
  return args.map(arg => typeof arg === 'object' ? JSON.stringify(arg) : String(arg)).join(' ');
}

console.log = (...args) => {
  if (!global.tuiActive) {
    originalLog(...args);
  }
  botEvents.emit('log', { type: 'info', message: formatArgs(args), time: new Date().toISOString() });
};

console.warn = (...args) => {
  if (!global.tuiActive) {
    originalWarn(...args);
  }
  botEvents.emit('log', { type: 'warning', message: formatArgs(args), time: new Date().toISOString() });
};

console.error = (...args) => {
  if (!global.tuiActive) {
    originalError(...args);
  }
  botEvents.emit('log', { type: 'error', message: formatArgs(args), time: new Date().toISOString() });
};
