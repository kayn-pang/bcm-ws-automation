import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import QRCode from 'qrcode';
import { buildChatList } from './chats.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAIN_PHONE = '60123456789';
const jidOf = (phone) => `${phone}@s.whatsapp.net`;

const g = (me, id, subject, extra = {}) => ({
  id: `1203630${id}@g.us`,
  subject,
  size: extra.size ?? 20 + (Number(id) % 400),
  participants: [{ id: me, admin: extra.admin === false ? null : 'admin' }],
  ...extra,
  admin: undefined,
});

/** Fake communities and groups so the whole dashboard can be tried without a phone. */
function demoGroups(me) {
  const c1 = '1203630100000001@g.us';
  const c2 = '1203630100000002@g.us';
  const c3 = '1203630100000003@g.us';
  return [
    g(me, '100000001', 'Sunrise Traders Network', { isCommunity: true, size: 812 }),
    g(me, '100000011', 'Sunrise Traders Network', { isCommunityAnnounce: true, announce: true, linkedParent: c1, size: 812 }),
    g(me, '100000012', 'Sunrise · General Chat', { linkedParent: c1, size: 433 }),
    g(me, '100000013', 'Sunrise · Deals & Offers', { linkedParent: c1, announce: true, size: 517 }),

    g(me, '100000002', 'Yoga Studio Members', { isCommunity: true, size: 264 }),
    g(me, '100000021', 'Yoga Studio Members', { isCommunityAnnounce: true, announce: true, linkedParent: c2, size: 264 }),
    g(me, '100000022', 'Yoga · Beginners Class', { linkedParent: c2, size: 58 }),
    g(me, '100000023', 'Yoga · Weekend Retreat 2026', { linkedParent: c2, size: 31 }),

    g(me, '100000003', 'Property Investors Club', { isCommunity: true, size: 1490, admin: false }),
    g(me, '100000031', 'Property Investors Club', { isCommunityAnnounce: true, announce: true, linkedParent: c3, size: 1490, admin: false }),
    g(me, '100000032', 'Property · Q&A', { linkedParent: c3, size: 640, admin: false }),

    g(me, '100000041', 'Team Leads', { size: 9 }),
    g(me, '100000042', 'Webinar Attendees · Nov', { size: 187, announce: true }),
    g(me, '100000043', 'VIP Clients', { size: 46 }),
  ];
}

/** A second demo number: its own community, and one group it shares with the first number. */
function otherDemoGroups(me) {
  const c4 = '1203630100000004@g.us';
  return [
    g(me, '100000004', 'Hero Ladies Hong Kong', { isCommunity: true, size: 2210 }),
    g(me, '100000051', 'Hero Ladies Hong Kong', { isCommunityAnnounce: true, announce: true, linkedParent: c4, size: 2210 }),
    g(me, '100000052', 'Hero Ladies · 學員交流', { linkedParent: c4, size: 960 }),
    g(me, '100000042', 'Webinar Attendees · Nov', { size: 187, announce: true }),
    g(me, '100000061', 'CRW21 Live Training', { size: 341, announce: true }),
  ];
}

export class MockDriver extends EventEmitter {
  /** numberId 'main' keeps the original demo login file; other numbers get their own. */
  constructor({ dataDir, logger, failRate = 0.12, numberId = 'main' }) {
    super();
    this.numberId = numberId;
    this.sessionFile = path.join(dataDir, numberId === 'main' ? 'demo-session.json' : `demo-session-${numberId}.json`);
    this.log = logger;
    this.failRate = failRate;
    this.phone = MAIN_PHONE;
    this.state = { status: 'idle', qr: null, pairingCode: null, me: null, error: null, connectedAt: null, method: null, demo: true };
    this.groups = [];
    this.pending = null;
  }

  async init() {
    if (!fs.existsSync(this.sessionFile)) return;
    try {
      this.phone = JSON.parse(fs.readFileSync(this.sessionFile, 'utf8')).phone || this.#defaultPhone();
    } catch {
      this.phone = this.#defaultPhone();
    }
    this.#open();
  }

  #defaultPhone() {
    if (this.numberId === 'main') return MAIN_PHONE;
    const n = parseInt(crypto.createHash('sha1').update(this.numberId).digest('hex').slice(0, 8), 16) % 10000000;
    return `8529${String(n).padStart(7, '0')}`;
  }

  isConnected() { return this.state.status === 'connected'; }
  getState() { return { ...this.state }; }

  #setState(patch) {
    Object.assign(this.state, patch);
    this.emit('state', this.getState());
  }

  async connect({ method = 'qr', phone } = {}) {
    if (this.isConnected()) return;
    clearTimeout(this.pending);
    if (method === 'code') {
      const digits = String(phone || '').replace(/\D/g, '');
      if (digits.length < 10 || digits.startsWith('0')) throw new Error('Include the country code: Hong Kong 852 + 8 digits (e.g. 85291234567), Malaysia 60 + number without the first 0 (e.g. 60123456789).');
      const code = crypto.randomBytes(4).toString('hex').toUpperCase();
      this.phone = digits;
      this.#setState({ status: 'pairing', method: 'code', qr: null, pairingCode: `${code.slice(0, 4)}-${code.slice(4)}`, error: null });
    } else {
      this.phone = this.#defaultPhone();
      const qr = await QRCode.toDataURL(`demo-login-${crypto.randomBytes(16).toString('hex')}`, { margin: 1, width: 320 });
      this.#setState({ status: 'qr', method: 'qr', qr, pairingCode: null, error: null });
    }
    // In demo mode the "phone" links itself after a few seconds.
    this.pending = setTimeout(() => {
      fs.writeFileSync(this.sessionFile, JSON.stringify({ linkedAt: new Date().toISOString(), phone: this.phone }));
      this.#open();
    }, Number(process.env.MOCK_LINK_MS) || 6000);
  }

  #open() {
    const me = jidOf(this.phone);
    this.groups = this.phone === MAIN_PHONE ? demoGroups(me) : otherDemoGroups(me);
    this.#setState({
      status: 'connected', qr: null, pairingCode: null, error: null,
      connectedAt: new Date().toISOString(),
      me: { id: me, lid: null, name: this.phone === MAIN_PHONE ? 'Demo Account' : 'Demo HK Account', phone: this.phone },
    });
    this.emit('chats', this.listChats());
  }

  cancel() {
    clearTimeout(this.pending);
    this.#setState({ status: 'idle', qr: null, pairingCode: null, error: null });
  }

  async logout() {
    clearTimeout(this.pending);
    fs.rmSync(this.sessionFile, { force: true });
    this.groups = [];
    this.#setState({ status: 'idle', qr: null, pairingCode: null, me: null, error: null, connectedAt: null });
    this.emit('chats', []);
  }

  async stop() { clearTimeout(this.pending); }

  listChats() {
    return buildChatList(this.groups, [jidOf(this.phone)]);
  }

  async refreshChats() {
    if (!this.isConnected()) throw new Error('WhatsApp is not connected.');
    await sleep(400);
    this.emit('chats', this.listChats());
    return this.listChats();
  }

  async sendMessage(jid, { text, media }) {
    if (!this.isConnected()) throw new Error('WhatsApp is not connected.');
    const chat = this.listChats().find((c) => c.id === jid);
    if (!chat) throw new Error('This group was not found. The number may have left it.');
    if (!chat.canSend) {
      const err = new Error(chat.reason);
      err.permanent = true;
      throw err;
    }
    if (media && !fs.existsSync(media.path)) throw new Error('Attachment file is missing on disk.');
    await sleep(300 + Math.random() * 900);
    if (Math.random() < this.failRate) throw new Error('Simulated network timeout (demo mode)');
    const messageId = `DEMO${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    this.log.info({ chat: chat.name, chars: text?.length || 0, media: media?.fileName }, '[demo] pretend-sent message');
    setTimeout(() => this.emit('ack', { messageId, status: 'delivered' }), 1500 + Math.random() * 2000);
    if (Math.random() < 0.7) setTimeout(() => this.emit('ack', { messageId, status: 'read' }), 6000 + Math.random() * 8000);
    return { messageId };
  }
}
