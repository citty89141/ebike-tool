/**
 * motorid_sim.test.js — js/motorid.js against a simulated motor-ID firmware.
 *
 *   node test/motorid_sim.test.js [path/to/mid_shared.h]
 *
 * Loads js/protocol.js + js/motorid.js (no DOM), talks to a fake serial channel
 * that behaves like the controller (product App / bootloader / motor-ID
 * firmware) on a virtual clock, and checks the protocol handling, the
 * result → register mapping and that the restore step is always attempted.
 * With a path to the firmware's mid_shared.h it also cross-checks every MID_*
 * constant against the header.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

// ── Load the browser scripts into one function scope (same realm as the test) ──
const root = path.join(__dirname, '..');
const src = ['js/protocol.js', 'js/motorid.js'].map(f => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
const names = [...new Set([...src.matchAll(/^(?:async\s+)?(?:const|function)\s+([A-Za-z_]\w*)/gm)].map(m => m[1]))];
const M = new Function(`${src}\nreturn { ${names.join(', ')} };`)();

// ─────────────────────────────────────────────────────────────
//  Virtual clock + simulated controller
// ─────────────────────────────────────────────────────────────

class Clock {
  constructor() { this.t = 0; }
  now() { return this.t; }
  async sleep(ms) { this.t += ms; }
}

const NAN_WORD = 0x7FC00000;
const f32 = (v) => { const d = new DataView(new ArrayBuffer(4)); d.setFloat32(0, v, true); return d.getUint32(0, true); };

// mid_res[] indices mid_shared.h marks "u32" — written out here (not taken from
// motorid.js) so the simulated firmware encodes words independently of the tool
const U32_INDICES = new Set([0, 1, 2, 3, 18, 68, 74, 75, 106, 107, 108]);

/** mid_res[] image: floats default to NaN (not measured), u32 entries to 0. */
function makeWords(values) {
  const w = new Uint32Array(128).fill(NAN_WORD);
  for (const i of U32_INDICES) w[i] = 0;
  for (const [index, v] of values) {
    (Array.isArray(v) ? v : [v]).forEach((x, k) => { w[index + k] = U32_INDICES.has(index + k) ? x >>> 0 : f32(x); });
  }
  return w;
}

const STEP_PHASES = [
  [M.MID_S_RS, M.MID_PH_RS], [M.MID_S_L, M.MID_PH_L], [M.MID_S_BW, M.MID_PH_BW],
  [M.MID_S_SPIN, M.MID_PH_SPIN], [M.MID_S_TAU, M.MID_PH_TAU],
];

class FakeController {
  /**
   * o.script: { failAt: { phase, err, fault }, dieAtPhase, muteAtPhase, dropStatus(n) → bool }
   *   dieAtPhase  = power lost: nothing answers any more, flashing fails
   *   muteAtPhase = the motor-ID firmware stops answering 0xC0, the burn frames still work
   */
  constructor(clock, o = {}) {
    this.clock = clock;
    this.mode = 'app';                       // 'app' | 'boot' | 'mid'
    this.appVersion = o.appVersion || { major: 0x03, minor: 0x15 };
    this.words = o.words || makeWords([]);
    this.warn = o.warn || 0;
    this.noise = !!o.noise;
    this.helloDelayMs = o.helloDelayMs || 0;
    this.helloVersion = o.helloVersion === undefined ? M.MID_VERSION : o.helloVersion;
    this.startErr = o.startErr || 0;
    this.phaseMs = o.phaseMs || 1000;
    this.script = o.script || {};
    this.writeThrowsAtStatus = o.writeThrowsAtStatus || 0;
    this.dead = false;
    this.midMute = false;
    this.bootAt = 0;
    this.run = null;
    this.rx = [];
    this.seen = { hello: 0, start: [], status: 0, abort: 0, result: 0, afterDeath: 0, maxGapMs: 0, commTimeout: false };
  }

  // ── channel interface used by motorid.js ──
  clearBuffer() { this.rx.length = 0; }

  async readCanFrame(timeoutMs) {
    if (this.rx.length) return this.rx.shift();
    this.clock.t += timeoutMs;
    return null;
  }

  async write(bytes) {
    assert.strictEqual(bytes[0], 0xFA);
    assert.strictEqual(bytes[1], 0x0D);
    const r = M.parseCanResponse(bytes.slice(2));
    if (this.dead) { this.seen.afterDeath++; return; }
    this._advance();
    if (r.id === 0xB2) return this._reply(0xB3, [0x40, this.mode === 'boot' ? 0x42 : 0x41, ...this._versionBytes()]);
    if (r.id !== M.MID_CAN_REQ || this.mode !== 'mid') return;

    if (this.run && !this.run.ended) {
      this.seen.maxGapMs = Math.max(this.seen.maxGapMs, this.clock.now() - this.run.lastHeard);
      this.run.lastHeard = this.clock.now();
    }
    if (this.dead || this.midMute) { this.seen.afterDeath++; return; }
    const d = r.data;
    switch (d[0]) {
      case M.MID_C_HELLO:
        this.seen.hello++;
        if (this.clock.now() - this.bootAt < this.helloDelayMs) return;
        return this._reply(M.MID_CAN_RSP, [0, 0x4D, 0x49, 0x44, this.helloVersion, 1, this._phase()]);
      case M.MID_C_START: {
        this.seen.start.push(Array.from(d));
        const err = this.run && !this.run.ended ? M.MID_E_BUSY : this.startErr;
        if (!err) this._startRun(d[7] & M.MID_S_ALL || M.MID_S_ALL);
        return this._reply(M.MID_CAN_RSP, [M.MID_C_START, err]);
      }
      case M.MID_C_STATUS: {
        this.seen.status++;
        if (this.writeThrowsAtStatus && this.seen.status >= this.writeThrowsAtStatus) throw new Error('Port not open');
        if (this.script.dropStatus && this.script.dropStatus(this.seen.status)) return;
        const run = this.run || {};
        const vdc = 482;   // 48.2 V
        return this._reply(M.MID_CAN_RSP, [M.MID_C_STATUS, this._phase(), this._progress(), run.err || 0,
          run.fault || 0, M.MID_ST_RUN, vdc & 0xFF, vdc >> 8]);
      }
      case M.MID_C_RESULT: {
        this.seen.result++;
        const w = this.words[d[1]];
        const bytes4 = (x) => [x & 0xFF, (x >>> 8) & 0xFF, (x >>> 16) & 0xFF, (x >>> 24) & 0xFF];
        // a stale answer for another index first: the tool must match the index
        if (this.noise) this._push(M.MID_CAN_RSP, [M.MID_C_RESULT, (d[1] + 1) & 0xFF, 0xDE, 0xAD, 0xBE, 0xEF]);
        return this._reply(M.MID_CAN_RSP, [M.MID_C_RESULT, d[1], ...bytes4(w)]);
      }
      case M.MID_C_ABORT:
        this.seen.abort++;
        if (this.run && !this.run.ended) this._end(M.MID_PH_ABORTED, M.MID_E_USER_ABORT, 0);
        return this._reply(M.MID_CAN_RSP, [M.MID_C_ABORT, 0]);
    }
  }

  // ── what the test's burn routines do to the controller ──
  flash(kind, version) {
    if (this.dead) return false;
    this.clock.t += 60000;
    this.mode = kind;
    this.midMute = false;
    this.run = null;
    this.rx.length = 0;
    if (kind === 'mid') this.bootAt = this.clock.now();
    else this.appVersion = version;
    return true;
  }

  // ── internals ──
  _versionBytes() {
    const v = this.mode === 'mid' ? { major: M.MID_APP_VER_MAJOR, minor: M.MID_VERSION } : this.appVersion;
    return [v.major & 0xFF, v.major >> 8, v.minor & 0xFF, v.minor >> 8];
  }

  _push(id, data) { this.rx.push(M.buildToolRPacket(id, data).slice(2)); }

  _reply(id, data) {
    if (this.noise) {
      this._push(0x18F50133, [0xFF, 60, 0, 0, 0, 0, 0, 0]);          // torque-sensor broadcast
      this._push(0x10205030, [1, 2, 3, 4, 5, 6, 7, 8]);              // driver-status broadcast
      this._push(M.MID_CAN_RSP, [M.MID_C_PEEK, 0, 0, 1, 2, 3, 4]);   // answer to some other opcode
    }
    this._push(id, data);
  }

  _startRun(steps) {
    const phases = [M.MID_PH_SETUP, ...STEP_PHASES.filter(([bit]) => steps & bit).map(([, ph]) => ph)];
    this.run = { t0: this.clock.now(), lastHeard: this.clock.now(), phases, idx: 0, valid: 0, ended: false };
  }

  _phase() {
    const r = this.run;
    return !r ? M.MID_PH_IDLE : r.ended ? r.endPhase : r.phases[r.idx];
  }

  _progress() {
    const r = this.run;
    if (!r) return 0;
    if (r.ended) return r.endPhase === M.MID_PH_DONE ? 100 : r.progress;
    return Math.min(99, Math.floor((this.clock.now() - r.t0) * 100 / (r.phases.length * this.phaseMs)));
  }

  _end(phase, err, fault) {
    const r = this.run;
    r.progress = this._progress();
    r.ended = true; r.endPhase = phase; r.err = err; r.fault = fault;
    this.words[M.MID_R_VALID] = r.valid;
    this.words[M.MID_R_WARN]  = this.warn;
    this.words[M.MID_R_ERR]   = err;
    this.words[M.MID_R_FAULT] = fault;
  }

  /** Bring the simulated run up to the current virtual time. */
  _advance() {
    const r = this.run;
    if (!r || r.ended) return;
    const now = this.clock.now();
    if (now - r.lastHeard > M.MID_COMM_TIMEOUT_MS) {       // the tool went silent
      this.seen.commTimeout = true;
      return this._end(M.MID_PH_ABORTED, M.MID_E_COMM_TIMEOUT, 0);
    }
    const reached = Math.floor((now - r.t0) / this.phaseMs);
    while (r.idx < reached) {
      const done = STEP_PHASES.find(([, ph]) => ph === r.phases[r.idx]);
      if (done) r.valid |= done[0];
      r.idx++;
      if (r.idx >= r.phases.length) return this._end(M.MID_PH_DONE, M.MID_E_NONE, 0);
      const ph = r.phases[r.idx];
      const s = this.script;
      if (s.failAt && s.failAt.phase === ph) return this._end(M.MID_PH_ABORTED, s.failAt.err, s.failAt.fault || 0);
      if (s.dieAtPhase === ph)  { this.dead = true; return; }
      if (s.muteAtPhase === ph) { this.midMute = true; return; }
    }
  }
}

// ── Harness: io + the deps app.js supplies (burn / check FW), here acting on the simulation ──

const ORIG = { major: 0x03, minor: 0x15 };
const SIG  = new Uint8Array([...'ENEBDV02'].map(c => c.charCodeAt(0)));
const ARGS = { poles: 46, iTest: 10, ppr: 6, fwd: 0, wheelSrc: 1, tauF0: 0, steps: M.MID_S_ALL };

function harness(o = {}) {
  const clock = new Clock();
  const ctrl = new FakeController(clock, o);
  const logs = [];
  const io = { serial: ctrl, sleep: (ms) => clock.sleep(ms), now: () => clock.now(), log: (m) => logs.push(m) };
  const calls = [];
  const restoreVersion = o.restoreVersion || ORIG;
  const deps = {
    burnMid: async () => { calls.push('burnMid'); return o.burnMidFails ? false : ctrl.flash('mid'); },
    burnRestore: async () => { calls.push('burnRestore'); return ctrl.flash('app', o.restoreFlashes || restoreVersion); },
    // the check-FW exchange (0xB2 → 0xB3) of burnCheckFirmware(), over the simulated bus
    checkFw: async () => {
      calls.push('checkFw');
      ctrl.clearBuffer();
      await ctrl.write(M.buildBurnCanCheckFw(SIG));
      for (let frame; (frame = await ctrl.readCanFrame(3000));) {
        const r = M.parseCanResponse(frame);
        if (r.id !== 0xB3) continue;
        return { state: r.data[0] + r.data[1] === 130 ? 0 : 1, major: r.data[2] | (r.data[3] << 8), minor: r.data[4] | (r.data[5] << 8) };
      }
      return { state: 2 };
    },
  };
  const cfg = { args: o.args || ARGS, origVersion: ORIG, restoreVersion };
  const statuses = [];
  const stages = [];
  const hooks = {
    onStage: (s) => stages.push(s),
    onStatus: (st) => statuses.push(st),
    abortRequested: () => (o.abortWhen ? o.abortWhen(statuses) : false),
  };
  return { clock, ctrl, io, deps, cfg, hooks, calls, logs, statuses, stages,
           run: () => M.midRunSequence(io, deps, cfg, hooks) };
}

const regMap = (regs) => Object.fromEntries(regs.map(r => [r.address, r.value]));

// ── One full result set with hand-computed register values ──
//   Rs 0.0853 Ω → 85 mΩ;  Ld 210.4 µH → 210, Lq 251.7 µH → 252, Ls (210.4 + 251.7) / 2 = 231.05 → 231
//   Ke 0.01234 → 1234;  poles 46;  gear 4.321 → 4321;  shift 359.97° → 3599.7 → 3600 mod 3600 = 0
//   hall_rev 1, fwd −1, old 0x0108 = 0x0003 → (0x03 & ~0x30) | 0x10 | 0x20 = 0x33
//   BW best 650 → 0x0121 = 650; 650 / 2 / 10 = 32.5 → 32 (round half to even, as Python) → 0x0122 = 320
//   old 0x0123 = 800 > 650 → 650;  old 0x0124 = 300 ≤ 320 → untouched
//   τ 2.94 µs → 29.4 → 29
function fullWords() {
  return makeWords([
    [M.MID_R_RS, 0.0853], [M.MID_R_VDT, 0.123], [M.MID_R_RS_SPREAD, 0.012], [M.MID_R_RS_AXIS, [0.0850, 0.0855, 0.0854]],
    [M.MID_R_LD, 210.4e-6], [M.MID_R_LQ, 251.7e-6], [M.MID_R_L_ROWS, [211e-6, 209.8e-6, 252e-6, 251.4e-6]],
    [M.MID_R_BW_BEST, 650], [M.MID_R_BW_MAX, 800], [M.MID_R_BW_N, 3],
    [M.MID_R_BW_ROWS, [0.02, 3.5, 0, 0.05, 0.08, 1.1, 1, 0.06, NaN, NaN, NaN, NaN]],
    [M.MID_R_KE, 0.01234], [M.MID_R_SHIFT, 359.97], [M.MID_R_SHIFT_SPREAD, 1.2],
    [M.MID_R_SHIFT_STATE, [359, 0.5, 1, 359.5, 0, 0.2]], [M.MID_R_HALL_REV, 1], [M.MID_R_FWD, -1],
    [M.MID_R_GEAR, 4.321], [M.MID_R_I_SPIN, 6], [M.MID_R_WHEEL_POS, 0.02], [M.MID_R_WHEEL_NEG, 12.3],
    [M.MID_R_HALL_CW, 3], [M.MID_R_HALL_CCW, 123456], [M.MID_R_TAU, 2.94], [M.MID_R_TAU1, 21], [M.MID_R_TAU2, 10.5],
    [M.MID_R_TAU_F0, 45], [M.MID_R_TAU_NOISE, 4], [M.MID_R_TAU_SENS, 130], [M.MID_R_TAU_SGN, 1],
    [M.MID_R_TAU_BANDS, [38.3, 40, 41, 42, 50, 52, 53, 54, 44, 45, 46, 47, 38, 40, 41, 43, 38, 40, 41, 42]],
    [M.MID_R_VDC, 48.2], [M.MID_R_MOS_TEMP, 25.5], [M.MID_R_FS, 16000], [M.MID_R_POLES, 46], [M.MID_R_BOARD, 1],
    [M.MID_R_KE_N, 8],
  ]);
}
const OLD = { 0x0101: 90, 0x0102: 200, 0x0103: 190, 0x0104: 210, 0x0105: 1100, 0x0106: 46, 0x0107: 4300,
              0x0108: 0x0003, 0x0109: 1234, 0x0121: 300, 0x0122: 150, 0x0123: 800, 0x0124: 300, 0x0125: 210 };
const EXPECT_FULL = { 0x0101: 85, 0x0102: 231, 0x0103: 210, 0x0104: 252, 0x0105: 1234, 0x0106: 46, 0x0107: 4321,
                      0x0108: 0x33, 0x0109: 0, 0x0121: 650, 0x0122: 320, 0x0123: 650, 0x0125: 29 };

/** Mapping for a result set given as overrides of the full one. */
function mapWith(valid, warn, overrides = [], old = OLD) {
  const w = fullWords();
  w[M.MID_R_VALID] = valid;
  w[M.MID_R_WARN] = warn;
  for (const [i, v] of overrides) w[i] = U32_INDICES.has(i) ? v >>> 0 : f32(v);
  return M.midBuildRegisters(M.midDecodeResults(Array.from(w)), old, 46);
}

// ─────────────────────────────────────────────────────────────
//  Tests
// ─────────────────────────────────────────────────────────────

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('constants: every code / bit has a zh-TW text, layout covers 0..108', () => {
  for (const [name, v] of Object.entries(M)) {
    if (/^MID_E_[A-Z0-9_]+$/.test(name) && name !== 'MID_E_TEXT') assert.ok(M.MID_E_TEXT[v], name + ' has no text');
    if (/^MID_PH_[A-Z]+$/.test(name) && typeof v === 'number') assert.ok(M.MID_PH_TEXT[v], name + ' has no text');
    if (/^MID_W_[A-Z0-9_]+$/.test(name) && typeof v === 'number') assert.strictEqual(M.midWarningTexts(v).length, 1, name);
    if (/^MID_F_[A-Z0-9_]+$/.test(name) && typeof v === 'number') assert.strictEqual(M.midFaultTexts(v).length, 1, name);
  }
  assert.ok(!M.midWarningTexts(M.MID_W_RS_SPREAD)[0].startsWith('未知'));
  assert.ok(M.midWarningTexts(1 << 15)[0].startsWith('未知'));
  let next = 0;
  for (const [name, index, count] of M.MID_R_LAYOUT) {
    assert.strictEqual(M[name], index, name);
    assert.strictEqual(index, next, name + ' leaves a gap / overlaps');
    next = index + count;
  }
  assert.strictEqual(next, M.MID_RES_READ_N);
  assert.strictEqual(M.MID_RES_READ_N, 109);
  assert.deepStrictEqual([...M.MID_R_U32].sort((a, b) => a - b), [...U32_INDICES]);
});

test('constants match mid_shared.h (when a header path is given)', () => {
  const header = process.argv[2];
  if (!header) return 'skipped: no header path given';
  const text = fs.readFileSync(header, 'utf8');
  let n = 0;
  const check = (name, value) => {
    if (!(name in M)) return;          // SWD-only constants (addresses, MID_M_*) are not in the tool
    assert.strictEqual(M[name], value, `${name}: tool ${M[name]} != header ${value}`);
    n++;
  };
  for (const m of text.matchAll(/#define\s+(MID_\w+)\s+(0x[0-9A-Fa-f]+|\d+)u?\b/g)) check(m[1], Number(m[2]));
  for (const m of text.matchAll(/#define\s+(MID_\w+)\s+\(1u\s*<<\s*(\d+)\)/g)) check(m[1], 1 << Number(m[2]));
  // every result index, error, warning, phase, opcode, step and fault bit of the header exists in the tool
  for (const m of text.matchAll(/#define\s+(MID_(?:R|E|W|PH|C|S|F)_\w+)\s/g)) assert.ok(m[1] in M, m[1] + ' missing in motorid.js');
  // u32 markers of the mid_res[] table
  const marked = [...text.matchAll(/#define\s+(MID_R_\w+)\s+\d+u[ \t]*(?:\/\*\s*(u32)?)?/g)];
  assert.strictEqual(marked.length, M.MID_R_LAYOUT.length, 'mid_res[] entries in the header');
  for (const m of marked) assert.strictEqual(M.MID_R_U32.has(M[m[1]]), m[2] === 'u32', m[1] + ' u32 marker');
  assert.ok(n > 90, 'only ' + n + ' constants compared');
  return n + ' constants compared';
});

test('helpers: Python-style rounding, HEX header, version text, START bytes', () => {
  assert.deepStrictEqual([0.5, 1.5, 2.5, 32.5, 7.5, -2.5, -3.5, 2.4, 2.6, 85.3].map(M.midRound), [0, 2, 2, 32, 8, -2, -4, 2, 3, 85]);
  assert.deepStrictEqual(M.midParseHexHeader('@@ENEBDV02v99.07'), { sig: 'ENEBDV02', major: 0x99, minor: 0x07 });
  assert.deepStrictEqual(M.midParseHexHeader('xx@@ENEBDV12V03.15yy'), { sig: 'ENEBDV12', major: 0x03, minor: 0x15 });
  assert.strictEqual(M.midParseHexHeader(':10000000'), null);
  assert.strictEqual(M.midParseHexHeader('@@SHORTv01.00'), null);
  assert.strictEqual(M.midFmtVersion({ major: 0x03, minor: 0x15 }), 'v3.15');
  assert.strictEqual(M.midFmtVersion({ major: M.MID_APP_VER_MAJOR, minor: M.MID_VERSION }), 'v99.07');
  assert.deepStrictEqual(M.midStartData(ARGS), [0x01, 46, 10, 6, 0, 1, 0, 0x1F]);
  assert.deepStrictEqual(M.midStartData({ ...ARGS, fwd: 2, wheelSrc: 0, steps: M.MID_S_RS | M.MID_S_L }), [0x01, 46, 10, 6, 2, 0, 0, 0x03]);
  assert.deepStrictEqual(Array.from(M.midRequestPacket(M.MID_C_RESULT, [108])),
    [0xFA, 0x0D, 0xC0, 0, 0, 0, 2, 0x03, 108, 0, 0, 0, 0, 0, 0]);
});

test('START argument validation', () => {
  const errs = (a) => M.midCheckStartArgs({ ...ARGS, ...a }).length;
  assert.strictEqual(errs({}), 0);
  assert.strictEqual(errs({ iTest: 3 }), 0);
  assert.strictEqual(errs({ iTest: 20 }), 0);
  assert.strictEqual(errs({ ppr: 0 }), 0);
  for (const bad of [{ iTest: 2 }, { iTest: 21 }, { iTest: 10.5 }, { iTest: NaN }, { poles: 0 }, { poles: 47 }, { poles: NaN },
                     { poles: 256 }, { ppr: 256 }, { ppr: -1 }, { ppr: NaN }, { fwd: 3 }, { wheelSrc: 2 },
                     { steps: 0 },                                   // flags 0 would mean "all" to the firmware
                     { steps: M.MID_S_TAU }, { steps: M.MID_S_TAU | M.MID_S_RS }]) {   // τ needs Rs and L of the same run
    assert.strictEqual(errs(bad), 1, JSON.stringify(bad));
  }
  assert.strictEqual(errs({ steps: M.MID_S_TAU | M.MID_S_RS | M.MID_S_L }), 0);
});

test('decode: float32, NaN (not measured) and u32 words', () => {
  const w = fullWords();
  w[M.MID_R_VALID] = M.MID_S_ALL;
  w[M.MID_R_GEAR] = NAN_WORD;
  const res = M.midDecodeResults(Array.from(w));
  assert.strictEqual(res.valid, 0x1F);
  assert.ok(Math.abs(res.rs.R - 0.0853) < 1e-7);
  assert.ok(Number.isNaN(res.spin.gear));
  assert.strictEqual(res.spin.hallCcw, 123456);       // u32, not a float (as a float it would be ~1.7e-40)
  assert.strictEqual(res.spin.hallRev, true);
  assert.strictEqual(res.spin.fwd, -1);
  assert.strictEqual(res.poles, 46);
  assert.strictEqual(res.bw.rows.length, 3);
  assert.ok(Number.isNaN(res.bw.rows[2].overshoot));  // tripped candidate
  assert.strictEqual(res.tau.bands.length, 5);
  assert.ok(Math.abs(res.tau.bands[1][3] - 54) < 1e-5);
  const byName = M.midResultsByName(Array.from(w));
  assert.strictEqual(byName.MID_R_GEAR, null);
  assert.strictEqual(byName.MID_R_HALL_CCW, 123456);
  assert.strictEqual(byName.MID_R_BW_ROWS.length, 40);
  assert.strictEqual(byName.MID_R_TAU_BANDS.length, 20);
  assert.strictEqual(Object.keys(byName).length, M.MID_R_LAYOUT.length);
  // the diagnostics block renders every section, τ bands in rotor rpm/s = Hz/s * 60 / (poles / 2)
  const diag = M.midDiagnostics(res, 46).join('\n');
  for (const part of ['[Rs]', '[Ld・Lq]', '[電流環]', '[轉動]', '[τ]', '85.0 / 85.5 / 85.4', '保護動作', '齒比無法量']) {
    assert.ok(diag.includes(part), 'diagnostics lack ' + part);
  }
  assert.ok(diag.includes((38.3 * 60 / 23).toFixed(0).padStart(7)), 'τ band not in rotor rpm/s');   // 38.3 Hz/s → 100 rpm/s
});

test('mapping: full result set against hand-computed registers', () => {
  const { regs, notes } = mapWith(M.MID_S_ALL, 0);
  assert.deepStrictEqual(regMap(regs), EXPECT_FULL);
  assert.deepStrictEqual(regs.map(r => r.address), Object.keys(EXPECT_FULL).map(Number));   // ascending
  assert.deepStrictEqual(regs.find(r => r.address === 0x0123), { address: 0x0123, name: M.MID_REG_NAMES[0x0123], old: 800, value: 650 });
  assert.strictEqual(notes.length, 0);
  // old values missing from the parameter list show as null
  assert.strictEqual(mapWith(M.MID_S_RS, 0, [], {}).regs[0].old, null);
});

test('mapping: only steps valid in MID_R_VALID produce registers', () => {
  assert.deepStrictEqual(regMap(mapWith(0, 0).regs), {});
  assert.deepStrictEqual(regMap(mapWith(M.MID_S_RS | M.MID_S_L, 0).regs), { 0x0101: 85, 0x0102: 231, 0x0103: 210, 0x0104: 252 });
  assert.deepStrictEqual(regMap(mapWith(M.MID_S_BW, 0).regs), { 0x0121: 650, 0x0122: 320, 0x0123: 650 });
  // low-speed bandwidths: lowered only when the old value is above the new high-speed one
  assert.deepStrictEqual(regMap(mapWith(M.MID_S_BW, 0, [], { ...OLD, 0x0123: 650, 0x0124: 321 }).regs),
    { 0x0121: 650, 0x0122: 320, 0x0124: 320 });
  assert.deepStrictEqual(regMap(mapWith(M.MID_S_BW, 0, [[M.MID_R_BW_BEST, 100]], {}).regs), { 0x0121: 100, 0x0122: 50 });
  assert.deepStrictEqual(regMap(mapWith(M.MID_S_BW, 0, [[M.MID_R_BW_BEST, 1250]]).regs), { 0x0121: 1250, 0x0122: 620 });
});

test('mapping: spin — gear only when finite, shift modulo, 0x0108 bits', () => {
  const noGear = mapWith(M.MID_S_SPIN, M.MID_W_NO_GEAR, [[M.MID_R_GEAR, NaN]]);
  assert.strictEqual(0x0107 in regMap(noGear.regs), false);
  assert.strictEqual(regMap(noGear.regs)[0x0105], 1234);
  assert.strictEqual(regMap(mapWith(M.MID_S_SPIN, 0, [[M.MID_R_SHIFT, 123.44]]).regs)[0x0109], 1234);
  assert.strictEqual(regMap(mapWith(M.MID_S_SPIN, 0, [[M.MID_R_SHIFT, -0.2]]).regs)[0x0109], 3598);
  // fwd +1, hall not reversed: both bits cleared, the other bits of 0x0108 stay
  assert.strictEqual(regMap(mapWith(M.MID_S_SPIN, 0, [[M.MID_R_FWD, 1], [M.MID_R_HALL_REV, 0]], { ...OLD, 0x0108: 0x00F3 }).regs)[0x0108], 0xC3);
  // 0x0108 unknown: the reference's default 0x20 is the base
  assert.strictEqual(regMap(mapWith(M.MID_S_SPIN, 0, [[M.MID_R_FWD, 1], [M.MID_R_HALL_REV, 1]], {}).regs)[0x0108], 0x10);
  // poles: the value the firmware used, else the one sent with START
  assert.strictEqual(regMap(mapWith(M.MID_S_SPIN, 0, [[M.MID_R_POLES, 0]]).regs)[0x0106], 46);
  assert.strictEqual(regMap(mapWith(M.MID_S_SPIN, 0, [[M.MID_R_POLES, 20]]).regs)[0x0106], 20);
});

test('mapping: MID_W_DIR_UNKNOWN keeps the old 0x0108 bit5 and warns', () => {
  // firmware assumed positive (fwd +1); without the warning bit5 would be cleared
  const ov = [[M.MID_R_FWD, 1], [M.MID_R_HALL_REV, 0]];
  const old33 = { ...OLD, 0x0108: 0x0033 };
  assert.strictEqual(regMap(mapWith(M.MID_S_SPIN, 0, ov, old33).regs)[0x0108], 0x03);
  const unknown = mapWith(M.MID_S_SPIN, M.MID_W_DIR_UNKNOWN, ov, old33);
  assert.strictEqual(regMap(unknown.regs)[0x0108], 0x23);            // bit4 updated (cleared), bit5 kept (1)
  assert.ok(unknown.notes.some(n => n.includes('bit5')), 'no warning about bit5');
  // bit5 = 0 stays 0 even though fwd says negative; bit4 is still set from hall_rev
  const keep0 = mapWith(M.MID_S_SPIN, M.MID_W_DIR_UNKNOWN, [[M.MID_R_FWD, -1], [M.MID_R_HALL_REV, 1]], { ...OLD, 0x0108: 0x0003 });
  assert.strictEqual(regMap(keep0.regs)[0x0108], 0x13);
  assert.ok(M.midWarningTexts(M.MID_W_DIR_UNKNOWN)[0].includes('0x0108'));
});

test('mapping: τ — warnings, firmware without 0x0125, clamp', () => {
  for (const w of [M.MID_W_TAU_WEAK, M.MID_W_TAU_RANGE, M.MID_W_TAU_VERIFY]) {
    const r = mapWith(M.MID_S_ALL, w);
    assert.strictEqual(0x0125 in regMap(r.regs), false, 'warning ' + w);
    assert.ok(r.notes.some(n => n.includes('0x0125')), 'no note for warning ' + w);
    assert.strictEqual(regMap(r.regs)[0x0101], 85);                  // the other steps are unaffected
  }
  // wheel pulses during the coast is information only: 0x0125 is still produced
  assert.strictEqual(regMap(mapWith(M.MID_S_ALL, M.MID_W_TAU_WHEEL).regs)[0x0125], 29);
  // parameter list without a 0x0125 value (firmware without it): information only
  const { 0x0125: _drop, ...oldNoTau } = OLD;
  const info = mapWith(M.MID_S_ALL, 0, [], oldNoTau);
  assert.strictEqual(0x0125 in regMap(info.regs), false);
  assert.ok(info.notes.some(n => n.includes('2.9 µs') && n.includes('0x0125 = 29')), info.notes.join('|'));
  // clamp to 0..500 (0.1 µs)
  assert.strictEqual(regMap(mapWith(M.MID_S_TAU, 0, [[M.MID_R_TAU, 60]]).regs)[0x0125], 500);
  assert.strictEqual(regMap(mapWith(M.MID_S_TAU, 0, [[M.MID_R_TAU, -1]]).regs)[0x0125], 0);
  assert.strictEqual(0x0125 in regMap(mapWith(M.MID_S_TAU, 0, [[M.MID_R_TAU, NaN]]).regs), false);
});

test('sequence: full run on a noisy bus → registers, restore burned and verified', async () => {
  const h = harness({ words: fullWords(), noise: true, helloDelayMs: 1000 });
  const out = await h.run();
  assert.strictEqual(out.error, null);
  assert.deepStrictEqual(h.calls, ['burnMid', 'checkFw', 'burnRestore', 'checkFw']);
  assert.deepStrictEqual(h.stages, ['burn-mid', 'hello', 'measure', 'results', 'restore']);
  assert.deepStrictEqual(out.hello, { version: M.MID_VERSION, board: 1, phase: M.MID_PH_IDLE });
  assert.ok(h.ctrl.seen.hello >= 4, 'HELLO was not retried while the firmware booted: ' + h.ctrl.seen.hello);
  assert.deepStrictEqual(h.ctrl.seen.start, [[0x01, 46, 10, 6, 0, 1, 0, 0x1F]]);
  // polled every 250 ms: the firmware never saw a gap anywhere near its 1500 ms limit
  assert.strictEqual(h.ctrl.seen.commTimeout, false);
  assert.ok(h.ctrl.seen.maxGapMs <= 300, 'gap ' + h.ctrl.seen.maxGapMs);
  assert.ok(h.ctrl.seen.status >= 20 && h.ctrl.seen.status <= 30, 'polls ' + h.ctrl.seen.status);   // 6 s run
  const phases = [...new Set(h.statuses.map(s => s.phase))];
  assert.deepStrictEqual(phases, [1, 2, 3, 4, 5, 6, 7]);
  assert.strictEqual(h.statuses[0].vdc, 48.2);
  assert.strictEqual(h.statuses[h.statuses.length - 1].progress, 100);
  assert.strictEqual(h.ctrl.seen.result, 109);
  assert.strictEqual(out.words.length, 109);
  const res = M.midDecodeResults(out.words);
  assert.strictEqual(res.valid, M.MID_S_ALL);
  assert.deepStrictEqual(regMap(M.midBuildRegisters(res, OLD, 46).regs), EXPECT_FULL);
  assert.deepStrictEqual(out.restore, { attempted: true, burned: true, ok: true, version: ORIG, msg: out.restore.msg });
  assert.strictEqual(h.ctrl.mode, 'app');
});

test('sequence: only the selected steps run', async () => {
  const h = harness({ words: fullWords(), args: { ...ARGS, steps: M.MID_S_RS | M.MID_S_L } });
  const out = await h.run();
  assert.strictEqual(out.error, null);
  assert.strictEqual(h.ctrl.seen.start[0][7], 0x03);
  assert.deepStrictEqual(regMap(M.midBuildRegisters(M.midDecodeResults(out.words), OLD, 46).regs),
    { 0x0101: 85, 0x0102: 231, 0x0103: 210, 0x0104: 252 });
});

test('sequence: user abort → ABORT sent, finished steps kept, restore done', async () => {
  const h = harness({ words: fullWords(), abortWhen: (st) => st.some(s => s.phase === M.MID_PH_BW) });
  const out = await h.run();
  assert.strictEqual(h.ctrl.seen.abort, 1);
  assert.strictEqual(out.run.abortSent, true);
  assert.strictEqual(out.run.last.phase, M.MID_PH_ABORTED);
  assert.ok(out.error.includes('E17'), out.error);
  const res = M.midDecodeResults(out.words);
  assert.strictEqual(res.valid, M.MID_S_RS | M.MID_S_L);
  assert.strictEqual(res.err, M.MID_E_USER_ABORT);
  assert.deepStrictEqual(Object.keys(regMap(M.midBuildRegisters(res, OLD, 46).regs)).map(Number), [0x0101, 0x0102, 0x0103, 0x0104]);
  assert.ok(h.calls.includes('burnRestore'));
  assert.strictEqual(out.restore.ok, true);
});

test('sequence: abort requested during the motor-ID burn → no START, restore done', async () => {
  const h = harness({ words: fullWords(), abortWhen: () => true });
  const out = await h.run();
  assert.strictEqual(h.ctrl.seen.start.length, 0);
  assert.strictEqual(h.ctrl.seen.hello, 0);
  assert.ok(out.error.includes('使用者中止'));
  assert.deepStrictEqual(h.calls, ['burnMid', 'checkFw', 'burnRestore', 'checkFw']);
  assert.strictEqual(out.restore.ok, true);
});

test('sequence: firmware fault abort → error names the fault, earlier steps valid', async () => {
  const h = harness({ words: fullWords(), script: { failAt: { phase: M.MID_PH_SPIN, err: M.MID_E_FAULT, fault: M.MID_F_OVERCURRENT | M.MID_F_UNDERVOLT } } });
  const out = await h.run();
  assert.ok(out.error.includes('過電流') && out.error.includes('低電壓') && out.error.includes('E1'), out.error);
  const res = M.midDecodeResults(out.words);
  assert.strictEqual(res.valid, M.MID_S_RS | M.MID_S_L | M.MID_S_BW);
  assert.strictEqual(res.fault, M.MID_F_OVERCURRENT | M.MID_F_UNDERVOLT);
  assert.strictEqual(out.restore.ok, true);
});

test('sequence: 4 consecutive missed STATUS replies are tolerated', async () => {
  const h = harness({ words: fullWords(), script: { dropStatus: (n) => n >= 6 && n <= 9 } });
  const out = await h.run();
  assert.strictEqual(out.error, null);
  assert.strictEqual(out.run.linkLost, false);
  assert.strictEqual(h.ctrl.seen.commTimeout, false);     // the tool kept polling through the gap
  assert.ok(h.ctrl.seen.maxGapMs <= 300, 'gap ' + h.ctrl.seen.maxGapMs);
});

test('sequence: lost link (firmware stops answering) → restore attempted and done', async () => {
  const h = harness({ words: fullWords(), script: { muteAtPhase: M.MID_PH_L } });
  const out = await h.run();
  assert.strictEqual(out.run.linkLost, true);
  assert.ok(out.error.includes('連線中斷'), out.error);
  assert.strictEqual(out.words, null);
  assert.strictEqual(h.ctrl.seen.afterDeath, M.MID_POLL_MAX_MISSES + 1);    // 5 unanswered polls, then give up
  assert.strictEqual(h.ctrl.seen.result, 0);
  assert.deepStrictEqual(h.calls, ['burnMid', 'checkFw', 'burnRestore', 'checkFw']);
  assert.deepStrictEqual(h.stages.slice(-1), ['restore']);
  assert.strictEqual(out.restore.attempted, true);
  assert.strictEqual(out.restore.ok, true);
  assert.strictEqual(h.ctrl.mode, 'app');
});

test('sequence: lost link (controller dead) → restore attempted, failure reported', async () => {
  const h = harness({ words: fullWords(), script: { dieAtPhase: M.MID_PH_L } });
  const out = await h.run();
  assert.strictEqual(out.run.linkLost, true);
  assert.deepStrictEqual(h.calls, ['burnMid', 'checkFw', 'burnRestore']);
  assert.deepStrictEqual(out.restore, { attempted: true, burned: false, ok: false, version: null, msg: '原韌體燒錄失敗（或燒錄後沒有啟動）' });
});

test('sequence: HELLO never answered → restore after 8 s', async () => {
  const h = harness({ words: fullWords(), helloDelayMs: 1e9 });
  const t0 = h.clock.now();
  const out = await h.run();
  assert.ok(out.error.includes('HELLO'), out.error);
  assert.strictEqual(out.hello, null);
  assert.ok(h.ctrl.seen.hello >= 26 && h.ctrl.seen.hello <= 28, 'HELLO count ' + h.ctrl.seen.hello);   // 8 s / 300 ms
  assert.strictEqual(h.ctrl.seen.start.length, 0);
  assert.ok(h.clock.now() - t0 >= 60000 + 8000);
  assert.ok(h.calls.includes('burnRestore'));
  assert.strictEqual(out.restore.ok, true);
});

test('sequence: wrong motor-ID firmware version / START rejected → no run, restore', async () => {
  let h = harness({ words: fullWords(), helloVersion: M.MID_VERSION + 1 });
  let out = await h.run();
  assert.ok(out.error.includes('版本'), out.error);
  assert.strictEqual(h.ctrl.seen.start.length, 0);
  assert.strictEqual(out.restore.ok, true);

  h = harness({ words: fullWords(), startErr: M.MID_E_BAD_ARGS });
  out = await h.run();
  assert.ok(out.error.includes('START 被拒絕') && out.error.includes('E19'), out.error);
  assert.strictEqual(h.ctrl.seen.status, 0);
  assert.strictEqual(out.words, null);
  assert.ok(h.calls.includes('burnRestore'));
  assert.strictEqual(out.restore.ok, true);
});

test('sequence: exception while measuring → restore still attempted', async () => {
  const h = harness({ words: fullWords(), writeThrowsAtStatus: 5 });
  const out = await h.run();
  assert.ok(out.error.includes('例外') && out.error.includes('Port not open'), out.error);
  assert.deepStrictEqual(h.stages.slice(-1), ['restore']);
  assert.ok(h.calls.includes('burnRestore'));
});

test('restore: motor-ID burn never got going → original firmware left alone', async () => {
  const h = harness({ words: fullWords(), burnMidFails: true });
  const out = await h.run();
  assert.ok(out.error.includes('燒錄失敗'));
  assert.deepStrictEqual(h.calls, ['burnMid', 'checkFw']);            // App + original version: nothing to burn
  assert.deepStrictEqual(out.restore, { attempted: false, burned: false, ok: true, version: ORIG, msg: out.restore.msg });
});

test('restore: version check after the burn', async () => {
  // the file flashed something else than expected → not OK
  let h = harness({ words: fullWords(), restoreFlashes: { major: 0x03, minor: 0x13 } });
  let out = await h.run();
  assert.strictEqual(out.restore.burned, true);
  assert.strictEqual(out.restore.ok, false);
  assert.ok(out.restore.msg.includes('v3.13') && out.restore.msg.includes('v3.15'), out.restore.msg);

  // the user confirmed a restore file of another version → OK, and the message says so
  h = harness({ words: fullWords(), restoreVersion: { major: 0x03, minor: 0x16 } });
  out = await h.run();
  assert.strictEqual(out.restore.ok, true);
  assert.deepStrictEqual(out.restore.version, { major: 0x03, minor: 0x16 });
  assert.ok(out.restore.msg.includes('v3.16') && out.restore.msg.includes('v3.15'), out.restore.msg);

  // retry button with the motor-ID firmware on the controller and no remembered version
  h = harness({ words: fullWords() });
  h.ctrl.flash('mid');
  let r = await M.midRestoreFirmware(h.io, h.deps, { origVersion: null, restoreVersion: ORIG });
  assert.deepStrictEqual(r, { attempted: true, burned: true, ok: true, version: ORIG, msg: r.msg });

  // stuck in the bootloader counts as "needs the burn" too
  h = harness({ words: fullWords() });
  h.ctrl.mode = 'boot';
  r = await M.midRestoreFirmware(h.io, h.deps, { origVersion: ORIG, restoreVersion: ORIG });
  assert.strictEqual(r.attempted, true);
  assert.strictEqual(r.ok, true);

  // a throwing burn routine is reported, not propagated
  h = harness({ words: fullWords() });
  h.ctrl.flash('mid');
  h.deps.burnRestore = async () => { throw new Error('boom'); };
  r = await M.midRestoreFirmware(h.io, h.deps, { origVersion: ORIG, restoreVersion: ORIG });
  assert.strictEqual(r.ok, false);
  assert.ok(r.msg.includes('boom'));
});

// ── run ──
(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      const note = await fn();
      console.log(`ok   ${name}${note ? '  (' + note + ')' : ''}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}\n     ${String(e && e.stack || e).split('\n').join('\n     ')}`);
    }
  }
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
