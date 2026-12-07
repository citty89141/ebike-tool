/**
 * motorid.js — Motor-ID firmware (馬達參數自動量測): CAN tool protocol,
 * result decoding and result → parameter-register mapping.
 *
 * No DOM access in this file: every function takes its channel / callbacks as
 * arguments, so test/motorid_sim.test.js can run it under Node against a
 * simulated firmware. The UI glue lives in app.js ("Motor parameter auto-ID").
 *
 * `io` = { serial, sleep(ms), now(), log(msg), replyMs? }
 *   serial: the active channel (write / readCanFrame / clearBuffer)
 *
 * The MID_* constants below are copied by hand from the firmware's
 * tools/motor_id/fw/mid_shared.h (MID_VERSION 7) and keep the same names —
 * that header is the single source of truth, change both together.
 */

// ─────────────────────────────────────────────────────────────
//  Constants from mid_shared.h
// ─────────────────────────────────────────────────────────────

const MID_VERSION = 7;
const MID_RES_N   = 128;            // size of mid_res[] in the firmware

// fault bits
const MID_F_OVERCURRENT = 1 << 0;
const MID_F_OVERVOLT    = 1 << 1;
const MID_F_UNDERVOLT   = 1 << 2;
const MID_F_HEARTBEAT   = 1 << 3;
const MID_F_OVERTEMP    = 1 << 4;
const MID_F_OFFSET      = 1 << 5;   // current-sense offsets out of range
const MID_F_NO_ISR      = 1 << 6;   // ADC JEOS interrupt not arriving

// power-stage state
const MID_ST_OFF     = 0;
const MID_ST_BOOTCAP = 1;
const MID_ST_RUN     = 2;

// steps of the autonomous run
const MID_S_RS   = 1 << 0;
const MID_S_L    = 1 << 1;
const MID_S_BW   = 1 << 2;
const MID_S_SPIN = 1 << 3;
const MID_S_TAU  = 1 << 4;
const MID_S_ALL  = 0x1F;

// phases
const MID_PH_IDLE    = 0;
const MID_PH_SETUP   = 1;
const MID_PH_RS      = 2;
const MID_PH_L       = 3;
const MID_PH_BW      = 4;
const MID_PH_SPIN    = 5;
const MID_PH_TAU     = 6;
const MID_PH_DONE    = 7;
const MID_PH_ABORTED = 8;

// abort reasons; results of the steps finished before stay valid
const MID_E_NONE          = 0;
const MID_E_FAULT         = 1;    // protection tripped: MID_F_* in mid_res[MID_R_FAULT]
const MID_E_NOT_RUN       = 2;    // power stage did not reach RUN
const MID_E_AVG_TIMEOUT   = 3;
const MID_E_OPEN_PHASE    = 4;    // voltage limit reached without current
const MID_E_CAP_TIMEOUT   = 5;
const MID_E_ACCEL_TIMEOUT = 6;
const MID_E_LOST_SYNC     = 7;    // rotor fell out of the forced frame
const MID_E_HALL_DATA     = 8;    // not enough hall boundaries for the phase shift
const MID_E_TAU_FRAME     = 9;    // frame speed did not return to zero
const MID_E_TAU_NO_STOP   = 10;   // rotor still turning 20 s after a coast
const MID_E_TAU_PLL       = 11;   // BEMF PLL did not follow the rotor
const MID_E_TAU_RUNAWAY1  = 12;   // speed rose with the board-default tau
const MID_E_TAU_NO_BANDS  = 13;   // no complete speed band
const MID_E_TAU_RUNAWAY2  = 14;   // speed rose with the second tau
const MID_E_BAD_ISR_FREQ  = 15;
const MID_E_BAD_VDC       = 16;
const MID_E_USER_ABORT    = 17;
const MID_E_COMM_TIMEOUT  = 18;   // tool stopped polling
const MID_E_BAD_ARGS      = 19;
const MID_E_TAU_NEEDS_RL  = 20;   // tau step without Rs / Ld / Lq from this run
const MID_E_BUSY          = 21;   // START while a run is in progress

// warnings
const MID_W_SPIN_PARTIAL = 1 << 0;    // spin stopped early: Ke / hall / gear from the points done
const MID_W_DIR_UNKNOWN  = 1 << 1;    // riding direction unknown: positive assumed, keep the old 0x0108 bit5
const MID_W_LD_FREQ      = 1 << 2;    // Ld differs > 20 % between the two frequencies
const MID_W_LQ_FREQ      = 1 << 3;
const MID_W_TAU_WEAK     = 1 << 4;    // tau signal below 3x the gate-off repeatability: no 0x0125
const MID_W_TAU_RANGE    = 1 << 5;    // tau outside 0..50 us: no 0x0125
const MID_W_TAU_VERIFY   = 1 << 6;    // verification coast differs from gate-off: no 0x0125
const MID_W_TAU_WHEEL    = 1 << 7;    // wheel pulses during the coast
const MID_W_NO_GEAR      = 1 << 8;    // no wheel pulses: gear ratio not measured
const MID_W_HALL_SPREAD  = 1 << 9;    // hall shift differs > 10 deg between states
const MID_W_RS_SPREAD    = 1 << 10;   // Rs differs > 10 % between the phase axes

// mid_res[] index: float unless marked u32. NaN = not measured.
const MID_R_VALID        = 0;     // u32 MID_S_* of the steps that completed
const MID_R_WARN         = 1;     // u32 MID_W_*
const MID_R_ERR          = 2;     // u32 MID_E_*
const MID_R_FAULT        = 3;     // u32 MID_F_* seen at the abort
const MID_R_RS           = 4;     // ohm
const MID_R_VDT          = 5;     // V per phase, dead-time voltage
const MID_R_RS_SPREAD    = 6;     // (max - min) / mean
const MID_R_RS_AXIS      = 7;     // [3] ohm at 0 / 120 / 240 deg
const MID_R_LD           = 10;    // H
const MID_R_LQ           = 11;    // H
const MID_R_L_ROWS       = 12;    // [4] H: Ld f1, Ld f2, Lq f1, Lq f2
const MID_R_BW_BEST      = 16;    // Hz, suggested Id bandwidth
const MID_R_BW_MAX       = 17;    // Hz, highest stable candidate
const MID_R_BW_N         = 18;    // u32 candidates tested
const MID_R_BW_ROWS      = 19;    // [10][4]: overshoot (ratio), rise ms, rings, noise A; overshoot NaN = tripped
const MID_R_KE           = 59;    // V s/rad electrical
const MID_R_SHIFT        = 60;    // deg, hall phase shift
const MID_R_SHIFT_SPREAD = 61;    // deg, largest deviation of one hall state
const MID_R_SHIFT_STATE  = 62;    // [6] deg, hall states 1..6
const MID_R_HALL_REV     = 68;    // u32 1 = hall sequence opposite to the electrical direction (bit4)
const MID_R_FWD          = 69;    // +1 / -1 electrical direction that drives the wheel
const MID_R_GEAR         = 70;    // motor turns per wheel turn; NaN = not measured
const MID_R_I_SPIN       = 71;    // A
const MID_R_WHEEL_POS    = 72;    // wheel pulses/s, highest in the positive direction
const MID_R_WHEEL_NEG    = 73;
const MID_R_HALL_CW      = 74;    // u32
const MID_R_HALL_CCW     = 75;    // u32
const MID_R_TAU          = 76;    // us
const MID_R_TAU1         = 77;    // us, first compensated run (board default)
const MID_R_TAU2         = 78;    // us, second compensated run
const MID_R_TAU_F0       = 79;    // Hz electrical, release speed
const MID_R_TAU_NOISE    = 80;    // Hz/s, difference between the two gate-off coasts
const MID_R_TAU_SENS     = 81;    // Hz/s, difference between the two compensated coasts
const MID_R_TAU_SGN      = 82;    // +1 / -1 electrical direction of the coast
const MID_R_TAU_BANDS    = 83;    // [5][4] Hz/s: gate-off, tau1, tau2, gate-off #2, verification
const MID_R_VDC          = 103;   // V at the start
const MID_R_MOS_TEMP     = 104;   // degC at the start
const MID_R_FS           = 105;   // Hz, ISR rate used
const MID_R_POLES        = 106;   // u32 poles used
const MID_R_BOARD        = 107;   // u32 0 = 500 W current scale, 1 = 1 kW
const MID_R_KE_N         = 108;   // u32 spin windows used

// CAN tool protocol
const MID_CAN_REQ         = 0x000000C0;   // tool -> fw, data[0] = MID_C_*
const MID_CAN_RSP         = 0x000000C1;   // fw -> tool, data[0] = the request's opcode
const MID_COMM_TIMEOUT_MS = 1500;         // a CAN-started run aborts when the tool is silent this long
const MID_C_HELLO  = 0x00;   // -> [0,'M','I','D',version,board,phase]
const MID_C_START  = 0x01;   // [1,poles,i_test A,ppr,fwd 0/1/2,wheel_src,tau_f0 Hz,flags] -> [1,MID_E_*]
const MID_C_STATUS = 0x02;   // -> [2,phase,progress,err,fault,state,vdc 0.1 V lo,hi]; also the heartbeat
const MID_C_RESULT = 0x03;   // [3,index] -> [3,index,b0,b1,b2,b3] = mid_res[index]
const MID_C_ABORT  = 0x04;   // -> [4,0]
const MID_C_PEEK   = 0x05;   // [5,off lo,off hi] -> [5,off lo,off hi,b0..b3] (not used by this tool)
const MID_APP_VER_MAJOR = 0x0099;   // check-FW (0xB2) major reported by the motor-ID firmware: "v99.<MID_VERSION>"

// ─────────────────────────────────────────────────────────────
//  Tool-side tables (not in the header)
// ─────────────────────────────────────────────────────────────

const MID_RES_READ_N = MID_R_KE_N + 1;   // RESULT indices 0..108 are read after a run

/** [name, first index, word count] of every mid_res[] entry, in index order. */
const MID_R_LAYOUT = [
  ['MID_R_VALID', MID_R_VALID, 1], ['MID_R_WARN', MID_R_WARN, 1], ['MID_R_ERR', MID_R_ERR, 1],
  ['MID_R_FAULT', MID_R_FAULT, 1], ['MID_R_RS', MID_R_RS, 1], ['MID_R_VDT', MID_R_VDT, 1],
  ['MID_R_RS_SPREAD', MID_R_RS_SPREAD, 1], ['MID_R_RS_AXIS', MID_R_RS_AXIS, 3],
  ['MID_R_LD', MID_R_LD, 1], ['MID_R_LQ', MID_R_LQ, 1], ['MID_R_L_ROWS', MID_R_L_ROWS, 4],
  ['MID_R_BW_BEST', MID_R_BW_BEST, 1], ['MID_R_BW_MAX', MID_R_BW_MAX, 1], ['MID_R_BW_N', MID_R_BW_N, 1],
  ['MID_R_BW_ROWS', MID_R_BW_ROWS, 40], ['MID_R_KE', MID_R_KE, 1], ['MID_R_SHIFT', MID_R_SHIFT, 1],
  ['MID_R_SHIFT_SPREAD', MID_R_SHIFT_SPREAD, 1], ['MID_R_SHIFT_STATE', MID_R_SHIFT_STATE, 6],
  ['MID_R_HALL_REV', MID_R_HALL_REV, 1], ['MID_R_FWD', MID_R_FWD, 1], ['MID_R_GEAR', MID_R_GEAR, 1],
  ['MID_R_I_SPIN', MID_R_I_SPIN, 1], ['MID_R_WHEEL_POS', MID_R_WHEEL_POS, 1], ['MID_R_WHEEL_NEG', MID_R_WHEEL_NEG, 1],
  ['MID_R_HALL_CW', MID_R_HALL_CW, 1], ['MID_R_HALL_CCW', MID_R_HALL_CCW, 1], ['MID_R_TAU', MID_R_TAU, 1],
  ['MID_R_TAU1', MID_R_TAU1, 1], ['MID_R_TAU2', MID_R_TAU2, 1], ['MID_R_TAU_F0', MID_R_TAU_F0, 1],
  ['MID_R_TAU_NOISE', MID_R_TAU_NOISE, 1], ['MID_R_TAU_SENS', MID_R_TAU_SENS, 1], ['MID_R_TAU_SGN', MID_R_TAU_SGN, 1],
  ['MID_R_TAU_BANDS', MID_R_TAU_BANDS, 20], ['MID_R_VDC', MID_R_VDC, 1], ['MID_R_MOS_TEMP', MID_R_MOS_TEMP, 1],
  ['MID_R_FS', MID_R_FS, 1], ['MID_R_POLES', MID_R_POLES, 1], ['MID_R_BOARD', MID_R_BOARD, 1],
  ['MID_R_KE_N', MID_R_KE_N, 1],
];

/** mid_res[] indices the header marks u32; every other word is an IEEE-754 float32. */
const MID_R_U32 = new Set([MID_R_VALID, MID_R_WARN, MID_R_ERR, MID_R_FAULT, MID_R_BW_N, MID_R_HALL_REV,
  MID_R_HALL_CW, MID_R_HALL_CCW, MID_R_POLES, MID_R_BOARD, MID_R_KE_N]);

// Tool-side timing (given with the protocol, not in the header)
const MID_HELLO_RETRY_MS   = 300;    // HELLO is repeated at this period after the jump to app ...
const MID_HELLO_TIMEOUT_MS = 8000;   // ... for this long before giving up
const MID_POLL_MS          = 250;    // STATUS period; the firmware aborts after MID_COMM_TIMEOUT_MS of silence
const MID_POLL_REPLY_MS    = 200;    // wait for one STATUS reply (< MID_POLL_MS so the period holds without replies)
const MID_POLL_MAX_MISSES  = 4;      // consecutive missed STATUS replies tolerated; one more = link lost
const MID_IDLE_MAX_POLLS   = 12;     // START accepted but the phase never leaves IDLE (3 s) → give up

const MID_I_TEST_MIN = 3;
const MID_I_TEST_MAX = 20;

const MID_PH_TEXT = {
  [MID_PH_IDLE]: '待機', [MID_PH_SETUP]: '準備', [MID_PH_RS]: '相電阻 Rs', [MID_PH_L]: '電感 Ld / Lq',
  [MID_PH_BW]: '電流環頻寬', [MID_PH_SPIN]: '轉動（Ke・霍爾・方向・齒比）', [MID_PH_TAU]: '取樣延遲 τ',
  [MID_PH_DONE]: '完成', [MID_PH_ABORTED]: '已中止',
};

// Log line printed when a phase starts (wording follows the reference host script motor_id.py)
const MID_PH_LOG = {
  [MID_PH_SETUP]: '準備：檢查 ISR 頻率、電池電壓與電流零點',
  [MID_PH_RS]:    '[1/5] 相電阻 Rs 與死區電壓（三個相軸）',
  [MID_PH_L]:     '[2/5] 電感 Ld / Lq（轉子以 d 軸直流鎖定，疊加高頻電壓）',
  [MID_PH_BW]:    '[3/5] 電流環頻寬（d 軸階躍，轉子鎖定）',
  [MID_PH_SPIN]:  '[4/5] 強制旋轉（I/f）：Ke、霍爾相位、方向與齒比 — 輪子會轉動',
  [MID_PH_TAU]:   '[5/5] 相電流取樣延遲 τ（放開滑行：關閘 vs 零電流）— 馬達與輪鼓會轉動',
};

const MID_E_TEXT = {
  [MID_E_NONE]:          '無',
  [MID_E_FAULT]:         '量測韌體保護動作',
  [MID_E_NOT_RUN]:       '功率級沒有進入 RUN',
  [MID_E_AVG_TIMEOUT]:   '平均視窗逾時',
  [MID_E_OPEN_PHASE]:    '電壓加到上限仍沒有電流：相線斷路或接觸不良？',
  [MID_E_CAP_TIMEOUT]:   '擷取逾時',
  [MID_E_ACCEL_TIMEOUT]: '加速逾時',
  [MID_E_LOST_SYNC]:     '轉子失步（沒有跟上強制旋轉的座標）',
  [MID_E_HALL_DATA]:     '霍爾邊界資料不足，無法算相位偏移',
  [MID_E_TAU_FRAME]:     'τ 測試：座標轉速沒有歸零',
  [MID_E_TAU_NO_STOP]:   'τ 測試：轉子 20 秒內沒有停下來',
  [MID_E_TAU_PLL]:       'τ 測試：PLL 沒有跟上轉子，零電流不在轉子座標上',
  [MID_E_TAU_RUNAWAY1]:  'τ 測試：用板子預設 τ 補償時「0 A」仍把轉子往上推，τ 遠大於預設（板子不是 S15P／S26？）；不輸出 0x0125',
  [MID_E_TAU_NO_BANDS]:  'τ 測試：沒有完整的轉速帶（滑行太快或霍爾紀錄不足；自動設定時已升高釋放轉速重試過）',
  [MID_E_TAU_RUNAWAY2]:  'τ 測試：第二個 τ 補償時轉速上升；不輸出 0x0125',
  [MID_E_BAD_ISR_FREQ]:  'ISR 頻率不在預期範圍',
  [MID_E_BAD_VDC]:       '電池電壓不合理',
  [MID_E_USER_ABORT]:    '使用者中止',
  [MID_E_COMM_TIMEOUT]:  '工具超過 1.5 秒沒有輪詢，量測韌體自動中止（連線中斷，或瀏覽器分頁被放到背景）',
  [MID_E_BAD_ARGS]:      'START 參數不合法',
  [MID_E_TAU_NEEDS_RL]:  'τ 測試需要本次量測的 Rs 與 Ld/Lq：請一起勾選 Rs、Ld・Lq',
  [MID_E_BUSY]:          '量測進行中，無法再次開始',
};

const MID_W_TEXT = [
  [MID_W_SPIN_PARTIAL, '轉動測試中途中斷，Ke / 霍爾 / 齒比只根據已完成的量測點'],
  [MID_W_DIR_UNKNOWN,  '輪速感測無法判斷前進方向（兩個方向都會帶動、或都不會帶動輪子；高轉速下兩邊的輪速也沒有差別）：假設電氣角正轉為前進，0x0108 bit5 保留原值'],
  [MID_W_LD_FREQ,      'Ld 在兩個頻率相差超過 20 %，可能有渦流或飽和效應'],
  [MID_W_LQ_FREQ,      'Lq 在兩個頻率相差超過 20 %，可能有渦流或飽和效應'],
  [MID_W_TAU_WEAK,     'τ：兩次補償的減速差不到兩次關閘差的 3 倍，量測不可靠；不輸出 0x0125'],
  [MID_W_TAU_RANGE,    'τ 超出 0–50 µs；不輸出 0x0125'],
  [MID_W_TAU_VERIFY,   'τ：驗證時減速仍和關閘不一致（滑行不是線性、或摩擦在測試中變化）；不輸出 0x0125'],
  [MID_W_TAU_WHEEL,    '滑行時輪速感測有脈波：轉子帶著車輪（沒有單向離合器，或方向判斷錯），慣量大、訊號較小'],
  [MID_W_NO_GEAR,      '齒比無法量（輪速脈波太少：長視窗內不到 3 個）'],
  [MID_W_HALL_SPREAD,  '霍爾各狀態算出的偏移相差超過 10°，霍爾裝配或訊號可能有問題'],
  [MID_W_RS_SPREAD,    'Rs 三個相軸相差超過 10 %，相線或接點可能接觸不良'],
];

const MID_F_TEXT = [
  [MID_F_OVERCURRENT, '過電流 (OVERCURRENT)'],
  [MID_F_OVERVOLT,    '過電壓 (OVERVOLT)'],
  [MID_F_UNDERVOLT,   '低電壓 (UNDERVOLT)'],
  [MID_F_HEARTBEAT,   'Heartbeat 逾時 (HEARTBEAT)'],
  [MID_F_OVERTEMP,    'MOS 過溫 (OVERTEMP)'],
  [MID_F_OFFSET,      '電流感測零點超出範圍 (OFFSET)'],
  [MID_F_NO_ISR,      'ADC 中斷沒有進來 (NO_ISR)'],
];

const MID_ST_TEXT = { [MID_ST_OFF]: 'OFF', [MID_ST_BOOTCAP]: 'BOOTCAP', [MID_ST_RUN]: 'RUN' };

const MID_STEP_TEXT = [
  [MID_S_RS, 'Rs'], [MID_S_L, 'Ld・Lq'], [MID_S_BW, '電流環頻寬'], [MID_S_SPIN, '轉動'], [MID_S_TAU, 'τ'],
];

const MID_REG_NAMES = {
  0x0101: 'Rs (mΩ)', 0x0102: 'Ls (µH)', 0x0103: 'Ld (µH)', 0x0104: 'Lq (µH)', 0x0105: 'Ke (10µV·s/rad)',
  0x0106: 'Poles', 0x0107: 'Motor gear ratio (0.001)', 0x0108: 'One way bearing (bit4 霍爾反向 / bit5 Iq 反向)',
  0x0109: 'Hall phase shift (0.1°)', 0x0121: 'Id 電流環頻寬 (Hz)', 0x0122: 'Iq 電流環頻寬 (Hz)',
  0x0123: 'Id 低速頻寬 (Hz)', 0x0124: 'Iq 低速頻寬 (Hz)', 0x0125: '相電流取樣延遲 τ (0.1 µs)',
};

// ─────────────────────────────────────────────────────────────
//  Text helpers
// ─────────────────────────────────────────────────────────────

function midBitTexts(table, bits) {
  const out = table.filter(([bit]) => bits & bit).map(([, text]) => text);
  const known = table.reduce((m, [bit]) => m | bit, 0);
  const rest = (bits & ~known) >>> 0;
  if (rest) out.push('未知位元 0x' + rest.toString(16).toUpperCase());
  return out;
}

/** zh-TW text of every MID_F_* bit set in `fault`. */
function midFaultTexts(fault) { return midBitTexts(MID_F_TEXT, fault); }

/** zh-TW text of every MID_W_* bit set in `warn`. */
function midWarningTexts(warn) { return midBitTexts(MID_W_TEXT, warn); }

/** zh-TW text of a MID_E_* code; for MID_E_FAULT the fault bits are appended. */
function midErrorText(err, fault = 0) {
  let text = MID_E_TEXT[err] !== undefined ? MID_E_TEXT[err] : '未知錯誤';
  if (err === MID_E_FAULT && fault) text += '：' + midFaultTexts(fault).join('、');
  return `${text}（E${err}）`;
}

function midStepNames(mask) {
  return MID_STEP_TEXT.filter(([bit]) => mask & bit).map(([, text]) => text);
}

function midBoardText(board) { return board === 1 ? '1 kW' : board === 0 ? '500 W' : '未知 (' + board + ')'; }

/**
 * Firmware versions are stored as hex digits (v3.15 → major 0x03, minor 0x15),
 * the same way the HEX file's first line spells them (@@<SIG8>v03.15).
 */
function midFmtVersion(v) {
  if (!v || v.major === undefined || v.minor === undefined) return '（未知）';
  return 'v' + v.major.toString(16) + '.' + v.minor.toString(16).padStart(2, '0');
}

function midSameVersion(a, b) {
  return !!a && !!b && a.major === b.major && a.minor === b.minor;
}

/** { sig, major, minor } from the first line of an encrypted HEX (@@<SIG8>v<VV>.<vv>), or null. */
function midParseHexHeader(firstLine) {
  const m = (firstLine || '').match(/@@(.*?)[vV](\d{2})\.(\d{2})/);   // same pattern as burnGetSig()
  if (!m || m[1].length < 8) return null;
  return { sig: m[1].slice(0, 8), major: parseInt(m[2], 16), minor: parseInt(m[3], 16) };
}

/** Round half to even, like Python's round() — register values must match the reference motor_id.py. */
function midRound(x) {
  const r = Math.round(x);
  return (Math.abs(x % 1) === 0.5 && r % 2 !== 0) ? r - 1 : r;
}

// ─────────────────────────────────────────────────────────────
//  CAN tool protocol
// ─────────────────────────────────────────────────────────────

function midRequestPacket(opcode, payload = []) {
  return buildToolRPacket(MID_CAN_REQ, [opcode, ...payload]);
}

/**
 * Read CAN frames until a motor-ID reply to `opcode` (and accepted by `accept`)
 * arrives or `timeoutMs` runs out. Frames with other IDs (display / battery /
 * torque-sensor broadcasts) and replies to other opcodes are skipped.
 * Returns the reply's data bytes or null.
 */
async function midReadReply(io, opcode, timeoutMs, accept = null) {
  const deadline = io.now() + timeoutMs;
  for (let left = timeoutMs; left > 0; left = deadline - io.now()) {
    const frame = await io.serial.readCanFrame(left);
    if (!frame) break;
    const r = parseCanResponse(frame);
    if (!r || r.id !== MID_CAN_RSP || r.data.length < 1 || r.data[0] !== opcode) continue;
    if (accept && !accept(r.data)) continue;
    return r.data;
  }
  return null;
}

/**
 * HELLO, repeated every MID_HELLO_RETRY_MS for up to MID_HELLO_TIMEOUT_MS (the
 * firmware has just been started by the bootloader).
 * Returns { version, board, phase } or null.
 */
async function midHello(io) {
  const t0 = io.now();
  io.serial.clearBuffer();
  while (io.now() - t0 < MID_HELLO_TIMEOUT_MS) {
    const sentAt = io.now();
    await io.serial.write(midRequestPacket(MID_C_HELLO));
    const d = await midReadReply(io, MID_C_HELLO, MID_HELLO_RETRY_MS,
      d => d.length >= 7 && d[1] === 0x4D && d[2] === 0x49 && d[3] === 0x44);   // 'M' 'I' 'D'
    if (d) return { version: d[4], board: d[5], phase: d[6] };
    const rest = MID_HELLO_RETRY_MS - (io.now() - sentAt);
    if (rest > 0) await io.sleep(rest);
  }
  return null;
}

/**
 * Validate START arguments: { poles, iTest, ppr, fwd, wheelSrc, tauF0, steps }.
 * Returns a list of zh-TW error messages (empty = OK).
 */
function midCheckStartArgs(a) {
  const errors = [];
  const isInt = (v) => Number.isInteger(v);
  if (!isInt(a.poles) || a.poles < 2 || a.poles > 254 || a.poles % 2)
    errors.push('極數需為 2–254 的偶數（磁極數，不是極對數）');
  if (!isInt(a.iTest) || a.iTest < MID_I_TEST_MIN || a.iTest > MID_I_TEST_MAX)
    errors.push(`測試電流需為 ${MID_I_TEST_MIN}–${MID_I_TEST_MAX} A 的整數`);
  if (!isInt(a.ppr) || a.ppr < 0 || a.ppr > 255)
    errors.push('輪速感測每圈脈波數需為 0–255 的整數（0 = 不知道，不量齒比）');
  if (![0, 1, 2].includes(a.fwd)) errors.push('前進方向設定錯誤');
  if (![0, 1].includes(a.wheelSrc)) errors.push('輪速來源設定錯誤');
  if (!isInt(a.tauF0) || a.tauF0 < 0 || a.tauF0 > 255) errors.push('τ 釋放轉速需為 0–255 Hz（0 = 自動）');
  if (!isInt(a.steps) || !(a.steps & MID_S_ALL) || (a.steps & ~MID_S_ALL))
    errors.push('請至少勾選一個量測步驟');   // flags 0 would mean "all steps" to the firmware
  else if ((a.steps & MID_S_TAU) && (a.steps & (MID_S_RS | MID_S_L)) !== (MID_S_RS | MID_S_L))
    errors.push('τ 步驟需要同一次量測的 Rs 與 Ld・Lq：請一起勾選');
  return errors;
}

/** The 8 data bytes of a START request. flags bit7 (tau in the riding direction) is left 0. */
function midStartData(a) {
  return [MID_C_START, a.poles, a.iTest, a.ppr, a.fwd, a.wheelSrc, a.tauF0, a.steps & MID_S_ALL];
}

/** Send START. Returns the firmware's MID_E_* answer (0 = started) or null when it did not answer. */
async function midStart(io, args) {
  io.serial.clearBuffer();
  await io.serial.write(buildToolRPacket(MID_CAN_REQ, midStartData(args)));
  const d = await midReadReply(io, MID_C_START, 1000, d => d.length >= 2);
  return d ? d[1] : null;
}

function midParseStatus(d) {
  return { phase: d[1], progress: d[2], err: d[3], fault: d[4], state: d[5], vdc: (d[6] | (d[7] << 8)) / 10 };
}

/**
 * One STATUS poll (also the firmware's heartbeat). The RX buffer is NOT cleared:
 * a reply that arrives late (BLE bridge) still counts for the next poll.
 */
async function midStatus(io, timeoutMs = MID_POLL_REPLY_MS) {
  await io.serial.write(midRequestPacket(MID_C_STATUS));
  const d = await midReadReply(io, MID_C_STATUS, timeoutMs, d => d.length >= 8);
  return d ? midParseStatus(d) : null;
}

/** Send ABORT. Returns true when the firmware acknowledged it. */
async function midAbort(io) {
  await io.serial.write(midRequestPacket(MID_C_ABORT));
  return (await midReadReply(io, MID_C_ABORT, MID_POLL_REPLY_MS)) !== null;
}

/**
 * START the run and poll STATUS every MID_POLL_MS until it ends.
 *
 * The firmware aborts the run when it hears nothing for MID_COMM_TIMEOUT_MS, so
 * nothing in here (or in the hooks) may block: no alert() / confirm().
 *
 * hooks: onStatus(st), abortRequested() → bool (ABORT is then sent, and polling
 *        continues until the firmware reports the run ended).
 * Returns { started, startErr, last, linkLost, neverStarted, abortSent }.
 */
async function midRunMeasurement(io, args, hooks = {}) {
  const out = { started: false, startErr: null, last: null, linkLost: false, neverStarted: false, abortSent: false };
  out.startErr = await midStart(io, args);
  if (out.startErr !== MID_E_NONE) {
    // No answer: the request may still have arrived — make sure nothing keeps running
    if (out.startErr === null) await midAbort(io);
    return out;
  }
  out.started = true;

  let misses = 0, idlePolls = 0, abortAcked = false;
  for (;;) {
    const t0 = io.now();
    const st = await midStatus(io);
    if (st) {
      misses = 0;
      out.last = st;
      if (hooks.onStatus) hooks.onStatus(st);
      if (st.phase === MID_PH_DONE || st.phase === MID_PH_ABORTED) break;
      // IDLE right after START: the firmware's main loop has not picked the run up yet
      if (st.phase !== MID_PH_IDLE) idlePolls = 0;
      else if (++idlePolls > MID_IDLE_MAX_POLLS) { out.neverStarted = true; break; }
    } else if (++misses > MID_POLL_MAX_MISSES) {
      out.linkLost = true;
      break;
    }
    if (!abortAcked && hooks.abortRequested && hooks.abortRequested()) {
      out.abortSent = true;
      abortAcked = await midAbort(io);
    }
    const rest = MID_POLL_MS - (io.now() - t0);
    if (rest > 0) await io.sleep(rest);
  }
  return out;
}

/**
 * Read mid_res[0..108] with RESULT requests (3 tries per index).
 * Returns an array of 32-bit words, or null when an index could not be read.
 */
async function midReadResults(io, onProgress = null) {
  const replyMs = io.replyMs || 300;
  const words = [];
  for (let i = 0; i < MID_RES_READ_N; i++) {
    let w = null;
    for (let attempt = 0; attempt < 3 && w === null; attempt++) {
      io.serial.clearBuffer();
      await io.serial.write(midRequestPacket(MID_C_RESULT, [i]));
      const d = await midReadReply(io, MID_C_RESULT, replyMs, d => d.length >= 6 && d[1] === i);
      if (d) w = (d[2] | (d[3] << 8) | (d[4] << 16) | (d[5] << 24)) >>> 0;
    }
    if (w === null) return null;
    words.push(w);
    if (onProgress) onProgress(i + 1, MID_RES_READ_N);
  }
  return words;
}

// ─────────────────────────────────────────────────────────────
//  Result decoding
// ─────────────────────────────────────────────────────────────

const _midF32 = new DataView(new ArrayBuffer(4));

/** 32-bit word → float32 value (NaN = not measured). */
function midWordToFloat(word) {
  _midF32.setUint32(0, word >>> 0, true);
  return _midF32.getFloat32(0, true);
}

/** Value of mid_res[index]: u32 for the indices the header marks so, float32 otherwise. */
function midResultValue(words, index) {
  const w = words[index];
  if (w === undefined) return NaN;
  return MID_R_U32.has(index) ? w >>> 0 : midWordToFloat(w);
}

/** { MID_R_xxx: value | [values] } for the JSON export; NaN (not measured) becomes null. */
function midResultsByName(words) {
  const out = {};
  const val = (i) => {
    const v = midResultValue(words, i);
    return Number.isFinite(v) ? v : null;
  };
  for (const [name, index, count] of MID_R_LAYOUT) {
    out[name] = count === 1 ? val(index) : Array.from({ length: count }, (_, k) => val(index + k));
  }
  return out;
}

/** Structured view of the result words. */
function midDecodeResults(words) {
  const f = (i) => midResultValue(words, i);
  const fs = (i, n) => Array.from({ length: n }, (_, k) => f(i + k));
  const bwN = Math.min(f(MID_R_BW_N), 10);
  return {
    valid: f(MID_R_VALID), warn: f(MID_R_WARN), err: f(MID_R_ERR), fault: f(MID_R_FAULT),
    rs:   { R: f(MID_R_RS), vdt: f(MID_R_VDT), spread: f(MID_R_RS_SPREAD), axis: fs(MID_R_RS_AXIS, 3) },
    l:    { Ld: f(MID_R_LD), Lq: f(MID_R_LQ), rows: fs(MID_R_L_ROWS, 4) },
    bw:   { best: f(MID_R_BW_BEST), max: f(MID_R_BW_MAX), n: f(MID_R_BW_N),
            rows: Array.from({ length: bwN }, (_, k) => {
              const [overshoot, riseMs, rings, noise] = fs(MID_R_BW_ROWS + 4 * k, 4);
              return { overshoot, riseMs, rings, noise };
            }) },
    spin: { Ke: f(MID_R_KE), shift: f(MID_R_SHIFT), shiftSpread: f(MID_R_SHIFT_SPREAD),
            shiftState: fs(MID_R_SHIFT_STATE, 6), hallRev: f(MID_R_HALL_REV) !== 0, fwd: f(MID_R_FWD),
            gear: f(MID_R_GEAR), iSpin: f(MID_R_I_SPIN), wheelPos: f(MID_R_WHEEL_POS), wheelNeg: f(MID_R_WHEEL_NEG),
            hallCw: f(MID_R_HALL_CW), hallCcw: f(MID_R_HALL_CCW), keN: f(MID_R_KE_N) },
    tau:  { tau: f(MID_R_TAU), tau1: f(MID_R_TAU1), tau2: f(MID_R_TAU2), f0: f(MID_R_TAU_F0),
            noise: f(MID_R_TAU_NOISE), sens: f(MID_R_TAU_SENS), sgn: f(MID_R_TAU_SGN),
            bands: Array.from({ length: 5 }, (_, k) => fs(MID_R_TAU_BANDS + 4 * k, 4)) },
    vdc: f(MID_R_VDC), mosTemp: f(MID_R_MOS_TEMP), fs: f(MID_R_FS), poles: f(MID_R_POLES), board: f(MID_R_BOARD),
  };
}

// ─────────────────────────────────────────────────────────────
//  Results → parameter registers  (port of write_outputs() in motor_id.py)
// ─────────────────────────────────────────────────────────────

/**
 * @param res         midDecodeResults() output
 * @param old         { address: value } of the parameter list — only addresses whose
 *                    value is really known (0x0125 absent on firmware without it)
 * @param polesInput  poles sent with START (used when the firmware reports none)
 * @returns { regs: [{ address, name, old (null = unknown), value }], notes: [zh-TW lines] }
 *
 * Only steps whose bit is set in MID_R_VALID produce registers.
 */
function midBuildRegisters(res, old, polesInput) {
  const fresh = {};
  const notes = [];
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const { valid, warn } = res;

  if (valid & MID_S_RS) {
    if (num(res.rs.R)) fresh[0x0101] = midRound(res.rs.R * 1000);
    else notes.push('⚠ Rs 步驟標示完成但沒有數值，未輸出 0x0101');
  }

  if (valid & MID_S_L) {
    if (num(res.l.Ld) && num(res.l.Lq)) {
      const ld = res.l.Ld * 1e6, lq = res.l.Lq * 1e6;
      fresh[0x0103] = midRound(ld);
      fresh[0x0104] = midRound(lq);
      fresh[0x0102] = midRound((ld + lq) / 2);
    } else {
      notes.push('⚠ Ld・Lq 步驟標示完成但沒有數值，未輸出 0x0102–0x0104');
    }
  }

  if (valid & MID_S_SPIN) {
    const s = res.spin;
    if (num(s.Ke)) fresh[0x0105] = midRound(s.Ke * 1e5);
    else notes.push('⚠ 轉動步驟沒有 Ke 數值，未輸出 0x0105');
    fresh[0x0106] = res.poles || polesInput;
    if (num(s.gear) && s.gear > 0) fresh[0x0107] = midRound(s.gear * 1000);
    if (num(s.shift)) fresh[0x0109] = ((midRound(s.shift * 10) % 3600) + 3600) % 3600;
    else notes.push('⚠ 轉動步驟沒有霍爾相位偏移數值，未輸出 0x0109');
    // 0x0108: bit4 = hall sequence reversed, bit5 = Iq reversed (riding direction is negative electrical)
    const ow = old[0x0108] !== undefined ? old[0x0108] : 0x20;
    let v = (ow & ~0x10) | (s.hallRev ? 0x10 : 0);
    if (warn & MID_W_DIR_UNKNOWN) {
      notes.push('⚠ 前進方向無法自動判斷：0x0108 只更新 bit4（霍爾反向），bit5（Iq 反向）保留原值 ' +
                 ((ow & 0x20) ? '1' : '0') + '，請自行確認輪子轉向');
    } else if (num(s.fwd) && s.fwd !== 0) {
      v = (v & ~0x20) | (s.fwd < 0 ? 0x20 : 0);
    } else {
      notes.push('⚠ 轉動步驟沒有前進方向數值：0x0108 bit5（Iq 反向）保留原值');
    }
    fresh[0x0108] = v & 0xFFFF;
  }

  if (valid & MID_S_BW) {
    if (num(res.bw.best)) {
      const best = midRound(res.bw.best);
      fresh[0x0121] = best;
      fresh[0x0122] = Math.max(50, midRound(best / 2 / 10) * 10);
      // low-speed bandwidths are only lowered when they exceed the new high-speed values
      for (const [lo, hi] of [[0x0123, 0x0121], [0x0124, 0x0122]]) {
        if (old[lo] !== undefined && old[lo] > fresh[hi]) fresh[lo] = fresh[hi];
      }
    } else {
      notes.push('⚠ 電流環頻寬步驟標示完成但沒有數值，未輸出 0x0121 / 0x0122');
    }
  }

  if (valid & MID_S_TAU) {
    const tau = res.tau.tau;
    if (!num(tau)) {
      notes.push('⚠ τ 步驟標示完成但沒有數值，未輸出 0x0125');
    } else if (warn & (MID_W_TAU_WEAK | MID_W_TAU_RANGE | MID_W_TAU_VERIFY)) {
      notes.push(`⚠ τ = ${tau.toFixed(1)} µs 的量測有警告，沒有輸出 0x0125，控制器維持板子預設`);
    } else {
      const v = Math.max(0, Math.min(500, midRound(tau * 10)));
      if (old[0x0125] !== undefined) fresh[0x0125] = v;
      else notes.push(`ℹ 量到 τ = ${tau.toFixed(1)} µs（0x0125 = ${v}），但參數表沒有 0x0125 的值（這版韌體還不支援這個參數）：` +
                      '只供參考，沒有列入套用。換成支援 0x0125 的韌體後再手動輸入');
    }
  }

  const regs = Object.keys(fresh).map(Number).sort((a, b) => a - b).map(address => ({
    address,
    name: MID_REG_NAMES[address] || '',
    old: old[address] === undefined ? null : old[address],
    value: fresh[address],
  }));
  return { regs, notes };
}

// ─────────────────────────────────────────────────────────────
//  Diagnostics text
// ─────────────────────────────────────────────────────────────

/** Short diagnostics block (zh-TW lines) for the steps that completed. */
function midDiagnostics(res, polesInput) {
  const lines = [];
  const n = (v, digits = 1, scale = 1) => Number.isFinite(v) ? (v * scale).toFixed(digits) : '—';
  const poles = res.poles || polesInput;
  const pp = poles / 2;                       // pole pairs
  const rpm = (hzPerS) => Number.isFinite(hzPerS) && pp > 0 ? (hzPerS * 60 / pp).toFixed(0) : '—';

  lines.push(`量測條件：Vdc ${n(res.vdc, 2)} V，MOS ${n(res.mosTemp)} °C，ISR ${n(res.fs, 0)} Hz，` +
             `電流換算 ${midBoardText(res.board)}，極數 ${poles}`);

  if (res.valid & MID_S_RS) {
    lines.push('', `[Rs] Rs = ${n(res.rs.R, 1, 1000)} mΩ（三軸差異 ${n(res.rs.spread, 1, 100)} %），` +
                   `等效死區電壓 ${n(res.rs.vdt, 3)} V/相`);
    lines.push('  各相軸 0° / 120° / 240°：' + res.rs.axis.map(v => n(v, 1, 1000)).join(' / ') + ' mΩ');
  }

  if (res.valid & MID_S_L) {
    const [ld1, ld2, lq1, lq2] = res.l.rows;
    lines.push('', `[Ld・Lq] Ld = ${n(res.l.Ld, 1, 1e6)} µH，Lq = ${n(res.l.Lq, 1, 1e6)} µH`);
    lines.push(`  Ld：頻率 1 ${n(ld1, 1, 1e6)} / 頻率 2 ${n(ld2, 1, 1e6)} µH；` +
               `Lq：頻率 1 ${n(lq1, 1, 1e6)} / 頻率 2 ${n(lq2, 1, 1e6)} µH`);
  }

  if (res.valid & MID_S_BW) {
    lines.push('', `[電流環] 穩定且過衝 ≤ 10 % 的最高頻寬：${n(res.bw.max, 0)} Hz；` +
                   `建議值（留一級裕度）${n(res.bw.best, 0)} Hz（測了 ${res.bw.n} 個頻寬，由低到高）`);
    res.bw.rows.forEach((r, k) => {
      lines.push(`  #${k + 1}：` + (Number.isFinite(r.overshoot)
        ? `上升 ${n(r.riseMs, 2)} ms，過衝 ${n(r.overshoot, 1, 100)} %，振盪 ${n(r.rings, 0)} 次，雜訊 ${n(r.noise, 3)} A`
        : '保護動作，停止往上加'));
    });
  }

  if (res.valid & MID_S_SPIN) {
    const s = res.spin;
    lines.push('', `[轉動] Ke = ${n(s.Ke, 0, 1e5)} (10µV·s/rad)（${s.keN} 個量測點，轉動電流 ${n(s.iSpin)} A）`);
    lines.push(`  霍爾相位偏移 ${n(s.shift)}°（各狀態 ` +
               s.shiftState.map((v, k) => `${k + 1}:${n(v, 0)}`).join(', ') + `，最大偏差 ${n(s.shiftSpread)}°）`);
    lines.push(`  霍爾序列與電氣角方向${s.hallRev ? '相反' : '一致'}（一致 ${s.hallCw} / 相反 ${s.hallCcw} 次）`);
    lines.push((Number.isFinite(s.fwd) && s.fwd !== 0
      ? `  帶動車輪的方向：電氣角${s.fwd > 0 ? '正' : '負'}轉`
      : '  帶動車輪的方向：未知') + `（輪速 + ${n(s.wheelPos, 2)} / − ${n(s.wheelNeg, 2)} 脈波/s）`);
    lines.push(Number.isFinite(s.gear) && s.gear > 0 ? `  齒比 ${n(s.gear, 3)}` : '  齒比無法量（輪速脈波太少：長視窗內不到 3 個）');
  }

  if (res.valid & MID_S_TAU) {
    const t = res.tau;
    lines.push('', `[τ] τ = ${n(t.tau)} µs；兩個補償點 τ₁ = 板子預設 ${n(t.tau1)} µs、τ₂ = ${n(t.tau2)} µs`);
    lines.push(`  釋放轉速 ${n(t.f0)} Hz（電氣，轉子 ${Number.isFinite(t.f0) && pp > 0 ? (t.f0 / pp * 60).toFixed(0) : '—'} rpm），` +
               `電氣角${t.sgn > 0 ? '正' : '負'}轉；兩次關閘的差 ${rpm(t.noise)} rpm/s，兩個補償點之間的差 ${rpm(t.sens)} rpm/s`);
    lines.push('  各轉速帶的減速（轉子 rpm/s，越大停得越快；轉速帶 1 → 4）：');
    // labels padded to 8 columns (a CJK character takes two)
    const labels = ['關閘    ', 'τ₁      ', 'τ₂      ', '關閘#2  ', '驗證    '];
    t.bands.forEach((row, k) => {
      lines.push('  ' + labels[k] + row.map(v => rpm(v).padStart(7)).join(''));
    });
  }
  return lines;
}

// ─────────────────────────────────────────────────────────────
//  Whole sequence: burn motor-ID firmware → measure → ALWAYS restore
// ─────────────────────────────────────────────────────────────

/**
 * Put the original firmware back and verify the version.
 *
 * deps:  checkFw()     → { state: 0 bootloader | 1 app | 2 no answer, major, minor }
 *        burnRestore() → true when the original firmware was flashed and started
 * cfg:   origVersion    { major, minor } remembered before the run (null = unknown)
 *        restoreVersion { major, minor } of the restore HEX file
 *
 * Never throws. Returns { attempted, burned, ok, version, msg }:
 *   attempted = a burn was started; ok = the controller verifiably runs the
 *   expected firmware again. When the controller still runs the untouched
 *   original firmware (the motor-ID burn never got going), nothing is burned.
 */
async function midRestoreFirmware(io, deps, cfg) {
  const r = { attempted: false, burned: false, ok: false, version: null, msg: '' };
  try {
    const before = await deps.checkFw();
    if (before && before.state === 1 && before.major !== MID_APP_VER_MAJOR &&
        (cfg.origVersion ? midSameVersion(before, cfg.origVersion) : true)) {
      // App state with a product version: the bootloader was never entered, the flash is untouched
      r.ok = true;
      r.version = { major: before.major, minor: before.minor };
      r.msg = cfg.origVersion
        ? `控制器仍是原韌體 ${midFmtVersion(before)}（沒有被更動），不需要燒回`
        : `控制器上是產品韌體 ${midFmtVersion(before)}，不是量測韌體，不需要燒回`;
      return r;
    }
    r.attempted = true;
    r.burned = !!(await deps.burnRestore());
    if (!r.burned) { r.msg = '原韌體燒錄失敗（或燒錄後沒有啟動）'; return r; }

    const after = await deps.checkFw();
    if (!after || after.state === 2) { r.msg = '燒回後控制器沒有回應版本查詢'; return r; }
    r.version = { major: after.major, minor: after.minor };
    if (after.state !== 1) { r.msg = '燒回後控制器停在 Bootloader'; return r; }
    if (after.major === MID_APP_VER_MAJOR) { r.msg = '燒回後控制器上仍是量測韌體'; return r; }
    const expect = cfg.restoreVersion || cfg.origVersion;
    if (expect && !midSameVersion(after, expect)) {
      r.msg = `燒回後版本 ${midFmtVersion(after)} 與預期的 ${midFmtVersion(expect)} 不符`;
      return r;
    }
    r.ok = true;
    r.msg = cfg.origVersion && !midSameVersion(after, cfg.origVersion)
      ? `已燒回 ${midFmtVersion(after)}（和量測前的 ${midFmtVersion(cfg.origVersion)} 不同：依使用者確認的韌體檔）`
      : `已燒回原韌體 ${midFmtVersion(after)}，版本驗證相符`;
  } catch (e) {
    r.msg = '燒回原韌體時發生例外：' + (e && e.message ? e.message : e);
  }
  return r;
}

/**
 * The whole sequence. Once the motor-ID burn has been started, the restore step
 * runs no matter how the rest ends (success, abort, error, exception).
 *
 * deps:  burnMid() → true when the motor-ID firmware was flashed and started,
 *        plus the deps of midRestoreFirmware()
 * cfg:   args (START arguments), origVersion, restoreVersion
 * hooks: onStage(stage), onStatus(st), onResultProgress(done, total), abortRequested()
 *        stage = 'burn-mid' | 'hello' | 'measure' | 'results' | 'restore'
 *
 * Returns { midBurned, hello, run, words, error, restore }: error = zh-TW reason
 * the measurement did not complete (null = completed); words may be present
 * together with an error (run aborted: finished steps stay valid).
 */
async function midRunSequence(io, deps, cfg, hooks = {}) {
  const out = { midBurned: false, hello: null, run: null, words: null, error: null, restore: null };
  const stage = (s) => { if (hooks.onStage) hooks.onStage(s); };
  const abortRequested = () => !!(hooks.abortRequested && hooks.abortRequested());
  try {
    stage('burn-mid');
    io.log('── 1/4 燒錄量測韌體 ──');
    out.midBurned = !!(await deps.burnMid());
    if (!out.midBurned) { out.error = '量測韌體燒錄失敗'; return out; }
    if (abortRequested()) { out.error = '使用者中止（量測尚未開始）'; return out; }

    stage('hello');
    out.hello = await midHello(io);
    if (!out.hello) {
      out.error = `量測韌體沒有回應 HELLO（等了 ${MID_HELLO_TIMEOUT_MS / 1000} 秒）。` +
        '舊版 ToolR／ToolB 會濾掉量測韌體的回應：ToolR 需 Ver 1.15 以上、ToolB 需 1.1.11 以上';
      return out;
    }
    if (out.hello.version !== MID_VERSION) {
      out.error = `量測韌體版本 ${out.hello.version} 與這版工具支援的 ${MID_VERSION} 不符`;
      return out;
    }
    io.log(`量測韌體已啟動：MID v${out.hello.version}，電流換算 ${midBoardText(out.hello.board)}`);
    if (abortRequested()) { out.error = '使用者中止（量測尚未開始）'; return out; }

    stage('measure');
    io.log('── 2/4 量測（輪子會轉動）──');
    const run = out.run = await midRunMeasurement(io, cfg.args, hooks);
    if (!run.started) {
      out.error = run.startErr === null ? 'START 沒有回應' : 'START 被拒絕：' + midErrorText(run.startErr);
      return out;
    }
    if (run.linkLost) {
      out.error = `量測中與控制器的連線中斷（連續 ${MID_POLL_MAX_MISSES + 1} 次 STATUS 沒有回應）`;
      return out;
    }
    if (run.neverStarted) { out.error = 'START 已接受但量測沒有開始'; return out; }
    if (run.last.phase === MID_PH_ABORTED) {
      out.error = '量測中止：' + midErrorText(run.last.err, run.last.fault);
    }

    // done OR aborted: the steps finished before an abort stay valid (MID_R_VALID)
    stage('results');
    io.log('── 3/4 讀取量測結果 ──');
    out.words = await midReadResults(io, hooks.onResultProgress);
    if (!out.words) out.error = (out.error ? out.error + '；' : '') + '量測結果讀取失敗';
  } catch (e) {
    out.error = '量測流程發生例外：' + (e && e.message ? e.message : e);
  } finally {
    io.log(out.error ? '✗ ' + out.error : '✓ 量測完成，結果已讀取');
    stage('restore');
    io.log('── 4/4 燒回原韌體 ──');
    out.restore = await midRestoreFirmware(io, deps, cfg);
  }
  return out;
}
