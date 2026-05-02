/**
 * Igual a johnny-five-bridge.js + automacao de teclado (nut.js).
 *
 * Ao sair da cadeira (estado AWAY: LED verde apagado, LED amarelo aceso — alerta “vermelho”
 * no sentido de alarme), envia Ctrl+Shift+I via @nut-tree-fork/nut-js.
 *
 * Depois do Ctrl+Shift+I: clique no centro; espera NUT_AFTER_CENTER_BEFORE_TAB_MS (min. 2s); Tab; Tab; Enter; Ctrl+Shift+P.
 *
 * Referencia “home screen”: por padrao envia Win+D antes do atalho. Desligar: NUT_FOCUS_DESKTOP=0
 * Cooldown: NUT_COOLDOWN_MS (minimo 10000). Apos Ctrl+Shift+I: NUT_AFTER_HOTKEY_MS.
 * Apos clique: NUT_AFTER_CENTER_CLICK_MS; pausa 2s NUT_AFTER_CENTER_BEFORE_TAB_MS; NUT_TAB_ENTER_GAP_MS entre Tab/Tab e Tab/Enter; NUT_AFTER_TAB_ENTER_MS.
 *
 * Firmware: FirmataExpress (115200 baud), Ultrasonic. Protocolo SONAR_CONFIG / SONAR_DATA.
 *
 * Sonar (ajuste pelos logs):
 *   FAR_READING_CM — SEATED: leituras >= valor contam como sair (FAR_LEAVE); AWAY: ignoradas.
 *   BASELINE_INIT_MAX_CM — so inicia baseline com dist <= isto (ex.: 88).
 *   BASELINE_SNAP_* — recalibra baseline “longe” quando leitura cai perto da cadeira.
 *   DELTA_THRESHOLD_UP / DOWN / CONFIRM_COUNT — sensibilidade SEATED<->AWAY.
 *   MAX_DISTANCE_CM — rejeita leituras invalidas como timeout.
 *
 * Uso:
 *   node arduino_hcsr04/johnny-five-bridge-nut.js
 *   $env:SERIAL_PORT="COM3"; node arduino_hcsr04/johnny-five-bridge-nut.js
 */

"use strict";

const { SerialPort } = require("serialport");
// firmata-io exporta um binder: (Transport) => classe Firmata
const Firmata = require("firmata-io")(SerialPort);
const five = require("johnny-five");
const { keyboard, Key, sleep, screen, mouse } = require("@nut-tree-fork/nut-js");
const { Point } = require("@nut-tree-fork/shared");

// FirmataExpress (PyMata) — alinhar com private_constants do pymata-express
const START_SYSEX = 0xf0;
const END_SYSEX = 0xf7;
const SONAR_CONFIG = 0x62;
const SONAR_DATA = 0x63;
const PIN_MODE_SONAR = 0x0c;

const TRIG_PIN = Number(process.env.TRIG_PIN || 11);
const ECHO_PIN = Number(process.env.ECHO_PIN || 10);
const LED_YELLOW_PIN = 8;
const LED_GREEN_PIN = 9;

const SONAR_TIMEOUT_US = Number(process.env.SONAR_TIMEOUT_US || 80000);
const MAX_DISTANCE_CM = Number(process.env.MAX_DISTANCE_CM || 400);
const SAMPLE_MS = 100;
const READ_SAMPLES = 3;
const MAX_TIMEOUT_STREAK_LOG = 5;

/**
 * Leituras >= este valor: em SEATED contam como “saiu da zona” (LED amarelo);
 * em AWAY ignoramos (evita voltar SEATED por eco perdido tipo 258cm).
 */
const FAR_READING_CM = Number(process.env.FAR_READING_CM || 200);
/** Se baseline ficou “longe” e a distancia cai para faixa de cadeira, recalibra */
const BASELINE_SNAP_MAX_CM = Number(process.env.BASELINE_SNAP_MAX_CM || 160);
const BASELINE_SNAP_NEAR_CM = Number(process.env.BASELINE_SNAP_NEAR_CM || 55);
/** Primeira baseline so com leitura <= isto (evita travar em ~109cm dos logs) */
const BASELINE_INIT_MAX_CM = Number(process.env.BASELINE_INIT_MAX_CM || 95);

const LED_ACTIVE_LOW = process.env.LED_ACTIVE_LOW === "1";

const DELTA_THRESHOLD_UP = Number(process.env.DELTA_THRESHOLD_UP || 38);
const DELTA_THRESHOLD_DOWN = Number(process.env.DELTA_THRESHOLD_DOWN || 12);
const ALPHA_BASELINE = 0.08;
const CONFIRM_COUNT = Number(process.env.CONFIRM_COUNT || 4);

/** Win+D antes do atalho (referencia desktop / “home”). Desligue com NUT_FOCUS_DESKTOP=0 */
const NUT_FOCUS_DESKTOP = process.env.NUT_FOCUS_DESKTOP !== "0";
const NUT_AFTER_DESKTOP_MS = Number(process.env.NUT_AFTER_DESKTOP_MS || 180);
/** Espera apos AWAY antes do nut.js; minimo 10s */
const NUT_COOLDOWN_MS = Math.max(
  10000,
  Number(process.env.NUT_COOLDOWN_MS || 10000)
);

/** Apos Ctrl+Shift+I, antes do clique no centro */
const NUT_AFTER_HOTKEY_MS = Number(process.env.NUT_AFTER_HOTKEY_MS || 500);
/** Apos clique no centro (estabilizar), antes da pausa longa */
const NUT_AFTER_CENTER_CLICK_MS = Number(
  process.env.NUT_AFTER_CENTER_CLICK_MS || 150
);
/** Pausa minima apos clique no centro, antes de Tab+Enter (minimo 2000 ms) */
const NUT_AFTER_CENTER_BEFORE_TAB_MS = Math.max(
  2000,
  Number(process.env.NUT_AFTER_CENTER_BEFORE_TAB_MS || 2000)
);
/** Entre Tab-Tab e entre ultimo Tab e Enter */
const NUT_TAB_ENTER_GAP_MS = Number(process.env.NUT_TAB_ENTER_GAP_MS || 120);
/** Apos Enter, antes de Ctrl+Shift+P */
const NUT_AFTER_TAB_ENTER_MS = Number(process.env.NUT_AFTER_TAB_ENTER_MS || 150);

const STATE_SEATED = "SEATED";
const STATE_AWAY = "AWAY";

const rport = /usb|acm|^com/i;

let state = STATE_SEATED;
let hasBaseline = false;
let baseline = 0;
let upStreak = 0;
let downStreak = 0;
let timeoutStreak = 0;
const sampleBuffer = [];
let lastProcessMs = 0;

const sysexRx = [];

/** Incrementa a cada SEATED->AWAY para cancelar tarefas nut.js sobrepostas */
let nutAwayRunId = 0;

async function centerScreenClickAndEnter(runId) {
  if (runId !== nutAwayRunId || state !== STATE_AWAY) return;
  const w = await screen.width();
  const h = await screen.height();
  const cx = Math.floor(w / 2);
  const cy = Math.floor(h / 2);
  await mouse.setPosition(new Point(cx, cy));
  await mouse.leftClick();
  console.log(`NUT:clique centro da tela (${cx},${cy}) ${w}x${h}`);
  if (NUT_AFTER_CENTER_CLICK_MS > 0) await sleep(NUT_AFTER_CENTER_CLICK_MS);
  if (runId !== nutAwayRunId || state !== STATE_AWAY) return;

  console.log(`NUT:pausa ${NUT_AFTER_CENTER_BEFORE_TAB_MS}ms antes Tab Tab Enter`);
  await sleep(NUT_AFTER_CENTER_BEFORE_TAB_MS);
  if (runId !== nutAwayRunId || state !== STATE_AWAY) return;

  await keyboard.type(Key.Tab);
  console.log("NUT:Tab (1/2)");
  if (NUT_TAB_ENTER_GAP_MS > 0) await sleep(NUT_TAB_ENTER_GAP_MS);
  if (runId !== nutAwayRunId || state !== STATE_AWAY) return;

  await keyboard.type(Key.Tab);
  console.log("NUT:Tab (2/2)");
  if (NUT_TAB_ENTER_GAP_MS > 0) await sleep(NUT_TAB_ENTER_GAP_MS);
  if (runId !== nutAwayRunId || state !== STATE_AWAY) return;

  await keyboard.type(Key.Enter);
  console.log("NUT:Enter");
  if (NUT_AFTER_TAB_ENTER_MS > 0) await sleep(NUT_AFTER_TAB_ENTER_MS);
  if (runId !== nutAwayRunId || state !== STATE_AWAY) return;

  await keyboard.type(Key.LeftControl, Key.LeftShift, Key.P);
  console.log("NUT:Ctrl+Shift+P");
}

function writeLed(board, pin, on) {
  const high = LED_ACTIVE_LOW ? !on : on;
  board.io.digitalWrite(pin, high ? board.io.HIGH : board.io.LOW);
}

function applyStateLeds(board) {
  if (state === STATE_SEATED) {
    writeLed(board, LED_GREEN_PIN, true);
    writeLed(board, LED_YELLOW_PIN, false);
  } else {
    writeLed(board, LED_GREEN_PIN, false);
    writeLed(board, LED_YELLOW_PIN, true);
  }
}

async function runNutAwayHotkey(runId) {
  await sleep(NUT_COOLDOWN_MS);
  if (runId !== nutAwayRunId) {
    console.log("NUT:cancelado (ciclo AWAY mais recente)");
    return;
  }
  if (state !== STATE_AWAY) {
    console.log("NUT:cancelado (voltou a sentar antes do cooldown)");
    return;
  }
  if (NUT_FOCUS_DESKTOP) {
    await keyboard.type(Key.LeftSuper, Key.D);
    if (NUT_AFTER_DESKTOP_MS > 0) await sleep(NUT_AFTER_DESKTOP_MS);
  }
  await keyboard.type(Key.LeftControl, Key.LeftShift, Key.I);
  console.log("NUT:Ctrl+Shift+I");
  if (NUT_AFTER_HOTKEY_MS > 0) await sleep(NUT_AFTER_HOTKEY_MS);
  await centerScreenClickAndEnter(runId);
}

function setState(board, next) {
  if (state === next) return;
  const prev = state;
  state = next;
  applyStateLeds(board);
  console.log(`STATE:${state}`);
  if (next === STATE_AWAY && prev === STATE_SEATED) {
    const runId = ++nutAwayRunId;
    console.log(`NUT:cooldown ${NUT_COOLDOWN_MS}ms antes do atalho`);
    runNutAwayHotkey(runId).catch((err) => {
      console.error("NUT_ERROR:", err && err.message ? err.message : err);
    });
  }
}

function averageSamples() {
  if (sampleBuffer.length === 0) return null;
  const sum = sampleBuffer.reduce((a, b) => a + b, 0);
  return sum / sampleBuffer.length;
}

function pushSample(cm) {
  sampleBuffer.push(cm);
  while (sampleBuffer.length > READ_SAMPLES) sampleBuffer.shift();
}

function processDistance(distanceCm) {
  if (!Number.isFinite(distanceCm) || distanceCm <= 0 || distanceCm > MAX_DISTANCE_CM) {
    if (timeoutStreak < 255) timeoutStreak++;
    if (timeoutStreak <= MAX_TIMEOUT_STREAK_LOG) {
      console.log(`WARN:TIMEOUT streak=${timeoutStreak}`);
    }
    return;
  }
  timeoutStreak = 0;

  if (!hasBaseline) {
    if (distanceCm >= FAR_READING_CM) {
      console.log(
        `BASELINE_WAIT_FAR dist=${distanceCm.toFixed(1)} (>=${FAR_READING_CM}, aguarda leitura perto)`
      );
      return;
    }
    if (distanceCm > BASELINE_INIT_MAX_CM) {
      console.log(
        `BASELINE_WAIT dist=${distanceCm.toFixed(1)} (init precisa <=${BASELINE_INIT_MAX_CM})`
      );
      return;
    }
    baseline = distanceCm;
    hasBaseline = true;
    console.log(`BASELINE_INIT:${baseline.toFixed(1)}`);
    return;
  }

  if (distanceCm >= FAR_READING_CM) {
    if (state === STATE_SEATED) {
      upStreak += 1;
      if (upStreak >= CONFIRM_COUNT) {
        upStreak = 0;
        setState(boardRef, STATE_AWAY);
      }
      console.log(
        `DATA state=${state} dist=${distanceCm.toFixed(1)}cm FAR_LEAVE up=${upStreak} (>=${FAR_READING_CM})`
      );
      return;
    }
    console.log(
      `DATA state=${state} dist=${distanceCm.toFixed(1)}cm SKIP_FAR (>=${FAR_READING_CM})`
    );
    return;
  }

  if (
    state === STATE_SEATED &&
    baseline > BASELINE_SNAP_MAX_CM &&
    distanceCm <= BASELINE_SNAP_NEAR_CM
  ) {
    baseline = distanceCm;
    upStreak = 0;
    console.log(`BASELINE_SNAP_NEAR:${baseline.toFixed(1)}`);
  }

  let delta = distanceCm - baseline;
  const absDelta = Math.abs(delta);
  if (absDelta < DELTA_THRESHOLD_DOWN) {
    baseline += ALPHA_BASELINE * (distanceCm - baseline);
    delta = distanceCm - baseline;
  }

  const absForState = Math.abs(delta);
  if (state === STATE_SEATED) {
    // Usa |delta|: ao levantar a distancia pode aumentar OU diminuir conforme o angulo do HC-SR04.
    upStreak = absForState >= DELTA_THRESHOLD_UP ? upStreak + 1 : 0;
    if (upStreak >= CONFIRM_COUNT) {
      upStreak = 0;
      setState(boardRef, STATE_AWAY);
    }
  } else {
    downStreak = absForState <= DELTA_THRESHOLD_DOWN ? downStreak + 1 : 0;
    if (downStreak >= CONFIRM_COUNT) {
      downStreak = 0;
      setState(boardRef, STATE_SEATED);
    }
  }

  console.log(
    `DATA state=${state} dist=${distanceCm.toFixed(1)}cm baseline=${baseline.toFixed(1)}cm delta=${delta.toFixed(1)} up=${upStreak} down=${downStreak}`
  );
}

/** Extrai mensagens sysex completas; processa SONAR_DATA (FirmataExpress). */
function feedSysexParser(chunk, onSonarCm) {
  if (!chunk || chunk.length === 0) return;
  for (let i = 0; i < chunk.length; i++) {
    sysexRx.push(chunk[i]);
  }
  while (true) {
    let start = sysexRx.indexOf(START_SYSEX);
    while (start > 0) {
      sysexRx.splice(0, start);
      start = sysexRx.indexOf(START_SYSEX);
    }
    if (start === -1) {
      if (sysexRx.length > 512) sysexRx.splice(0, sysexRx.length - 256);
      return;
    }
    const end = sysexRx.indexOf(END_SYSEX, start + 1);
    if (end === -1) return;
    const msg = sysexRx.splice(0, end + 1);
    if (msg.length >= 6 && msg[1] === SONAR_DATA) {
      const pin = msg[2];
      const cm = msg[3] | (msg[4] << 7);
      onSonarCm(pin, cm);
    }
  }
}

function sendSonarConfig(transport) {
  const tL = SONAR_TIMEOUT_US & 0x7f;
  const tM = (SONAR_TIMEOUT_US >> 7) & 0x7f;
  const buf = Buffer.from([
    START_SYSEX,
    SONAR_CONFIG,
    TRIG_PIN & 0x7f,
    ECHO_PIN & 0x7f,
    tL,
    tM,
    END_SYSEX,
  ]);
  transport.write(buf);
}

let boardRef = null;

async function resolveSerialPath() {
  let path = process.env.SERIAL_PORT;
  if (path) return path;
  const ports = await SerialPort.list();
  const hit = ports.find((p) => rport.test(p.path));
  if (!hit) {
    throw new Error(
      "Nenhuma porta USB/serial encontrada. Defina SERIAL_PORT (ex.: COM3)."
    );
  }
  return hit.path;
}

async function main() {
  const path = await resolveSerialPath();
  const baudRate = Number(process.env.FIRMATA_BAUD || 115200);
  const port = new SerialPort({ path, baudRate });

  const io = new Firmata(port, (err) => {
    if (err) {
      console.error(err);
      process.exit(1);
    }
  });
  io.port = path;

  boardRef = new five.Board({ io, repl: false });

  port.on("data", (chunk) => {
    feedSysexParser(chunk, (pin, cm) => {
      if (pin !== TRIG_PIN) return;
      pushSample(cm);
      const avg = averageSamples();
      if (avg == null) return;
      const now = Date.now();
      if (now - lastProcessMs < SAMPLE_MS) return;
      lastProcessMs = now;
      processDistance(avg);
    });
  });

  boardRef.on("ready", () => {
    const transport = boardRef.io.transport;
    if (!transport || typeof transport.write !== "function") {
      console.error("Transport serial nao disponivel em board.io.transport.");
      process.exit(1);
    }

    boardRef.io.pinMode(TRIG_PIN, PIN_MODE_SONAR);
    boardRef.io.pinMode(ECHO_PIN, PIN_MODE_SONAR);
    sendSonarConfig(transport);

    boardRef.pinMode(LED_YELLOW_PIN, boardRef.io.MODES.OUTPUT);
    boardRef.pinMode(LED_GREEN_PIN, boardRef.io.MODES.OUTPUT);

    state = STATE_SEATED;
    applyStateLeds(boardRef);
    writeLed(boardRef, LED_GREEN_PIN, true);
    writeLed(boardRef, LED_YELLOW_PIN, true);
    setTimeout(() => applyStateLeds(boardRef), 250);

    console.log("BOOT:READY");
    console.log(
      `PINS trig=${TRIG_PIN} echo=${ECHO_PIN} ledYellow=${LED_YELLOW_PIN} ledGreen=${LED_GREEN_PIN} baud=${baudRate} path=${path}`
    );
    console.log("Firmware: FirmataExpress + Ultrasonic (SONAR_CONFIG / SONAR_DATA).");
  });

  boardRef.on("error", (e) => {
    console.error(e && e.message ? e.message : e);
  });
}

main().catch((e) => {
  console.error(e && e.message ? e.message : e);
  process.exit(1);
});
