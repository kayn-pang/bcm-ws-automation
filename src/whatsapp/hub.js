import { EventEmitter } from 'node:events';
import { newId } from '../store.js';

/** The first number. Its login stays in data/whatsapp-auth, so existing installs keep working. */
export const MAIN_NUMBER = 'main';

/**
 * Several WhatsApp numbers, each linked as its own device with its own login.
 * Every number has one driver (Baileys or the demo driver). Events from the drivers
 * are passed on with the number's id:
 *   'state'   { numberId, ...state }
 *   'chats'   { numberId, chats }
 *   'ack'     { numberId, messageId, status }
 *   'numbers' [ list ]                     when a number is added, renamed or removed
 */
export class WhatsAppHub extends EventEmitter {
  constructor({ store, makeDriver, logger }) {
    super();
    this.store = store;
    this.makeDriver = makeDriver;
    this.log = logger;
    this.drivers = new Map();
    if (!Array.isArray(store.data.numbers) || !store.data.numbers.length) {
      store.data.numbers = [{ id: MAIN_NUMBER, label: '', createdAt: new Date().toISOString() }];
      store.touch();
    }
    for (const n of store.data.numbers) this.#attach(n);
  }

  get numbers() { return this.store.data.numbers; }

  #attach(number) {
    const driver = this.makeDriver(number);
    driver.on('state', (state) => this.emit('state', { numberId: number.id, ...state }));
    driver.on('chats', (chats) => this.emit('chats', { numberId: number.id, chats }));
    driver.on('ack', (ack) => this.emit('ack', { ...ack, numberId: number.id }));
    this.drivers.set(number.id, driver);
    return driver;
  }

  async init() {
    await Promise.all([...this.drivers.entries()].map(([id, d]) => d.init().catch((err) => {
      this.log.error({ number: id, err: err.message }, 'WhatsApp start failed');
    })));
  }

  async stop() {
    await Promise.all([...this.drivers.values()].map((d) => d.stop?.()));
  }

  ids() { return this.numbers.map((n) => n.id); }
  has(id) { return this.drivers.has(id); }

  driver(id) {
    const d = this.drivers.get(id);
    if (!d) throw Object.assign(new Error('That WhatsApp number was removed.'), { permanent: true, status: 404 });
    return d;
  }

  isConnected(id) { return !!this.drivers.get(id)?.isConnected(); }
  getState(id) { return this.driver(id).getState(); }
  listChats(id) { return this.drivers.get(id)?.listChats() || []; }
  phoneOf(id) { return this.drivers.get(id)?.getState().me?.phone || null; }

  /** Numbers with their connection state, for the dashboard. */
  list() {
    return this.numbers.map((n) => ({ ...n, ...this.drivers.get(n.id).getState() }));
  }

  add(label = '') {
    const number = { id: newId('n_'), label: cleanLabel(label), createdAt: new Date().toISOString() };
    this.numbers.push(number);
    this.store.touch();
    this.#attach(number);
    this.emit('numbers', this.list());
    return { ...number, ...this.drivers.get(number.id).getState() };
  }

  rename(id, label) {
    const number = this.numbers.find((n) => n.id === id);
    if (!number) throw Object.assign(new Error('That WhatsApp number was removed.'), { status: 404 });
    number.label = cleanLabel(label);
    this.store.touch();
    this.emit('numbers', this.list());
    return { ...number, ...this.getState(id) };
  }

  /** Unlink the number from WhatsApp, delete its saved login and forget it. */
  async remove(id) {
    if (id === MAIN_NUMBER) throw Object.assign(new Error('The first number can be unlinked, but not removed.'), { status: 400 });
    const driver = this.driver(id);
    await driver.logout().catch(() => {});
    await driver.stop?.();
    driver.removeAllListeners();
    this.drivers.delete(id);
    this.store.data.numbers = this.numbers.filter((n) => n.id !== id);
    this.store.touch();
    this.emit('numbers', this.list());
  }

  sendMessage(id, jid, payload) {
    return this.driver(id).sendMessage(jid, payload);
  }
}

const cleanLabel = (s) => String(s || '').trim().slice(0, 40);
