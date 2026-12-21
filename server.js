'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { encode, decode } = require('@msgpack/msgpack');

const MAX_HISTORY = 500;
const HISTORY_LIMIT = 45;
const RATE_SAMPLE_LIMIT = 100;
const MIN_RATE_SAMPLES = 5;

function resultFromDice(d1, d2, d3) {
  const dice = [d1, d2, d3].map(Number);
  if (dice.some((n) => !Number.isInteger(n) || n < 1 || n > 6)) return null;
  const total = dice.reduce((a, b) => a + b, 0);
  return {
    d1: dice[0], d2: dice[1], d3: dice[2], total,
    result: total > 10 ? 'TAI' : 'XIU',
    isTriple: dice[0] === dice[1] && dice[1] === dice[2],
  };
}

function pick(obj, keys) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null && obj[key] !== '') return obj[key];
  }
  return undefined;
}

function normalizeSession(row) {
  if (!row || typeof row !== 'object') return null;
  const sid = pick(row, ['sid', 'sessionId', 'phien', 'Phien', 'Phiên', 'id']);
  const dice = resultFromDice(
    pick(row, ['d1', 'dice1', 'xuc_xac_1', 'Xuc_xac_1', 'xucXac1']),
    pick(row, ['d2', 'dice2', 'xuc_xac_2', 'Xuc_xac_2', 'xucXac2']),
    pick(row, ['d3', 'dice3', 'xuc_xac_3', 'Xuc_xac_3', 'xucXac3']),
  );
  if (sid === undefined || !dice) return null;
  const rawTotal = pick(row, ['total', 'sum', 'tong', 'Tong']);
  if (rawTotal !== undefined && Number(rawTotal) !== dice.total) return null;
  return {
    sid: String(sid), d1: dice.d1, d2: dice.d2, d3: dice.d3,
    total: dice.total, result: dice.result, isTriple: dice.isTriple,
    timestamp: pick(row, ['timestamp', 'time', 'createdAt', 'thoi_gian']) || null,
  };
}

function normalizeHistory(rows) {
  if (!Array.isArray(rows)) return [];
  const byId = new Map();
  for (const row of rows) {
    const item = normalizeSession(row);
    if (item) byId.set(item.sid, item);
  }
  const items = [...byId.values()];
  if (items.every((x) => /^\d+$/.test(x.sid))) {
    items.sort((a, b) => Number(a.sid) - Number(b.sid));
  }
  return items.slice(-MAX_HISTORY);
}

function opposite(side) { return side === 'TAI' ? 'XIU' : side === 'XIU' ? 'TAI' : null; }
function sideFromParity(value) { return Math.abs(value % 2) === 0 ? 'TAI' : 'XIU'; }
function parityLabel(value) { return Math.abs(value % 2) === 0 ? 'CHAN' : 'LE'; }

// Formula 1: (previous total + middle die) determines EVEN/ODD.
// The last three completed rounds determine whether the table is running thuận or nghịch.
function formulaTotalPlusDice2(history) {
  if (history.length < 3) return null;
  const sample = history.slice(-3);
  let direct = 0;
  let reverse = 0;
  for (const row of sample) {
    const expected = sideFromParity(row.total + row.d2);
    if (expected === row.result) direct += 1;
    else if (opposite(expected) === row.result) reverse += 1;
  }
  if (direct < 2 && reverse < 2) return null;
  if (direct === reverse) return null;
  const latest = history.at(-1);
  const base = sideFromParity(latest.total + latest.d2);
  return {
    name: 'tong_diem_xuc_xac_2',
    mode: direct > reverse ? 'THUAN' : 'NGHICH',
    side: direct > reverse ? base : opposite(base),
  };
}

// Formula 2: a confirmed 1-1 alternation predicts the opposite of the latest side.
// A broken A-B-A-A rhythm also reverses the latest side for the next round.
function formulaOneOne(history) {
  if (history.length < 2) return null;
  const a = history.slice(-2).map((x) => x.result);
  if (a[0] !== a[1]) {
    return { name: 'cau_1_1', mode: 'THUAN', side: opposite(a[1]) };
  }
  if (history.length >= 4) {
    const q = history.slice(-4).map((x) => x.result);
    if (q[0] !== q[1] && q[1] !== q[2] && q[2] === q[3]) {
      return { name: 'cau_1_1', mode: 'NGHICH', side: opposite(q[3]) };
    }
  }
  return null;
}

function trailingRun(rows) {
  if (!rows.length) return 0;
  const side = rows.at(-1).result;
  let count = 0;
  for (let i = rows.length - 1; i >= 0 && rows[i].result === side; i -= 1) count += 1;
  return count;
}

// Formula 3: follow a four-round streak; after a 5-7 round streak breaks,
// follow the first result on the new side as shown in the supplied formula.
function formulaStreak(history) {
  if (history.length < 4) return null;
  const latest = history.at(-1);
  const previous = history.slice(0, -1);
  const oldRun = trailingRun(previous);
  if (previous.length && previous.at(-1).result !== latest.result && oldRun >= 5 && oldRun <= 7) {
    return { name: 'dau_hieu_bat_bet', mode: 'BE_BET', side: latest.result };
  }
  const currentRun = trailingRun(history);
  if (currentRun >= 4 && currentRun <= 7) {
    return { name: 'dau_hieu_bat_bet', mode: 'THUAN', side: latest.result };
  }
  return null;
}

// Formula 4: find the most recent older round with the same total as the latest round.
// Compare (total + middle die) parity; same parity repeats the old result, opposite parity reverses it.
function formulaRepeatCode(history) {
  if (history.length < 2) return null;
  const latest = history.at(-1);
  const start = Math.max(0, history.length - HISTORY_LIMIT - 1);
  for (let i = history.length - 2; i >= start; i -= 1) {
    const old = history[i];
    if (old.total !== latest.total) continue;
    const oldParity = parityLabel(old.total + old.d2);
    const currentParity = parityLabel(latest.total + latest.d2);
    return {
      name: 'cau_loan_do_ma_lap',
      mode: oldParity === currentParity ? 'THUAN' : 'NGHICH',
      side: oldParity === currentParity ? old.result : opposite(old.result),
    };
  }
  return null;
}

function getFormulaSignals(history) {
  return [
    formulaTotalPlusDice2(history),
    formulaOneOne(history),
    formulaStreak(history),
    formulaRepeatCode(history),
  ].filter(Boolean);
}

function combineSignals(history) {
  const signals = getFormulaSignals(history);
  const tai = signals.filter((x) => x.side === 'TAI').length;
  const xiu = signals.filter((x) => x.side === 'XIU').length;
  if (tai >= 2 && tai > xiu) return { side: 'TAI', votes: tai, signals };
  if (xiu >= 2 && xiu > tai) return { side: 'XIU', votes: xiu, signals };
  return { side: null, votes: Math.max(tai, xiu), signals };
}

function backtest(history) {
  const checks = [];
  // Walk-forward: every decision sees only rounds strictly before the round being checked.
  for (let i = 4; i < history.length; i += 1) {
    const decision = combineSignals(history.slice(0, i));
    if (!decision.side) continue;
    checks.push(decision.side === history[i].result);
  }
  return checks.slice(-RATE_SAMPLE_LIMIT);
}

function getPattern(history, take = 12) {
  return history.slice(-take).map((x) => x.result === 'TAI' ? 'T' : 'X').join('-');
}

function predict(historyInput, targetSession = null) {
  const history = normalizeHistory(historyInput);
  const decision = combineSignals(history);
  const checks = backtest(history);
  const rate = checks.length >= MIN_RATE_SAMPLES
    ? Number((checks.filter(Boolean).length / checks.length * 100).toFixed(1))
    : null;
  return {
    targetSession: targetSession == null ? null : String(targetSession),
    side: decision.side,
    prediction: decision.side || 'CHO',
    rate,
    rateSamples: checks.length,
    votes: decision.votes,
    ruleCount: decision.signals.length,
    pattern: getPattern(history),
    signals: decision.signals,
    status: !decision.side ? 'CHO' : rate === null ? 'WAIT_RATE_SAMPLE' : 'SIGNAL',
  };
}

function reconcilePredictions(history, predictions) {
  const bySession = new Map(history.map((x) => [String(x.sid), x]));
  let changed = false;
  for (const prediction of predictions) {
    const actual = bySession.get(String(prediction.targetSession));
    if (actual && prediction.actual == null && prediction.side) {
      prediction.actual = actual.result;
      prediction.correct = prediction.side === actual.result;
      prediction.check = prediction.correct ? '✅' : '❌';
      changed = true;
    }
  }
  return changed;
}

const LOGIN_URL = 'https://api.azhkthg1.net/id';
const WS_BASE = 'wss://websocket.azhkthg1.net/wsbinary';
const HSK = 'kUHH2za4EuRjWGPk';
const LOGIN_AUTH = '5b06352693c74b649d6824f4a91ced44';
const DEVICE_ID = '3XO9KXIYx9E3g1y0ggmh';
const MSG = { LOGIN: 1, ZONE_PLUGIN: 6, PING: 7 };
const CMD = { START: 1002, RESULT: 1003, INFO: 1005, UPDATE_BETS: 1008 };
const STATE_NAMES = { 1: 'Khởi tạo', 2: 'Đang mở phiên', 3: 'Đang trả kết quả' };

function createLoginHash({ username, password, platformId, deviceId, timestamp }) {
  const raw = username.toLowerCase() + password + String(platformId) + deviceId + String(timestamp) + HSK;
  return crypto.createHash('md5').update(raw, 'utf8').digest('hex');
}

class SunwinClient {
  constructor({ username, password, onUpdate = () => {}, logger = () => {} }) {
    this.username = username;
    this.password = password;
    this.onUpdate = onUpdate;
    this.logger = logger;
    this.ws = null;
    this.pingTimer = null;
    this.pingSeq = 0;
    this.connectPromise = null;
    this.wsStatus = 'disconnected';
    this.errorCode = null;
    this.lastMessageAt = null;
    this.lastSnapshotAt = null;
    this.current = { sid: null, gS: null, rmT: 0, tFB: 50000, tFP: 20000, tai: { tU: 0, tB: 0 }, xiu: { tU: 0, tB: 0 }, dice: null };
    this.history = [];
    this.user = null;
    this.readyWaiters = [];
    this.loginData = null;
  }

  status() {
    return {
      status: this.wsStatus,
      authenticated: Boolean(this.loginData && this.wsStatus === 'connected'),
      lastMessageAt: this.lastMessageAt,
      lastSnapshotAt: this.lastSnapshotAt,
      errorCode: this.errorCode,
    };
  }

  async login() {
    if (!this.username || !this.password) {
      const err = new Error('Thiếu SUNWIN_USER hoặc SUNWIN_PASS trên Render.');
      err.code = 'SUNWIN_CREDENTIALS_MISSING';
      throw err;
    }
    const payload = {
      command: 'loginWebHash', username: this.username.trim().toLowerCase(), password: this.password,
      platformId: 4, advId: '', deviceId: DEVICE_ID, hash: '', brand: 'sun.win', sessionId: '',
      timestamp: String(Date.now()),
    };
    payload.hash = createLoginHash(payload);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    let response;
    try {
      response = await fetch(LOGIN_URL, {
        method: 'POST', signal: controller.signal,
        headers: {
          accept: '*/*', 'accept-language': 'vi-VN,vi;q=0.9,en;q=0.8',
          authorization: LOGIN_AUTH, 'content-type': 'application/json; charset=UTF-8',
          referer: 'https://web.sunwin.republican/',
        },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      const err = new Error(error.name === 'AbortError' ? 'Sunwin login timeout.' : 'Không kết nối được máy chủ đăng nhập Sunwin.');
      err.code = 'SUNWIN_LOGIN_NETWORK';
      throw err;
    } finally { clearTimeout(timeout); }
    if (!response.ok) {
      const err = new Error(`Sunwin login HTTP ${response.status}.`);
      err.code = 'SUNWIN_LOGIN_HTTP';
      throw err;
    }
    let parsed;
    try { parsed = await response.json(); } catch {
      const err = new Error('Sunwin trả về dữ liệu đăng nhập không hợp lệ.');
      err.code = 'SUNWIN_LOGIN_BAD_RESPONSE'; throw err;
    }
    if (parsed?.status !== 0 || !parsed?.data?.wsToken || !parsed?.data?.info || !parsed?.data?.signature) {
      const err = new Error(String(parsed?.data?.message || parsed?.message || 'Tài khoản không đăng nhập được hoặc Sunwin từ chối xác thực.').slice(0, 180));
      err.code = 'SUNWIN_LOGIN_REJECTED';
      throw err;
    }
    this.loginData = {
      wsToken: parsed.data.wsToken,
      info: parsed.data.info,
      signature: parsed.data.signature,
    };
    this.user = {
      username: parsed.data.user?.username || payload.username,
      displayName: parsed.data.user?.displayName || payload.username,
    };
    return this.loginData;
  }

  send(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(encode(payload));
    return true;
  }

  close() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    const old = this.ws;
    this.ws = null;
    this.loginData = null;
    if (old) { try { old.close(); } catch {} }
    this.wsStatus = 'disconnected';
  }

  async connect({ force = false } = {}) {
    if (!force && this.wsStatus === 'connected' && (this.lastMessageAt || this.lastSnapshotAt) && Date.now() - Date.parse(this.lastMessageAt || this.lastSnapshotAt) < 60000) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this._connect(force).catch((error) => {
      this.wsStatus = 'disconnected';
      this.errorCode = error.code || 'SUNWIN_CONNECT_FAILED';
      this.onUpdate();
      throw error;
    }).finally(() => { this.connectPromise = null; });
    return this.connectPromise;
  }

  async _connect(force) {
    if (force || this.ws) this.close();
    this.wsStatus = 'connecting';
    this.errorCode = null;
    this.onUpdate();
    const login = await this.login();
    const socket = new WebSocket(`${WS_BASE}?token=${encodeURIComponent(login.wsToken)}`);
    socket.binaryType = 'arraybuffer';
    this.ws = socket;

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error); else resolve();
      };
      const timeout = setTimeout(() => {
        const err = new Error('Sunwin không gửi snapshot trong 20 giây.');
        err.code = 'SUNWIN_WS_TIMEOUT';
        try { socket.close(); } catch {}
        finish(err);
      }, 20000);
      socket.addEventListener('open', () => {
        if (this.ws !== socket) return finish(new Error('WebSocket replaced'));
        this.send([MSG.LOGIN, 'MiniGame', '', '', { info: login.info, signature: login.signature }]);
        this.pingTimer = setInterval(() => {
          this.pingSeq += 1;
          this.send([MSG.PING, 'Simms', this.pingSeq, 0]);
        }, 5000);
        this.pingTimer.unref?.();
      }, { once: true });
      socket.addEventListener('message', async (event) => {
        if (this.ws !== socket) return;
        try {
          const msg = await this.decodeMessage(event.data);
          this.handleMessage(msg, finish);
          this.lastMessageAt = new Date().toISOString();
        } catch (error) {
          this.logger('WARN', `Không giải mã được message: ${error.message}`);
        }
      });
      socket.addEventListener('error', () => {
        const err = new Error('WebSocket Sunwin xảy ra lỗi kết nối.');
        err.code = 'SUNWIN_WS_ERROR';
        finish(err);
      });
      socket.addEventListener('close', () => {
        if (this.ws === socket) {
          this.ws = null;
          this.wsStatus = 'disconnected';
          if (this.pingTimer) clearInterval(this.pingTimer);
          this.pingTimer = null;
          this.loginData = null;
          this.onUpdate();
        }
      });
    });
  }

  async decodeMessage(data) {
    if (data instanceof ArrayBuffer) return decode(new Uint8Array(data));
    if (typeof Blob !== 'undefined' && data instanceof Blob) return decode(new Uint8Array(await data.arrayBuffer()));
    if (typeof data === 'string') return JSON.parse(data);
    if (ArrayBuffer.isView(data)) return decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return null;
  }

  handleMessage(msg, finishConnect) {
    if (!Array.isArray(msg)) return;
    if (msg[0] === MSG.LOGIN && msg[1] === true) {
      this.wsStatus = 'connected';
      this.send([MSG.ZONE_PLUGIN, 'MiniGame', 'taixiuPlugin', { cmd: CMD.INFO }]);
      this.onUpdate();
      return;
    }
    const body = msg.length > 1 && msg[1] && typeof msg[1] === 'object' ? msg[1] : null;
    if (!body || body.cmd == null) return;
    switch (Number(body.cmd)) {
      case 100:
        this.user = { username: String(body.u || this.username), displayName: String(body.dn || body.u || this.username) };
        break;
      case CMD.INFO:
        this.current = {
          ...this.current,
          sid: body.sid == null ? this.current.sid : String(body.sid),
          gS: Number(body.gS ?? this.current.gS),
          rmT: Number(body.rmT ?? 0),
          receivedAt: Date.now(),
          tFB: Number(body.tFB ?? 50000), tFP: Number(body.tFP ?? 20000),
          tai: this.readSide(body.gi, 'B'), xiu: this.readSide(body.gi, 'S'),
          dice: this.current.dice,
        };
        if (Array.isArray(body.htr)) {
          this.history = normalizeHistory(body.htr);
          this.current.dice = this.history.at(-1) || null;
        }
        this.lastSnapshotAt = new Date().toISOString();
        finishConnect?.();
        break;
      case CMD.START:
        this.current.sid = body.sid == null ? this.current.sid : String(body.sid);
        this.current.gS = 2;
        this.current.rmT = Number(body.rmT ?? this.current.tFB);
        this.current.receivedAt = Date.now();
        break;
      case CMD.RESULT: {
        const sid = body.sid ?? this.current.sid;
        const item = normalizeSession({ sid, d1: body.d1, d2: body.d2, d3: body.d3 });
        this.current.gS = 3;
        this.current.rmT = 0;
        this.current.receivedAt = Date.now();
        if (item) {
          const map = new Map(this.history.map((x) => [x.sid, x]));
          map.set(item.sid, item);
          this.history = normalizeHistory([...map.values()]);
          this.current.dice = item;
        }
        break;
      }
      case CMD.UPDATE_BETS:
        if (body.sid != null) this.current.sid = String(body.sid);
        this.current.tai = this.readSide(body.gi, 'B');
        this.current.xiu = this.readSide(body.gi, 'S');
        break;
      default:
        return;
    }
    this.onUpdate();
  }

  readSide(gi, side) {
    const entry = Array.isArray(gi) ? gi.find((x) => Number(x.aid) === 1) : null;
    const obj = entry?.[side] || {};
    return { users: Number(obj.tU || 0), amount: Number(obj.tB || 0) };
  }

  async ensureReady() {
    if (this.wsStatus !== 'connected' || !this.lastSnapshotAt || Date.now() - Date.parse(this.lastMessageAt || this.lastSnapshotAt) > 60000) {
      await this.connect({ force: this.wsStatus === 'connected' });
    }
    if (!this.lastSnapshotAt) {
      const err = new Error('Đã đăng nhập nhưng chưa nạp được dữ liệu phiên.');
      err.code = 'SUNWIN_NO_SNAPSHOT'; throw err;
    }
    return this.snapshot();
  }

  snapshot() {
    const remain = Math.max(0, Number(this.current.rmT || 0) - (this.current.receivedAt ? Date.now() - this.current.receivedAt : 0));
    return {
      connection: this.status(),
      user: this.user,
      currentSession: {
        id: this.current.sid,
        statusCode: this.current.gS,
        status: STATE_NAMES[this.current.gS] || 'Chưa rõ',
        remainingMs: remain,
        remainingSeconds: Math.ceil(remain / 1000),
        tai: this.current.tai,
        xiu: this.current.xiu,
      },
      latestResult: this.current.dice,
      history: this.history,
    };
  }
}

function sideLabel(side) {
  return side === 'TAI' ? 'Tài' : side === 'XIU' ? 'Xỉu' : null;
}

function resultLabel(result) {
  return result === 'TAI' ? 'Tài' : result === 'XIU' ? 'Xỉu' : null;
}

function safeLimit(value, fallback, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(parsed)));
}

function serializeCurrent(snapshot, latest, forecast, lastPrediction) {
  return {
    phien: snapshot?.currentSession?.id || forecast?.targetSession || null,
    phien_ket_qua: latest?.sid || null,
    xuc_xac_1: latest?.d1 ?? null,
    xuc_xac_2: latest?.d2 ?? null,
    xuc_xac_3: latest?.d3 ?? null,
    tong: latest?.total ?? null,
    ket_qua: resultLabel(latest?.result),
    du_doan_phien: forecast?.targetSession ?? null,
    du_doan: sideLabel(forecast?.side) || 'Chờ',
    ti_le: forecast?.rate ?? null,
    cau_hien_tai: forecast?.pattern || '',
    phien_truoc: lastPrediction?.check || null,
  };
}

// Actual history: the last 45 completed rounds, newest first.
// doi_chieu is null when no prediction was recorded for that round.
function serializeHistory(history, predictions, limit = 45) {
  const safeCount = safeLimit(limit, 45, 45);
  const predictionBySession = new Map(
    predictions.map((item) => [String(item.targetSession), item]),
  );

  return history.slice(-safeCount).reverse().map((row) => {
    const prediction = predictionBySession.get(String(row.sid));
    return {
      phien: String(row.sid),
      xuc_xac_1: row.d1,
      xuc_xac_2: row.d2,
      xuc_xac_3: row.d3,
      tong: row.total,
      ket_qua: resultLabel(row.result),
      du_doan: sideLabel(prediction?.side),
      doi_chieu: prediction?.check || null,
    };
  });
}

// Prediction history: only rounds for which the engine actually issued Tài/Xỉu.
// Result dice and check are filled after the official result arrives.
function serializePredictionHistory(history, predictions, limit = 100) {
  const safeCount = safeLimit(limit, 100, 500);
  const resultBySession = new Map(history.map((row) => [String(row.sid), row]));

  return predictions
    .filter((item) => item && item.targetSession != null && ['TAI', 'XIU'].includes(item.side))
    .slice(-safeCount)
    .reverse()
    .map((prediction) => {
      const actual = resultBySession.get(String(prediction.targetSession));
      return {
        phien: String(prediction.targetSession),
        du_doan: sideLabel(prediction.side),
        xuc_xac_1: actual?.d1 ?? null,
        xuc_xac_2: actual?.d2 ?? null,
        xuc_xac_3: actual?.d3 ?? null,
        tong: actual?.total ?? null,
        ket_qua: resultLabel(actual?.result),
        doi_chieu: prediction.check || null,
      };
    });
}

const HISTORY_KEYS = new Set(['lich_su', 'lich_su_du_doan']);
const OMIT = new Set(['undefined', 'function', 'symbol']);

function quote(value) {
  return JSON.stringify(value);
}

function stringifyResponse(value) {
  return formatValue(value, 0, null);
}

function formatValue(value, depth, key) {
  if (value === null) return 'null';

  const type = typeof value;
  if (type === 'string' || type === 'boolean') return quote(value);
  if (type === 'number') return Number.isFinite(value) ? quote(value) : 'null';
  if (type === 'bigint') throw new TypeError('Do not know how to serialize a BigInt');
  if (OMIT.has(type)) return 'null';

  if (typeof value.toJSON === 'function') {
    return formatValue(value.toJSON(), depth, key);
  }

  const indent = '  '.repeat(depth);
  const childIndent = '  '.repeat(depth + 1);

  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';

    // History is intentionally formatted as one compact JSON object per line.
    // The surrounding response and prediction object remain pretty-printed.
    if (HISTORY_KEYS.has(key)) {
      const rows = value.map((item) => {
        const json = JSON.stringify(item);
        return `${childIndent}${json === undefined ? 'null' : json}`;
      });
      return `[\n${rows.join(',\n')}\n${indent}]`;
    }

    const items = value.map((item) => `${childIndent}${formatValue(item, depth + 1, null)}`);
    return `[\n${items.join(',\n')}\n${indent}]`;
  }

  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined && !OMIT.has(typeof item));
  if (entries.length === 0) return '{}';

  const properties = entries.map(([name, item]) => {
    return `${childIndent}${quote(name)}: ${formatValue(item, depth + 1, name)}`;
  });
  return `{\n${properties.join(',\n')}\n${indent}}`;
}

function loadDotEnv() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}
loadDotEnv();

const PORT = Number(process.env.PORT || 3000);
const USER = process.env.SUNWIN_USER || '';
const PASS = process.env.SUNWIN_PASS || '';
const API_KEY = process.env.API_KEY || '';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PREDICTIONS_FILE = path.join(DATA_DIR, 'predictions.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const DASHBOARD_HTML = Buffer.from('PCFkb2N0eXBlIGh0bWw+CjxodG1sIGxhbmc9InZpIj4KPGhlYWQ+CiAgPG1ldGEgY2hhcnNldD0idXRmLTgiPgogIDxtZXRhIG5hbWU9InZpZXdwb3J0IiBjb250ZW50PSJ3aWR0aD1kZXZpY2Utd2lkdGgsaW5pdGlhbC1zY2FsZT0xLHZpZXdwb3J0LWZpdD1jb3ZlciI+CiAgPG1ldGEgbmFtZT0idGhlbWUtY29sb3IiIGNvbnRlbnQ9IiMwYzEwMTciPgogIDxtZXRhIG5hbWU9InJlZmVycmVyIiBjb250ZW50PSJuby1yZWZlcnJlciI+CiAgPHRpdGxlPlN1bndpbiDCtyBMaXZlIEpTT048L3RpdGxlPgogIDxzdHlsZT4KICAgIDpyb290e2NvbG9yLXNjaGVtZTpkYXJrOy0tYmc6IzBiMTAxNzstLXBhbmVsOiMxMjFhMjQ7LS1wYW5lbDI6IzE3MjIzMDstLWxpbmU6IzI3MzU0NTstLXRleHQ6I2VkZjJmNzstLW11dGVkOiM5MWEwYjI7LS1ibHVlOiM4M2I5ZjU7LS1ncmVlbjojNTVjNTliOy0tZ29sZDojZTJiZDcyOy0tcmVkOiNlYzg1OGI7LS1jeWFuOiM3OWNhZDh9CiAgICAqe2JveC1zaXppbmc6Ym9yZGVyLWJveH1ib2R5e21hcmdpbjowO2JhY2tncm91bmQ6cmFkaWFsLWdyYWRpZW50KGVsbGlwc2UgYXQgNTAlIC0xOCUsIzFkMzA0NSAwLHRyYW5zcGFyZW50IDU4JSksdmFyKC0tYmcpO2NvbG9yOnZhcigtLXRleHQpO2ZvbnQ6MTVweC8xLjU1IEludGVyLHN5c3RlbS11aSwtYXBwbGUtc3lzdGVtLEJsaW5rTWFjU3lzdGVtRm9udCwiU2Vnb2UgVUkiLHNhbnMtc2VyaWZ9CiAgICAud3JhcHt3aWR0aDptaW4oOTgwcHgsMTAwJSAtIDI4cHgpO21hcmdpbjoyMnB4IGF1dG8gNDhweH0udG9we2Rpc3BsYXk6ZmxleDthbGlnbi1pdGVtczpjZW50ZXI7anVzdGlmeS1jb250ZW50OnNwYWNlLWJldHdlZW47Z2FwOjEycHg7bWFyZ2luLWJvdHRvbToxNnB4fS5icmFuZHtmb250LXdlaWdodDo4NTA7bGV0dGVyLXNwYWNpbmc6LjA4ZW19LnN1Yntmb250LXNpemU6MTJweDtjb2xvcjp2YXIoLS1tdXRlZCl9LnN0YXR1c3tib3JkZXI6MXB4IHNvbGlkIHZhcigtLWxpbmUpO2JhY2tncm91bmQ6IzExMWEyNTtib3JkZXItcmFkaXVzOjMwcHg7cGFkZGluZzo2cHggMTFweDtjb2xvcjp2YXIoLS1tdXRlZCk7Zm9udC1zaXplOjEycHh9LnN0YXR1cy5va3tjb2xvcjp2YXIoLS1ncmVlbik7Ym9yZGVyLWNvbG9yOiMyODY4NTJ9LnN0YXR1cy53YWl0e2NvbG9yOnZhcigtLWdvbGQpfQogICAgLmNhcmR7YmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoMTU1ZGVnLHJnYmEoMjIsMzIsNDUsLjk3KSxyZ2JhKDE1LDIzLDMzLC45OSkpO2JvcmRlcjoxcHggc29saWQgdmFyKC0tbGluZSk7Ym9yZGVyLXJhZGl1czoxN3B4O3BhZGRpbmc6MTdweDtib3gtc2hhZG93OjAgMTJweCAzMHB4ICMwMDAyfS5ncmlke2Rpc3BsYXk6Z3JpZDtncmlkLXRlbXBsYXRlLWNvbHVtbnM6MS4wOGZyIC45MmZyO2dhcDoxM3B4fS5zdGFja3tkaXNwbGF5OmdyaWQ7Z2FwOjEzcHh9LmhlYWR7ZGlzcGxheTpmbGV4O2p1c3RpZnktY29udGVudDpzcGFjZS1iZXR3ZWVuO2FsaWduLWl0ZW1zOmNlbnRlcjtnYXA6MTBweDttYXJnaW4tYm90dG9tOjEycHh9LmV5ZWJyb3d7Y29sb3I6dmFyKC0tbXV0ZWQpO2ZvbnQtc2l6ZToxMXB4O2ZvbnQtd2VpZ2h0OjgwMDtsZXR0ZXItc3BhY2luZzouMTJlbTt0ZXh0LXRyYW5zZm9ybTp1cHBlcmNhc2V9LnNpZHtmb250LXNpemU6Y2xhbXAoMjRweCw1dncsMzRweCk7Zm9udC13ZWlnaHQ6ODUwO2xldHRlci1zcGFjaW5nOi0uMDRlbTtmb250LXZhcmlhbnQtbnVtZXJpYzp0YWJ1bGFyLW51bXN9Lm11dGVke2NvbG9yOnZhcigtLW11dGVkKX0uc21hbGx7Zm9udC1zaXplOjEycHh9LmRpY2V7ZGlzcGxheTpmbGV4O2dhcDo5cHg7bWFyZ2luOjEycHggMH0uZGlle3dpZHRoOjQ2cHg7aGVpZ2h0OjQ2cHg7ZGlzcGxheTpncmlkO3BsYWNlLWl0ZW1zOmNlbnRlcjtiYWNrZ3JvdW5kOiMwYzE0MWU7Ym9yZGVyOjFweCBzb2xpZCAjNDA1MzZhO2JvcmRlci1yYWRpdXM6MTJweDtmb250LXNpemU6MjBweDtmb250LXdlaWdodDo5MDB9LnJlc3VsdHtmb250LXdlaWdodDo4MDB9LnRhaXtjb2xvcjojZjBhMThkfS54aXV7Y29sb3I6IzgxZDBkZn0ucHJlZGljdGlvbntmb250LXNpemU6Y2xhbXAoMjlweCw3dncsNDNweCk7Zm9udC13ZWlnaHQ6OTAwO2xldHRlci1zcGFjaW5nOi0uMDRlbX0ud2FpdHtjb2xvcjp2YXIoLS1nb2xkKX0ucmF0ZXtmb250LXZhcmlhbnQtbnVtZXJpYzp0YWJ1bGFyLW51bXM7Zm9udC1zaXplOjI0cHg7Zm9udC13ZWlnaHQ6ODUwO2NvbG9yOnZhcigtLWJsdWUpfS5wYXR0ZXJue2ZvbnQtc2l6ZToxOXB4O2xldHRlci1zcGFjaW5nOi4wOGVtO3dvcmQtYnJlYWs6YnJlYWstd29yZH0ua2V5cm93e2Rpc3BsYXk6Z3JpZDtncmlkLXRlbXBsYXRlLWNvbHVtbnM6MWZyIGF1dG87Z2FwOjhweH0uaW5wdXR7d2lkdGg6MTAwJTttaW4td2lkdGg6MDtib3JkZXI6MXB4IHNvbGlkIHZhcigtLWxpbmUpO2JhY2tncm91bmQ6IzBkMTcyMjtjb2xvcjp2YXIoLS10ZXh0KTtib3JkZXItcmFkaXVzOjEwcHg7cGFkZGluZzoxMXB4IDEycHg7b3V0bGluZTpub25lfS5pbnB1dDpmb2N1c3tib3JkZXItY29sb3I6dmFyKC0tYmx1ZSl9LmJ0bntib3JkZXI6MXB4IHNvbGlkICM0NTY1OGE7YmFja2dyb3VuZDpsaW5lYXItZ3JhZGllbnQoMTgwZGVnLCMzMTVlOGMsIzI0NDU2NSk7Y29sb3I6I2YzZjhmZjtib3JkZXItcmFkaXVzOjEwcHg7cGFkZGluZzoxMHB4IDE0cHg7Zm9udC13ZWlnaHQ6NzUwO2N1cnNvcjpwb2ludGVyfS5idG46ZGlzYWJsZWR7b3BhY2l0eTouNTU7Y3Vyc29yOm5vdC1hbGxvd2VkfS5zdGF0c3tkaXNwbGF5OmdyaWQ7Z3JpZC10ZW1wbGF0ZS1jb2x1bW5zOnJlcGVhdCgzLDFmcik7Z2FwOjlweH0uc3RhdHtiYWNrZ3JvdW5kOiMwZDE2MjA7Ym9yZGVyOjFweCBzb2xpZCB2YXIoLS1saW5lKTtib3JkZXItcmFkaXVzOjEycHg7cGFkZGluZzoxMnB4fS5zdGF0IHN0cm9uZ3tkaXNwbGF5OmJsb2NrO2ZvbnQtc2l6ZToxOXB4O2ZvbnQtdmFyaWFudC1udW1lcmljOnRhYnVsYXItbnVtc30uaGlzdG9yeXt3aWR0aDoxMDAlO2JvcmRlci1jb2xsYXBzZTpjb2xsYXBzZTtmb250LXNpemU6MTNweH0uaGlzdG9yeSB0aCwuaGlzdG9yeSB0ZHt0ZXh0LWFsaWduOmxlZnQ7Ym9yZGVyLWJvdHRvbToxcHggc29saWQgIzI5Mzk0YztwYWRkaW5nOjlweCA3cHg7d2hpdGUtc3BhY2U6bm93cmFwfS5oaXN0b3J5IHRoe2ZvbnQtc2l6ZToxMHB4O2NvbG9yOnZhcigtLW11dGVkKTt0ZXh0LXRyYW5zZm9ybTp1cHBlcmNhc2U7bGV0dGVyLXNwYWNpbmc6LjA2ZW19LnNjcm9sbHtvdmVyZmxvdzphdXRvfS5qc29ue3doaXRlLXNwYWNlOnByZS13cmFwO3dvcmQtYnJlYWs6YnJlYWstd29yZDttYXgtaGVpZ2h0OjM2MHB4O292ZXJmbG93OmF1dG87YmFja2dyb3VuZDojMGExMTFhO2JvcmRlcjoxcHggc29saWQgdmFyKC0tbGluZSk7Ym9yZGVyLXJhZGl1czoxMXB4O3BhZGRpbmc6MTJweDtjb2xvcjojYzlkOGU4O2ZvbnQ6MTFweC8xLjU1IHVpLW1vbm9zcGFjZSxTRk1vbm8tUmVndWxhcixtb25vc3BhY2V9LmVycm9ye2NvbG9yOnZhcigtLXJlZCl9LmZvb3Rlcnt0ZXh0LWFsaWduOmNlbnRlcjtjb2xvcjojNzQ4NTliO2ZvbnQtc2l6ZToxMXB4O21hcmdpbi10b3A6MTZweH0ubm90aWNle21pbi1oZWlnaHQ6MThweH0KICAgIEBtZWRpYShtYXgtd2lkdGg6NzAwcHgpey53cmFwe3dpZHRoOmNhbGMoMTAwJSAtIDE4cHgpO21hcmdpbjoxMnB4IGF1dG8gMjhweH0uZ3JpZHtncmlkLXRlbXBsYXRlLWNvbHVtbnM6MWZyfS5jYXJke3BhZGRpbmc6MTRweDtib3JkZXItcmFkaXVzOjE0cHh9LnRvcHthbGlnbi1pdGVtczpmbGV4LXN0YXJ0fS5rZXlyb3d7Z3JpZC10ZW1wbGF0ZS1jb2x1bW5zOjFmcn0uYnRue3dpZHRoOjEwMCV9Lmhpc3Rvcnl7Zm9udC1zaXplOjEycHh9LnN0YXRze2dyaWQtdGVtcGxhdGUtY29sdW1uczpyZXBlYXQoMyxtaW5tYXgoMCwxZnIpKX0uZGlle3dpZHRoOjQycHg7aGVpZ2h0OjQycHh9fQogIDwvc3R5bGU+CjwvaGVhZD4KPGJvZHk+CjxtYWluIGNsYXNzPSJ3cmFwIj4KICA8aGVhZGVyIGNsYXNzPSJ0b3AiPjxkaXY+PGRpdiBjbGFzcz0iYnJhbmQiPlNVTldJTiBEQVRBPC9kaXY+PGRpdiBjbGFzcz0ic3ViIj5MaXZlIHNlc3Npb24gwrcgRm9ybXVsYSBzaWduYWxzIMK3IEhpc3Rvcnk8L2Rpdj48L2Rpdj48ZGl2IGlkPSJzdGF0dXMiIGNsYXNzPSJzdGF0dXMiPkNoxrBhIGvhur90IG7hu5FpPC9kaXY+PC9oZWFkZXI+CiAgPHNlY3Rpb24gY2xhc3M9ImNhcmQiIHN0eWxlPSJtYXJnaW4tYm90dG9tOjEzcHgiPgogICAgPGRpdiBjbGFzcz0iaGVhZCI+PGRpdj48ZGl2IGNsYXNzPSJleWVicm93Ij5BUEkgQUNDRVNTPC9kaXY+PHN0cm9uZz5L4bq/dCBu4buRaSBk4buvIGxp4buHdTwvc3Ryb25nPjwvZGl2PjxidXR0b24gaWQ9ImxvYWRCdG4iIGNsYXNzPSJidG4iPsSQxINuZyBuaOG6rXAgJiBu4bqhcCBk4buvIGxp4buHdTwvYnV0dG9uPjwvZGl2PgogICAgPGRpdiBjbGFzcz0ia2V5cm93Ij48aW5wdXQgaWQ9ImFwaUtleSIgY2xhc3M9ImlucHV0IiB0eXBlPSJwYXNzd29yZCIgYXV0b2NvbXBsZXRlPSJvZmYiIHBsYWNlaG9sZGVyPSJBUEkga2V5IChjaOG7iSBsxrB1IHRyb25nIGLhu5kgbmjhu5sgdHJhbmcpIj48YnV0dG9uIGlkPSJzYXZlS2V5IiBjbGFzcz0iYnRuIj5L4bq/dCBu4buRaTwvYnV0dG9uPjwvZGl2PgogICAgPGRpdiBpZD0ibm90aWNlIiBjbGFzcz0ic21hbGwgbXV0ZWQgbm90aWNlIiBzdHlsZT0ibWFyZ2luLXRvcDo4cHgiPlTDoGkga2hv4bqjbiBTdW53aW4gdsOgIFdlYlNvY2tldCB0b2tlbiBjaOG7iSDEkcaw4bujYyBsxrB1IOG7nyBzZXJ2ZXIuPC9kaXY+CiAgPC9zZWN0aW9uPgogIDxkaXYgY2xhc3M9ImdyaWQiPgogICAgPGRpdiBjbGFzcz0ic3RhY2siPgogICAgICA8c2VjdGlvbiBjbGFzcz0iY2FyZCI+CiAgICAgICAgPGRpdiBjbGFzcz0iaGVhZCI+PGRpdj48ZGl2IGNsYXNzPSJleWVicm93Ij5QSEnDik4gSEnhu4ZOIFThuqBJPC9kaXY+PGRpdiBjbGFzcz0ic2lkIiBpZD0ic2lkIj7igJQ8L2Rpdj48L2Rpdj48c3BhbiBjbGFzcz0ic21hbGwgbXV0ZWQiIGlkPSJyZXN1bHRTZXNzaW9uIj5L4bq/dCBxdeG6oyBwaGnDqm4g4oCUPC9zcGFuPjwvZGl2PgogICAgICAgIDxkaXYgY2xhc3M9ImV5ZWJyb3ciPljDmkMgWOG6rkMgUEhJw4pOIFbhu6pBIFhPTkc8L2Rpdj4KICAgICAgICA8ZGl2IGNsYXNzPSJkaWNlIiBpZD0iZGljZSI+PGRpdiBjbGFzcz0iZGllIj7igJQ8L2Rpdj48ZGl2IGNsYXNzPSJkaWUiPuKAlDwvZGl2PjxkaXYgY2xhc3M9ImRpZSI+4oCUPC9kaXY+PC9kaXY+CiAgICAgICAgPGRpdiBpZD0ibGF0ZXN0IiBjbGFzcz0icmVzdWx0IG11dGVkIj5DaMawYSBjw7MgZOG7ryBsaeG7h3U8L2Rpdj4KICAgICAgICA8ZGl2IGNsYXNzPSJleWVicm93IiBzdHlsZT0ibWFyZ2luLXRvcDoxOHB4Ij5E4buwIMSQT8OBTiBQSEnDik48L2Rpdj4KICAgICAgICA8ZGl2IGlkPSJwcmVkaWN0aW9uIiBjbGFzcz0icHJlZGljdGlvbiB3YWl0Ij5DSOG7nDwvZGl2PgogICAgICAgIDxkaXYgY2xhc3M9InNtYWxsIG11dGVkIiBpZD0icHJlZGljdGlvblRhcmdldCI+UGhpw6puIG3hu6VjIHRpw6p1OiDigJQ8L2Rpdj4KICAgICAgPC9zZWN0aW9uPgogICAgICA8c2VjdGlvbiBjbGFzcz0iY2FyZCI+CiAgICAgICAgPGRpdiBjbGFzcz0iZXllYnJvdyI+VOG7iCBM4buGIEtJ4buCTSBDSOG7qE5HPC9kaXY+CiAgICAgICAgPGRpdiBjbGFzcz0icmF0ZSIgaWQ9InJhdGUiPuKAlDwvZGl2PgogICAgICAgIDxkaXYgY2xhc3M9InNtYWxsIG11dGVkIiBpZD0icmF0ZUluZm8iPkNoxrBhIMSR4bunIG3huqt1IGThu7EgxJFvw6FuIMSR4buDIHTDrW5oIHThu4kgbOG7hy48L2Rpdj4KICAgICAgICA8ZGl2IGNsYXNzPSJleWVicm93IiBzdHlsZT0ibWFyZ2luLXRvcDoxNnB4Ij5D4bqmVSBISeG7hk4gVOG6oEk8L2Rpdj4KICAgICAgICA8ZGl2IGNsYXNzPSJwYXR0ZXJuIiBpZD0icGF0dGVybiI+4oCUPC9kaXY+CiAgICAgICAgPGRpdiBjbGFzcz0ic21hbGwgbXV0ZWQiIHN0eWxlPSJtYXJnaW4tdG9wOjlweCI+S2nhu4NtIHRyYSBwaGnDqm4gdHLGsOG7m2M6IDxzdHJvbmcgaWQ9InByZXZpb3VzQ2hlY2siPuKAlDwvc3Ryb25nPjwvZGl2PgogICAgICA8L3NlY3Rpb24+CiAgICA8L2Rpdj4KICAgIDxkaXYgY2xhc3M9InN0YWNrIj4KICAgICAgPHNlY3Rpb24gY2xhc3M9ImNhcmQiPgogICAgICAgIDxkaXYgY2xhc3M9ImV5ZWJyb3ciPkvhur5UIFFV4bqiIEfhuqZOIE5I4bqkVDwvZGl2PgogICAgICAgIDxkaXYgY2xhc3M9InN0YXRzIiBzdHlsZT0ibWFyZ2luLXRvcDoxMnB4Ij4KICAgICAgICAgIDxkaXYgY2xhc3M9InN0YXQiPjxzcGFuIGNsYXNzPSJzbWFsbCBtdXRlZCI+VOG7lW5nIMSRaeG7g208L3NwYW4+PHN0cm9uZyBpZD0idG90YWwiPuKAlDwvc3Ryb25nPjwvZGl2PgogICAgICAgICAgPGRpdiBjbGFzcz0ic3RhdCI+PHNwYW4gY2xhc3M9InNtYWxsIG11dGVkIj5L4bq/dCBxdeG6ozwvc3Bhbj48c3Ryb25nIGlkPSJyZXN1bHQiPuKAlDwvc3Ryb25nPjwvZGl2PgogICAgICAgICAgPGRpdiBjbGFzcz0ic3RhdCI+PHNwYW4gY2xhc3M9InNtYWxsIG11dGVkIj5QaGnDqm48L3NwYW4+PHN0cm9uZyBpZD0icm91bmQiPuKAlDwvc3Ryb25nPjwvZGl2PgogICAgICAgIDwvZGl2PgogICAgICA8L3NlY3Rpb24+CiAgICAgIDxzZWN0aW9uIGNsYXNzPSJjYXJkIj4KICAgICAgICA8ZGl2IGNsYXNzPSJoZWFkIj48ZGl2PjxkaXYgY2xhc3M9ImV5ZWJyb3ciPkpTT04gR+G7jE48L2Rpdj48c3Ryb25nPkThu68gbGnhu4d1IGNow61uaDwvc3Ryb25nPjwvZGl2PjxidXR0b24gY2xhc3M9ImJ0biIgaWQ9ImNvcHlKc29uIj5TYW8gY2jDqXA8L2J1dHRvbj48L2Rpdj4KICAgICAgICA8cHJlIGNsYXNzPSJqc29uIiBpZD0ianNvbiI+Q2jGsGEgbuG6oXAgZOG7ryBsaeG7h3UuPC9wcmU+CiAgICAgIDwvc2VjdGlvbj4KICAgIDwvZGl2PgogIDwvZGl2PgogIDxzZWN0aW9uIGNsYXNzPSJjYXJkIiBzdHlsZT0ibWFyZ2luLXRvcDoxM3B4Ij4KICAgIDxkaXYgY2xhc3M9ImhlYWQiPjxkaXY+PGRpdiBjbGFzcz0iZXllYnJvdyI+SElTVE9SWSDCtyA0NSBQSEnDik4gVEjhu7BDIFThur48L2Rpdj48c3Ryb25nPkzhu4tjaCBz4butIGvhur90IHF14bqjPC9zdHJvbmc+PC9kaXY+PHNwYW4gY2xhc3M9InNtYWxsIG11dGVkIiBpZD0iaGlzdG9yeUNvdW50Ij4wIHBoacOqbjwvc3Bhbj48L2Rpdj4KICAgIDxkaXYgY2xhc3M9InNjcm9sbCI+PHRhYmxlIGNsYXNzPSJoaXN0b3J5Ij48dGhlYWQ+PHRyPjx0aD5QaGnDqm48L3RoPjx0aD5Yw7pjIHjhuq9jPC90aD48dGg+VOG7lW5nPC90aD48dGg+S+G6v3QgcXXhuqM8L3RoPjx0aD5E4buxIMSRb8OhbjwvdGg+PHRoPsSQ4buRaSBjaGnhur91PC90aD48L3RyPjwvdGhlYWQ+PHRib2R5IGlkPSJoaXN0b3J5Um93cyI+PHRyPjx0ZCBjb2xzcGFuPSI2IiBjbGFzcz0ibXV0ZWQiPkNoxrBhIGPDsyBk4buvIGxp4buHdS48L3RkPjwvdHI+PC90Ym9keT48L3RhYmxlPjwvZGl2PgogIDwvc2VjdGlvbj4KICA8c2VjdGlvbiBjbGFzcz0iY2FyZCIgc3R5bGU9Im1hcmdpbi10b3A6MTNweCI+CiAgICA8ZGl2IGNsYXNzPSJoZWFkIj48ZGl2PjxkaXYgY2xhc3M9ImV5ZWJyb3ciPlBSRURJQ1RJT04gSElTVE9SWTwvZGl2PjxzdHJvbmc+TOG7i2NoIHPhu60gcGhpw6puIMSRw6MgZOG7sSDEkW/DoW48L3N0cm9uZz48L2Rpdj48c3BhbiBjbGFzcz0ic21hbGwgbXV0ZWQiIGlkPSJwcmVkaWN0aW9uSGlzdG9yeUNvdW50Ij4wIHBoacOqbjwvc3Bhbj48L2Rpdj4KICAgIDxkaXYgY2xhc3M9InNjcm9sbCI+PHRhYmxlIGNsYXNzPSJoaXN0b3J5Ij48dGhlYWQ+PHRyPjx0aD5QaGnDqm48L3RoPjx0aD5E4buxIMSRb8OhbjwvdGg+PHRoPljDumMgeOG6r2M8L3RoPjx0aD5U4buVbmc8L3RoPjx0aD5L4bq/dCBxdeG6ozwvdGg+PHRoPsSQ4buRaSBjaGnhur91PC90aD48L3RyPjwvdGhlYWQ+PHRib2R5IGlkPSJwcmVkaWN0aW9uSGlzdG9yeVJvd3MiPjx0cj48dGQgY29sc3Bhbj0iNiIgY2xhc3M9Im11dGVkIj5DaMawYSBjw7MgZOG7sSDEkW/DoW4uPC90ZD48L3RyPjwvdGJvZHk+PC90YWJsZT48L2Rpdj4KICA8L3NlY3Rpb24+CiAgPGRpdiBjbGFzcz0ic21hbGwgbXV0ZWQiIHN0eWxlPSJtYXJnaW4tdG9wOjEycHgiPkPDtG5nIHRo4bupYyBjaOG7iSBwaMOibiB0w61jaCBt4bqrdSBs4buLY2ggc+G7rSwga2jDtG5nIGLhuqNvIMSR4bqjbSBr4bq/dCBxdeG6oyB0xrDGoW5nIGxhaS4gQVBJIGNo4buJIMSR4buNYyBk4buvIGxp4buHdSB2w6AgZOG7sSDEkW/DoW4sIGtow7RuZyDEkeG6t3QgY8aw4bujYy48L2Rpdj4KICA8ZGl2IGNsYXNzPSJmb290ZXIiPlNVTldJTiBKU09OIFNFUlZJQ0UgwrcgQVBJIGtleSBraMO0bmcgxJHGsOG7o2MgbMawdSB2w6BvIGxvY2FsU3RvcmFnZS48L2Rpdj4KPC9tYWluPgo8c2NyaXB0PgooKCkgPT4gewogICd1c2Ugc3RyaWN0JzsKICBsZXQgYXBpS2V5ID0gJyc7CiAgbGV0IGJ1c3kgPSBmYWxzZTsKICBsZXQgdGltZXIgPSBudWxsOwogIGxldCBsYXN0UGF5bG9hZCA9IG51bGw7CiAgY29uc3QgJCA9IChpZCkgPT4gZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoaWQpOwogIGNvbnN0IHNldFN0YXR1cyA9ICh0ZXh0LCBraW5kID0gJycpID0+IHsgJCgnc3RhdHVzJykudGV4dENvbnRlbnQgPSB0ZXh0OyAkKCdzdGF0dXMnKS5jbGFzc05hbWUgPSBgc3RhdHVzICR7a2luZH1gOyB9OwogIGNvbnN0IHNob3dFcnJvciA9IChtZXNzYWdlKSA9PiB7ICQoJ25vdGljZScpLnRleHRDb250ZW50ID0gbWVzc2FnZTsgJCgnbm90aWNlJykuY2xhc3NOYW1lID0gJ3NtYWxsIGVycm9yIG5vdGljZSc7IH07CiAgZnVuY3Rpb24gcmVuZGVyTWFpbihkYXRhKSB7CiAgICBsYXN0UGF5bG9hZCA9IGRhdGE7CiAgICAkKCdzaWQnKS50ZXh0Q29udGVudCA9IGRhdGEucGhpZW4gfHwgJ+KAlCc7CiAgICAkKCdyZXN1bHRTZXNzaW9uJykudGV4dENvbnRlbnQgPSBgS+G6v3QgcXXhuqMgcGhpw6puICR7ZGF0YS5waGllbl9rZXRfcXVhIHx8ICfigJQnfWA7CiAgICBjb25zdCB2YWx1ZXMgPSBbZGF0YS54dWNfeGFjXzEsIGRhdGEueHVjX3hhY18yLCBkYXRhLnh1Y194YWNfM107CiAgICAkKCdkaWNlJykucmVwbGFjZUNoaWxkcmVuKCk7CiAgICB2YWx1ZXMuZm9yRWFjaCgobikgPT4geyBjb25zdCBlbCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ2RpdicpOyBlbC5jbGFzc05hbWUgPSAnZGllJzsgZWwudGV4dENvbnRlbnQgPSBuID8/ICfigJQnOyAkKCdkaWNlJykuYXBwZW5kQ2hpbGQoZWwpOyB9KTsKICAgICQoJ2xhdGVzdCcpLnRleHRDb250ZW50ID0gZGF0YS5rZXRfcXVhID8gYCR7ZGF0YS50b25nfSDEkWnhu4NtIMK3ICR7ZGF0YS5rZXRfcXVhfWAgOiAnQ2jGsGEgY8OzIGvhur90IHF14bqjJzsKICAgICQoJ2xhdGVzdCcpLmNsYXNzTmFtZSA9IGByZXN1bHQgJHtkYXRhLmtldF9xdWEgPT09ICdUw6BpJyA/ICd0YWknIDogZGF0YS5rZXRfcXVhID09PSAnWOG7iXUnID8gJ3hpdScgOiAnbXV0ZWQnfWA7CiAgICAkKCdwcmVkaWN0aW9uJykudGV4dENvbnRlbnQgPSBkYXRhLmR1X2RvYW4gfHwgJ0No4budJzsKICAgICQoJ3ByZWRpY3Rpb24nKS5jbGFzc05hbWUgPSBgcHJlZGljdGlvbiAke2RhdGEuZHVfZG9hbiA9PT0gJ1TDoGknID8gJ3RhaScgOiBkYXRhLmR1X2RvYW4gPT09ICdY4buJdScgPyAneGl1JyA6ICd3YWl0J31gOwogICAgJCgncHJlZGljdGlvblRhcmdldCcpLnRleHRDb250ZW50ID0gYFBoacOqbiBt4bulYyB0acOqdTogJHtkYXRhLmR1X2RvYW5fcGhpZW4gfHwgJ+KAlCd9YDsKICAgICQoJ3JhdGUnKS50ZXh0Q29udGVudCA9IGRhdGEudGlfbGUgPT0gbnVsbCA/ICdDaMawYSDEkeG7pyBt4bqrdScgOiBgJHtkYXRhLnRpX2xlfSVgOwogICAgJCgncmF0ZUluZm8nKS50ZXh0Q29udGVudCA9IGRhdGEudGlfbGUgPT0gbnVsbCA/ICdU4buJIGzhu4cgY2jhu4kgaGnhu4NuIHRo4buLIGtoaSBjw7Mgw610IG5o4bqldCA1IGzGsOG7o3QgZOG7sSDEkW/DoW4gxJHDoyBraeG7g20gY2jhu6luZy4nIDogJ1Thu4kgbOG7hyDEkcO6bmcgdGjhu7FjIHThur8gdHJvbmcgYmFja3Rlc3QgY3Xhu5FuIGNoaeG6v3UgY+G7p2EgYuG7mSBjw7RuZyB0aOG7qWMuJzsKICAgICQoJ3BhdHRlcm4nKS50ZXh0Q29udGVudCA9IGRhdGEuY2F1X2hpZW5fdGFpIHx8ICfigJQnOwogICAgJCgncHJldmlvdXNDaGVjaycpLnRleHRDb250ZW50ID0gZGF0YS5waGllbl90cnVvYyB8fCAn4oCUJzsKICAgICQoJ3RvdGFsJykudGV4dENvbnRlbnQgPSBkYXRhLnRvbmcgPz8gJ+KAlCc7CiAgICAkKCdyZXN1bHQnKS50ZXh0Q29udGVudCA9IGRhdGEua2V0X3F1YSB8fCAn4oCUJzsKICAgICQoJ3Jlc3VsdCcpLmNsYXNzTmFtZSA9IGRhdGEua2V0X3F1YSA9PT0gJ1TDoGknID8gJ3RhaScgOiBkYXRhLmtldF9xdWEgPT09ICdY4buJdScgPyAneGl1JyA6ICcnOwogICAgJCgncm91bmQnKS50ZXh0Q29udGVudCA9IGRhdGEucGhpZW5fa2V0X3F1YSB8fCAn4oCUJzsKICAgICQoJ2pzb24nKS50ZXh0Q29udGVudCA9IEpTT04uc3RyaW5naWZ5KGRhdGEsIG51bGwsIDIpOwogIH0KICBmdW5jdGlvbiBzZXRDaGVja0NvbG9yKGNlbGwsIGNoZWNrKSB7CiAgICBjZWxsLnN0eWxlLmNvbG9yID0gY2hlY2sgPT09ICfinIUnID8gJ3ZhcigtLWdyZWVuKScgOiBjaGVjayA9PT0gJ+KdjCcgPyAndmFyKC0tcmVkKScgOiAndmFyKC0tbXV0ZWQpJzsKICB9CiAgZnVuY3Rpb24gcmVuZGVySGlzdG9yeShkYXRhKSB7CiAgICBjb25zdCByb3dzID0gQXJyYXkuaXNBcnJheShkYXRhLmxpY2hfc3UpID8gZGF0YS5saWNoX3N1IDogW107CiAgICAkKCdoaXN0b3J5Q291bnQnKS50ZXh0Q29udGVudCA9IGAke3Jvd3MubGVuZ3RofSBwaGnDqm5gOwogICAgJCgnaGlzdG9yeVJvd3MnKS5yZXBsYWNlQ2hpbGRyZW4oKTsKICAgIHJvd3MuZm9yRWFjaCgoaXRlbSkgPT4gewogICAgICBjb25zdCB0ciA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ3RyJyk7CiAgICAgIGNvbnN0IGNlbGxzID0gW2l0ZW0ucGhpZW4sIFtpdGVtLnh1Y194YWNfMSwgaXRlbS54dWNfeGFjXzIsIGl0ZW0ueHVjX3hhY18zXS5qb2luKCctJyksIGl0ZW0udG9uZywgaXRlbS5rZXRfcXVhLCBpdGVtLmR1X2RvYW4gfHwgJ+KAlCcsIGl0ZW0uZG9pX2NoaWV1IHx8ICfigJQnXTsKICAgICAgY2VsbHMuZm9yRWFjaCgodmFsdWUsIGluZGV4KSA9PiB7CiAgICAgICAgY29uc3QgdGQgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCd0ZCcpOyB0ZC50ZXh0Q29udGVudCA9IHZhbHVlID8/ICfigJQnOwogICAgICAgIGlmIChpbmRleCA9PT0gMykgdGQuY2xhc3NOYW1lID0gaXRlbS5rZXRfcXVhID09PSAnVMOgaScgPyAndGFpJyA6IGl0ZW0ua2V0X3F1YSA9PT0gJ1jhu4l1JyA/ICd4aXUnIDogJyc7CiAgICAgICAgaWYgKGluZGV4ID09PSA1KSBzZXRDaGVja0NvbG9yKHRkLCBpdGVtLmRvaV9jaGlldSk7CiAgICAgICAgdHIuYXBwZW5kQ2hpbGQodGQpOwogICAgICB9KTsKICAgICAgJCgnaGlzdG9yeVJvd3MnKS5hcHBlbmRDaGlsZCh0cik7CiAgICB9KTsKICB9CiAgZnVuY3Rpb24gcmVuZGVyUHJlZGljdGlvbkhpc3RvcnkoZGF0YSkgewogICAgY29uc3Qgcm93cyA9IEFycmF5LmlzQXJyYXkoZGF0YS5saWNoX3N1X2R1X2RvYW4pID8gZGF0YS5saWNoX3N1X2R1X2RvYW4gOiBbXTsKICAgICQoJ3ByZWRpY3Rpb25IaXN0b3J5Q291bnQnKS50ZXh0Q29udGVudCA9IGAke3Jvd3MubGVuZ3RofSBwaGnDqm5gOwogICAgJCgncHJlZGljdGlvbkhpc3RvcnlSb3dzJykucmVwbGFjZUNoaWxkcmVuKCk7CiAgICByb3dzLmZvckVhY2goKGl0ZW0pID0+IHsKICAgICAgY29uc3QgdHIgPSBkb2N1bWVudC5jcmVhdGVFbGVtZW50KCd0cicpOwogICAgICBjb25zdCBkaWNlID0gW2l0ZW0ueHVjX3hhY18xLCBpdGVtLnh1Y194YWNfMiwgaXRlbS54dWNfeGFjXzNdLmV2ZXJ5KChuKSA9PiBuICE9IG51bGwpCiAgICAgICAgPyBbaXRlbS54dWNfeGFjXzEsIGl0ZW0ueHVjX3hhY18yLCBpdGVtLnh1Y194YWNfM10uam9pbignLScpIDogJ0No4budIGvhur90IHF14bqjJzsKICAgICAgY29uc3QgY2VsbHMgPSBbaXRlbS5waGllbiwgaXRlbS5kdV9kb2FuLCBkaWNlLCBpdGVtLnRvbmcgPz8gJ+KAlCcsIGl0ZW0ua2V0X3F1YSB8fCAn4oCUJywgaXRlbS5kb2lfY2hpZXUgfHwgJ+KAlCddOwogICAgICBjZWxscy5mb3JFYWNoKCh2YWx1ZSwgaW5kZXgpID0+IHsKICAgICAgICBjb25zdCB0ZCA9IGRvY3VtZW50LmNyZWF0ZUVsZW1lbnQoJ3RkJyk7IHRkLnRleHRDb250ZW50ID0gdmFsdWUgPz8gJ+KAlCc7CiAgICAgICAgaWYgKGluZGV4ID09PSAxKSB0ZC5jbGFzc05hbWUgPSBpdGVtLmR1X2RvYW4gPT09ICdUw6BpJyA/ICd0YWknIDogJ3hpdSc7CiAgICAgICAgaWYgKGluZGV4ID09PSA0KSB0ZC5jbGFzc05hbWUgPSBpdGVtLmtldF9xdWEgPT09ICdUw6BpJyA/ICd0YWknIDogaXRlbS5rZXRfcXVhID09PSAnWOG7iXUnID8gJ3hpdScgOiAnJzsKICAgICAgICBpZiAoaW5kZXggPT09IDUpIHNldENoZWNrQ29sb3IodGQsIGl0ZW0uZG9pX2NoaWV1KTsKICAgICAgICB0ci5hcHBlbmRDaGlsZCh0ZCk7CiAgICAgIH0pOwogICAgICAkKCdwcmVkaWN0aW9uSGlzdG9yeVJvd3MnKS5hcHBlbmRDaGlsZCh0cik7CiAgICB9KTsKICB9CiAgYXN5bmMgZnVuY3Rpb24gcmVxdWVzdEpzb24ocm91dGUpIHsKICAgIGNvbnN0IHJlc3BvbnNlID0gYXdhaXQgZmV0Y2gocm91dGUsIHsgaGVhZGVyczogeyBBdXRob3JpemF0aW9uOiBgQmVhcmVyICR7YXBpS2V5fWAgfSwgY2FjaGU6ICduby1zdG9yZScgfSk7CiAgICBjb25zdCBib2R5ID0gYXdhaXQgcmVzcG9uc2UuanNvbigpOwogICAgaWYgKCFyZXNwb25zZS5vayB8fCBib2R5LmVycm9yKSB0aHJvdyBuZXcgRXJyb3IoYm9keS5tZXNzYWdlIHx8IGJvZHkuZXJyb3IgfHwgYEhUVFAgJHtyZXNwb25zZS5zdGF0dXN9YCk7CiAgICByZXR1cm4gYm9keTsKICB9CiAgYXN5bmMgZnVuY3Rpb24gbG9hZCgpIHsKICAgIGlmICghYXBpS2V5IHx8IGJ1c3kpIHJldHVybjsKICAgIGJ1c3kgPSB0cnVlOyAkKCdsb2FkQnRuJykuZGlzYWJsZWQgPSB0cnVlOyAkKCdsb2FkQnRuJykudGV4dENvbnRlbnQgPSAnxJBhbmcgbuG6oXDigKYnOyBzZXRTdGF0dXMoJ8SQYW5nIGvhur90IG7hu5FpJywgJ3dhaXQnKTsKICAgIHRyeSB7CiAgICAgIGNvbnN0IFttYWluLCBoaXN0b3J5LCBwcmVkaWN0aW9uSGlzdG9yeV0gPSBhd2FpdCBQcm9taXNlLmFsbChbCiAgICAgICAgcmVxdWVzdEpzb24oJy9hcGkvc3Vud2luJyksCiAgICAgICAgcmVxdWVzdEpzb24oJy9oaXN0b3J5P2xpbWl0PTQ1JyksCiAgICAgICAgcmVxdWVzdEpzb24oJy9oaXN0b3J5L3ByZWRpY3Rpb25zP2xpbWl0PTEwMCcpLAogICAgICBdKTsKICAgICAgcmVuZGVyTWFpbihtYWluKTsgcmVuZGVySGlzdG9yeShoaXN0b3J5KTsgcmVuZGVyUHJlZGljdGlvbkhpc3RvcnkocHJlZGljdGlvbkhpc3RvcnkpOwogICAgICBzZXRTdGF0dXMoJ8SQw6MgY+G6rXAgbmjhuq10JywgJ29rJyk7CiAgICAgICQoJ25vdGljZScpLnRleHRDb250ZW50ID0gJ8SQw6MgbuG6oXAgZOG7ryBsaeG7h3UgU3Vud2luLiBUw6BpIGtob+G6o24gdsOgIHRva2VuIHbhuqtuIG7hurFtIOG7nyBzZXJ2ZXIuJzsKICAgICAgJCgnbm90aWNlJykuY2xhc3NOYW1lID0gJ3NtYWxsIG11dGVkIG5vdGljZSc7CiAgICAgIGlmICh0aW1lcikgY2xlYXJUaW1lb3V0KHRpbWVyKTsgdGltZXIgPSBzZXRUaW1lb3V0KGxvYWQsIDE1MDAwKTsKICAgIH0gY2F0Y2ggKGVycm9yKSB7CiAgICAgIHNldFN0YXR1cygnQ2jGsGEga+G6v3QgbuG7kWknKTsgc2hvd0Vycm9yKGVycm9yLm1lc3NhZ2UpOwogICAgICBpZiAodGltZXIpIGNsZWFyVGltZW91dCh0aW1lcik7IHRpbWVyID0gc2V0VGltZW91dChsb2FkLCAyMDAwMCk7CiAgICB9IGZpbmFsbHkgeyBidXN5ID0gZmFsc2U7ICQoJ2xvYWRCdG4nKS5kaXNhYmxlZCA9IGZhbHNlOyAkKCdsb2FkQnRuJykudGV4dENvbnRlbnQgPSAnxJDEg25nIG5o4bqtcCAmIG7huqFwIGThu68gbGnhu4d1JzsgfQogIH0KICAkKCdzYXZlS2V5JykuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCAoKSA9PiB7IGFwaUtleSA9ICQoJ2FwaUtleScpLnZhbHVlLnRyaW0oKTsgaWYgKCFhcGlLZXkpIHJldHVybiBzaG93RXJyb3IoJ1Z1aSBsw7JuZyBuaOG6rXAgQVBJIGtleS4nKTsgbG9hZCgpOyB9KTsKICAkKCdsb2FkQnRuJykuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLCBsb2FkKTsKICAkKCdhcGlLZXknKS5hZGRFdmVudExpc3RlbmVyKCdrZXlkb3duJywgKGV2ZW50KSA9PiB7IGlmIChldmVudC5rZXkgPT09ICdFbnRlcicpICQoJ3NhdmVLZXknKS5jbGljaygpOyB9KTsKICAkKCdjb3B5SnNvbicpLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJywgYXN5bmMgKCkgPT4gewogICAgaWYgKCFsYXN0UGF5bG9hZCkgcmV0dXJuOwogICAgdHJ5IHsgYXdhaXQgbmF2aWdhdG9yLmNsaXBib2FyZC53cml0ZVRleHQoSlNPTi5zdHJpbmdpZnkobGFzdFBheWxvYWQpKTsgJCgnY29weUpzb24nKS50ZXh0Q29udGVudCA9ICfEkMOjIHNhbyBjaMOpcCc7IH0KICAgIGNhdGNoIHsgc2hvd0Vycm9yKCdUcsOsbmggZHV54buHdCBraMO0bmcgY2hvIHBow6lwIHNhbyBjaMOpcCB04buxIMSR4buZbmcuJyk7IH0KICAgIHNldFRpbWVvdXQoKCkgPT4gJCgnY29weUpzb24nKS50ZXh0Q29udGVudCA9ICdTYW8gY2jDqXAnLCAxNDAwKTsKICB9KTsKfSkoKTsKPC9zY3JpcHQ+CjwvYm9keT4KPC9odG1sPgo=', 'base64');
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 90;
const rateMap = new Map();

fs.mkdirSync(DATA_DIR, { recursive: true });
function readPredictions() {
  try {
    const data = JSON.parse(fs.readFileSync(PREDICTIONS_FILE, 'utf8'));
    return Array.isArray(data) ? data.slice(-500) : [];
  } catch { return []; }
}
let predictions = readPredictions();
function readHistory() {
  try {
    const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
    return normalizeHistory(Array.isArray(data) ? data : []);
  } catch { return []; }
}
let historyCache = readHistory();
let client = null;
let ensurePromise = null;
let fetchedAt = null;
let lastError = null;

function log(level, message) {
  const safe = String(message).replace(/(?:token|password|signature|authorization)[=: ]+\S+/ig, '[sensitive]=[redacted]');
  console.log(`[${new Date().toISOString()}] ${level} ${safe}`);
}
function persistPredictions() {
  const tmp = `${PREDICTIONS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(predictions.slice(-500), null, 2), { mode: 0o600 });
  fs.renameSync(tmp, PREDICTIONS_FILE);
}
function persistHistory() {
  const tmp = `${HISTORY_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(historyCache.slice(-500)), { mode: 0o600 });
  fs.renameSync(tmp, HISTORY_FILE);
}
function reconcile() {
  if (reconcilePredictions(historyCache, predictions)) persistPredictions();
}
function mergeHistory(rows) {
  const merged = normalizeHistory([...historyCache, ...(Array.isArray(rows) ? rows : [])]);
  if (JSON.stringify(merged) !== JSON.stringify(historyCache)) {
    historyCache = merged;
    persistHistory();
  }
  // Reconcile even when no new rows arrived; this repairs a partial shutdown
  // where history.json was saved just before predictions.json was updated.
  reconcile();
}
reconcile();
function targetSessionId(snapshot) {
  const current = snapshot.currentSession;
  if (current.id != null && Number(current.statusCode) === 2) return String(current.id);
  const latest = historyCache.at(-1)?.sid;
  if (latest && /^\d+$/.test(latest)) return String(Number(latest) + 1);
  if (current.id && /^\d+$/.test(String(current.id))) return String(Number(current.id) + (Number(current.statusCode) === 3 ? 1 : 0));
  return current.id == null ? null : String(current.id);
}
function getPrediction(snapshot) {
  const target = targetSessionId(snapshot);
  const forecast = predict(historyCache, target);
  const existing = predictions.find((x) => String(x.targetSession) === String(target) && x.side);
  if (existing) return { ...forecast, ...existing, rate: forecast.rate, pattern: forecast.pattern };
  if (forecast.side && target != null) {
    const entry = {
      targetSession: String(target),
      side: forecast.side,
      actual: null,
      correct: null,
      check: null,
    };
    predictions.push(entry);
    predictions = predictions.slice(-500);
    persistPredictions();
    return { ...forecast, ...entry };
  }
  return forecast;
}
function getHistory(limit = 45) {
  return serializeHistory(historyCache, predictions, limit);
}
function getPredictionHistory(limit = 100) {
  return serializePredictionHistory(historyCache, predictions, limit);
}
function compactPayload(snapshot, forecast) {
  const latest = historyCache.at(-1) || null;
  const lastPrediction = latest
    ? predictions.find((x) => String(x.targetSession) === String(latest.sid))
    : null;
  return serializeCurrent(snapshot, latest, forecast, lastPrediction);
}
function authOk(req) {
  if (!API_KEY) return false;
  const header = String(req.headers.authorization || '');
  const received = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(received);
  const b = Buffer.from(API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function json(res, status, body) {
  const data = stringifyResponse(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(data);
}
function rateAllowed(req) {
  const key = String(req.socket.remoteAddress || 'unknown');
  const now = Date.now();
  let entry = rateMap.get(key);
  if (!entry || now - entry.start > RATE_WINDOW_MS) entry = { start: now, count: 0 };
  entry.count += 1; rateMap.set(key, entry);
  if (rateMap.size > 2000) {
    for (const [k, v] of rateMap) if (now - v.start > RATE_WINDOW_MS) rateMap.delete(k);
  }
  return entry.count <= RATE_LIMIT;
}
async function ensureData() {
  if (!API_KEY) {
    const e = new Error('Chưa cấu hình API_KEY trên Render.'); e.code = 'API_KEY_NOT_CONFIGURED'; throw e;
  }
  if (ensurePromise) return ensurePromise;
  ensurePromise = (async () => {
    if (!client) client = new SunwinClient({ username: USER, password: PASS, onUpdate: () => {
      if (client && client.history.length) mergeHistory(client.history);
    }, logger: log });
    const snapshot = await client.ensureReady();
    mergeHistory(snapshot.history);
    fetchedAt = new Date().toISOString();
    lastError = null;
    return snapshot;
  })().catch((error) => { lastError = error.code || 'SUNWIN_ERROR'; throw error; }).finally(() => { ensurePromise = null; });
  return ensurePromise;
}
function errorResponse(error) {
  const map = {
    API_KEY_NOT_CONFIGURED: [503, 'API_KEY_NOT_CONFIGURED', 'Server chưa cấu hình API_KEY.'],
    SUNWIN_CREDENTIALS_MISSING: [503, 'SUNWIN_CREDENTIALS_MISSING', 'Server chưa cấu hình SUNWIN_USER hoặc SUNWIN_PASS.'],
    SUNWIN_LOGIN_NETWORK: [502, 'SUNWIN_LOGIN_NETWORK', 'Không kết nối được máy chủ Sunwin.'],
    SUNWIN_LOGIN_HTTP: [502, 'SUNWIN_LOGIN_HTTP', 'Máy chủ đăng nhập Sunwin đang lỗi.'],
    SUNWIN_LOGIN_REJECTED: [401, 'SUNWIN_LOGIN_REJECTED', error.message],
    SUNWIN_LOGIN_BAD_RESPONSE: [502, 'SUNWIN_LOGIN_BAD_RESPONSE', error.message],
    SUNWIN_WS_TIMEOUT: [504, 'SUNWIN_WS_TIMEOUT', error.message],
    SUNWIN_NO_SNAPSHOT: [504, 'SUNWIN_NO_SNAPSHOT', error.message],
    SUNWIN_WS_ERROR: [502, 'SUNWIN_WS_ERROR', error.message],
  };
  const v = map[error.code] || [502, 'SUNWIN_UPSTREAM_ERROR', 'Không tải được dữ liệu Sunwin.'];
  return { status: v[0], body: { ok: false, error: v[1], message: v[2], retryable: !['API_KEY_NOT_CONFIGURED', 'SUNWIN_CREDENTIALS_MISSING'].includes(v[1]) && v[0] >= 500, timestamp: new Date().toISOString() } };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'OPTIONS') {
    res.writeHead(403, { 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (req.method === 'GET' && url.pathname === '/health') {
    return json(res, 200, {
      ok: true, service: 'sunwin-json-api', connection: client?.status().status || 'idle',
      configured: Boolean(USER && PASS && API_KEY), updatedAt: fetchedAt, error: lastError,
    });
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
    });
    return res.end(DASHBOARD_HTML);
  }
  const dataRoutes = new Set([
    '/api/sunwin', '/api/v1/sunwin',
    '/history', '/api/history', '/history/predictions', '/api/history/predictions',
    '/prediction', '/api/prediction',
  ]);
  if (!dataRoutes.has(url.pathname) || req.method !== 'GET') {
    return json(res, 404, { ok: false, error: 'NOT_FOUND', message: 'Endpoint không tồn tại.' });
  }
  if (!rateAllowed(req)) return json(res, 429, { ok: false, error: 'RATE_LIMIT', message: 'Quá nhiều yêu cầu. Thử lại sau.' });
  if (!API_KEY) return json(res, 503, { ok: false, error: 'API_KEY_NOT_CONFIGURED', message: 'Server chưa cấu hình API_KEY.' });
  if (!authOk(req)) return json(res, 401, { ok: false, error: 'UNAUTHORIZED', message: 'Thiếu hoặc sai API key.' });
  try {
    const snapshot = await ensureData();
    const forecast = getPrediction(snapshot);
    if (url.pathname === '/history' || url.pathname === '/api/history') {
      return json(res, 200, { lich_su: getHistory(url.searchParams.get('limit') || 45) });
    }
    if (url.pathname === '/history/predictions' || url.pathname === '/api/history/predictions') {
      return json(res, 200, { lich_su_du_doan: getPredictionHistory(url.searchParams.get('limit') || 100) });
    }
    if (url.pathname.endsWith('/prediction') || url.pathname === '/prediction' || url.pathname === '/api/prediction') {
      const payload = compactPayload(snapshot, forecast);
      return json(res, 200, {
        du_doan_phien: payload.du_doan_phien,
        du_doan: payload.du_doan,
        ti_le: payload.ti_le,
        cau_hien_tai: payload.cau_hien_tai,
        phien_truoc: payload.phien_truoc,
      });
    }
    const payload = compactPayload(snapshot, forecast);
    if (url.searchParams.get('history') === '1') payload.lich_su = getHistory(url.searchParams.get('limit') || 45);
    return json(res, 200, payload);
  } catch (error) {
    const mapped = errorResponse(error);
    return json(res, mapped.status, mapped.body);
  }
});

server.headersTimeout = 10000;
server.requestTimeout = 15000;
server.keepAliveTimeout = 5000;
server.listen(PORT, '0.0.0.0', () => log('INFO', `Sunwin JSON API listening on ${PORT}`));

process.on('SIGTERM', () => {
  try { client?.close(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
});
process.on('SIGINT', () => {
  try { client?.close(); } catch {}
  server.close(() => process.exit(0));
});
