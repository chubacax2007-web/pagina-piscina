lucide.createIcons();

let activeAthlete = "";
let currentUser = null;
let authMode = "welcome";
let allAthletes = [];
let allSessions = [];
let selectedSession = null;

let progressChartInstance = null;
let forceChartInstance = null;
let angleChartInstance = null;

let poolSessionState = { active: false };
let ascendingTimerInterval = null;
let pendingSessionPayload = null;
let isPollingSmartwatch = false;
let batteryAlertShown = false;

const LIVE_POINTS = 20; // ~2 segundos de historial en vivo (20 x 100ms)
let liveForceLeftBuffer = Array(LIVE_POINTS).fill(0);
let liveForceRightBuffer = Array(LIVE_POINTS).fill(0);
let liveArmBuffer = Array(LIVE_POINTS).fill(0);
let liveWristBuffer = Array(LIVE_POINTS).fill(0);

const SWIMMER_MASS_KG = 70; // Masa de referencia del nadador (kg)
const BODY_EXTENSION_M = 1.8; // Extensión corporal al despegar los pies de la pared (m)
const HYDRO_DRAG_K = 18.0; // Coeficiente de arrastre hidrodinámico en flecha (kg/m)
const DEFAULT_SWIM_SPEED_MS = 1.25; // Velocidad de nado referencial mientras el tramo está en curso

const STROKE_SEGMENTS_STORAGE_KEY = "sw_stroke_segments_by_session";
const POOL_LENGTH_STORAGE_KEY = "sw_pool_length_m";
const STROKE_STYLE_STORAGE_KEY = "sw_stroke_style";
const ALLOWED_POOL_LENGTHS = [25, 50, 100];

// Parámetros biomecánicos referenciales por estilo de natación
// glideM: deslizamiento base de respaldo si no hubo empuje registrado en plataforma
// pulloutBonusM: ajuste subacuático adicional por técnica de salida (ej. filipina en pecho)
// strokesPerCycle: 2 para estilos alternos (1 ciclo del reloj = izq + der), 1 para simultáneos
const STYLE_BIOMECHANICS_CONFIG = {
  Libre:     { label: "Libre (Crol)",  glideM: 5.0, pulloutBonusM: 0.0, strokesPerCycle: 2, unitCycle: "m/ciclo", unitSingle: "m/braz", refRange: "1.80 - 2.40 m/ciclo" },
  Espalda:   { label: "Espalda",       glideM: 6.0, pulloutBonusM: 0.4, strokesPerCycle: 2, unitCycle: "m/ciclo", unitSingle: "m/braz", refRange: "1.70 - 2.30 m/ciclo" },
  Pecho:     { label: "Pecho (Braza)", glideM: 6.5, pulloutBonusM: 1.0, strokesPerCycle: 1, unitCycle: "m/braz",  unitSingle: "m/braz", refRange: "1.40 - 2.10 m/braz" },
  Mariposa:  { label: "Mariposa",      glideM: 6.0, pulloutBonusM: 0.4, strokesPerCycle: 1, unitCycle: "m/braz",  unitSingle: "m/braz", refRange: "1.50 - 2.10 m/braz" },
  Combinado: { label: "Combinado",     glideM: 5.5, pulloutBonusM: 0.2, strokesPerCycle: 2, unitCycle: "m/ciclo", unitSingle: "m/braz", refRange: "1.60 - 2.20 m/ciclo" }
};

function normalizeSwimmingStyle(rawStyle) {
  const s = String(rawStyle || "").toLowerCase();
  if (s.includes("espalda") || s.includes("back")) return "Espalda";
  if (s.includes("pecho") || s.includes("braza") || s.includes("breast")) return "Pecho";
  if (s.includes("mariposa") || s.includes("butter") || s.includes("fly")) return "Mariposa";
  if (s.includes("combinado") || s.includes("medley") || s.includes("estilos")) return "Combinado";
  return "Libre";
}

function getStyleConfig(styleRaw = selectedStrokeStyle) {
  const key = normalizeSwimmingStyle(styleRaw);
  return { key, ...STYLE_BIOMECHANICS_CONFIG[key] };
}

function calcTakeoffSpeed(forceN, contactSec) {
  if (!forceN || !contactSec || forceN <= 0 || contactSec <= 0) return 0;
  return (0.5 * forceN * contactSec) / SWIMMER_MASS_KG;
}

// Calcula el deslizamiento subacuático dinámico usando la fuerza real de la plataforma
function calcDynamicGlideDistance(pushForceN, pushContactSec, swimSpeedMs, poolLengthM = selectedPoolLengthM, styleRaw = selectedStrokeStyle) {
  const cfg = getStyleConfig(styleRaw);
  const poolM = Number(poolLengthM) || 25;
  const maxAllowedGlide = Math.min(8.5, Math.max(2.0, poolM - 4.0));

  const forceN = Number(pushForceN || 0);
  const contactSec = Number(pushContactSec || 0);

  if (forceN >= 50 && contactSec > 0.02) {
    const exitSpeedMs = calcTakeoffSpeed(forceN, contactSec);
    if (exitSpeedMs >= 0.5) {
      const refSwimSpeed = (swimSpeedMs && swimSpeedMs >= 0.45 && swimSpeedMs <= 2.5)
        ? swimSpeedMs
        : DEFAULT_SWIM_SPEED_MS;
      const ratio = Math.max(1.0, exitSpeedMs / refSwimSpeed);
      const rawGlide = BODY_EXTENSION_M + (SWIMMER_MASS_KG / HYDRO_DRAG_K) * Math.log(ratio) + cfg.pulloutBonusM;
      const glideM = Math.max(2.0, Math.min(maxAllowedGlide, rawGlide));
      return { glideM, isDynamic: true, exitSpeedMs, pushForceN: forceN, pushContactSec: contactSec };
    }
  }

  return {
    glideM: Math.min(maxAllowedGlide, cfg.glideM),
    isDynamic: false,
    exitSpeedMs: 0,
    pushForceN: forceN,
    pushContactSec: contactSec
  };
}

function calcSegmentStrokeLength(seg, poolLengthM = selectedPoolLengthM, styleRaw = selectedStrokeStyle) {
  const cfg = getStyleConfig(styleRaw);
  const poolM = Number(poolLengthM) || 25;
  const cyclesCount = Array.isArray(seg && seg.strokes) ? seg.strokes.length : 0;

  let swimSpeedMs = DEFAULT_SWIM_SPEED_MS;
  if (seg && seg.startedAt && seg.endedAt && (seg.endedAt - seg.startedAt) >= 4000) {
    swimSpeedMs = poolM / ((seg.endedAt - seg.startedAt) / 1000);
  }

  const glideInfo = calcDynamicGlideDistance(
    seg ? seg.pushForceN : 0,
    seg ? seg.pushContactSec : 0,
    swimSpeedMs,
    poolM,
    styleRaw
  );

  const effectiveDistM = Math.max(1, poolM - glideInfo.glideM);
  const perCycleM = cyclesCount > 0 ? (effectiveDistM / cyclesCount) : 0;
  const perSingleStrokeM = perCycleM / cfg.strokesPerCycle;

  return {
    poolM,
    effectiveDistM,
    glideM: glideInfo.glideM,
    isDynamic: glideInfo.isDynamic,
    exitSpeedMs: glideInfo.exitSpeedMs,
    pushForceN: glideInfo.pushForceN,
    pushContactSec: glideInfo.pushContactSec,
    perCycleM,
    perSingleStrokeM,
    strokesPerCycle: cfg.strokesPerCycle,
    unitCycle: cfg.unitCycle,
    unitSingle: cfg.unitSingle,
    refRange: cfg.refRange,
    styleKey: cfg.key,
    styleLabel: cfg.label
  };
}

function computeAggregateStrokeLength(segments, poolLengthM = selectedPoolLengthM, styleRaw = selectedStrokeStyle) {
  const cfg = getStyleConfig(styleRaw);
  const poolM = Number(poolLengthM) || 25;
  const validSegs = (segments || []).filter(s => Array.isArray(s.strokes) && s.strokes.length > 0);

  if (validSegs.length === 0) {
    const activeSeg = segments && segments.length > 0 ? segments[segments.length - 1] : null;
    const baseSl = calcSegmentStrokeLength(activeSeg, poolM, styleRaw);
    return {
      ...baseSl,
      perCycleM: 0,
      perSingleStrokeM: 0,
      dynamicLegs: 0,
      totalLegs: 0
    };
  }

  let totalEffectiveM = 0;
  let totalGlideM = 0;
  let totalCycles = 0;
  let dynamicLegs = 0;

  validSegs.forEach(seg => {
    const segSl = calcSegmentStrokeLength(seg, poolM, styleRaw);
    totalEffectiveM += segSl.effectiveDistM;
    totalGlideM += segSl.glideM;
    totalCycles += seg.strokes.length;
    if (segSl.isDynamic) dynamicLegs++;
  });

  const avgGlideM = totalGlideM / validSegs.length;
  const avgEffectiveDistM = totalEffectiveM / validSegs.length;
  const perCycleM = totalCycles > 0 ? (totalEffectiveM / totalCycles) : 0;
  const perSingleStrokeM = perCycleM / cfg.strokesPerCycle;

  return {
    poolM,
    effectiveDistM: avgEffectiveDistM,
    glideM: avgGlideM,
    isDynamic: dynamicLegs > 0,
    dynamicLegs,
    totalLegs: validSegs.length,
    perCycleM,
    perSingleStrokeM,
    strokesPerCycle: cfg.strokesPerCycle,
    unitCycle: cfg.unitCycle,
    unitSingle: cfg.unitSingle,
    refRange: cfg.refRange,
    styleKey: cfg.key,
    styleLabel: cfg.label
  };
}

let selectedPoolLengthM = (() => {
  const saved = Number(localStorage.getItem(POOL_LENGTH_STORAGE_KEY));
  return ALLOWED_POOL_LENGTHS.includes(saved) ? saved : 25;
})();

let selectedStrokeStyle = normalizeSwimmingStyle(localStorage.getItem(STROKE_STYLE_STORAGE_KEY) || "Libre");
let lastSyncedSessionStyle = "";

// Umbrales del detector de brazadas (adaptado también a brazadas cortas <= 60°)
const STROKE_MIN_AMP_DEG = 35;    // Recorrido mínimo por sentido para validar una brazada corta (35° - 60°+)
const STROKE_REVERSAL_DEG = 12;   // Cambio mínimo en sentido contrario para confirmar retorno
const STROKE_NOISE_DELTA_DEG = 3; // Ruido mínimo ignorado entre lecturas
const STROKE_FEINT_DEG = 10;      // Amague inicial pequeño antes de arrancar

function syncPoolLengthUi() {
  const selectEl = document.getElementById("pool-length-select");
  if (selectEl) selectEl.value = String(selectedPoolLengthM);

  const pad2LabelEl = document.getElementById("pad2-pool-length-label");
  if (pad2LabelEl) pad2LabelEl.textContent = `${selectedPoolLengthM} m`;
}

function syncStrokeStyleUi() {
  const styleSelectEl = document.getElementById("stroke-style-select");
  if (styleSelectEl) styleSelectEl.value = selectedStrokeStyle;
}

function changePoolLength(value) {
  const parsed = Number(value);
  if (!ALLOWED_POOL_LENGTHS.includes(parsed)) return;
  selectedPoolLengthM = parsed;
  localStorage.setItem(POOL_LENGTH_STORAGE_KEY, String(selectedPoolLengthM));
  syncPoolLengthUi();
  updatePoolSessionUi();
  renderStrokeHistory();
}

function changeStrokeStyle(value) {
  selectedStrokeStyle = normalizeSwimmingStyle(value);
  localStorage.setItem(STROKE_STYLE_STORAGE_KEY, selectedStrokeStyle);
  syncStrokeStyleUi();
  renderStrokeHistory();
}

// =========================================================================
// DETECTOR AUTOMÁTICO DE BRAZADAS PUNTO A PUNTO (A -> B y B -> A)
// Dual: Giro completo 360° (con interpolación) + Oscilación corta (35° - 60°+)
// =========================================================================
let strokeSegments = [
  { number: 1, route: "A → B", strokes: [], active: true, startedAt: Date.now(), endedAt: null, pushForceN: 0, pushContactSec: 0 }
];

let prevRawAngle = null;
let lastAngleChangeMs = 0;
let lastMotionMs = 0;
let lastDelta = 0;

let unwrappedAngle = 0;
let inMotion = false;
let cycleStartMs = 0;
let rotAccum = 0;

let oscStage = "IDLE"; // "IDLE" | "OUTBOUND" | "RETURN"
let oscDir = 0;        // +1 o -1
let oscStartDeg = 0;
let oscPeakDeg = 0;
let oscReturnDeg = 0;
let oscReturnMs = 0;

let padStateInitialized = false;
let prevPad1Live = false;
let prevPad2Live = false;
let lastSeenPad1Time = "";
let lastSeenPad2Time = "";
let lastPadSwitchMs = 0;
let latestPad1Push = { forceN: 0, contactSec: 0 };
let latestPad2Push = { forceN: 0, contactSec: 0 };

let prevSessionPadBCount = 0;
let prevSessionLaps = 0;

function shortestAngleDelta(prevDeg, currDeg) {
  return ((currDeg - prevDeg + 540) % 360) - 180;
}

function resetStrokeDetectorState() {
  inMotion = false;
  cycleStartMs = 0;
  rotAccum = 0;
  lastDelta = 0;
  oscStage = "IDLE";
  oscDir = 0;
  oscStartDeg = unwrappedAngle;
  oscPeakDeg = unwrappedAngle;
  oscReturnDeg = unwrappedAngle;
  oscReturnMs = 0;
}

function recordDetectedStroke(durationSec) {
  if (durationSec >= 0.40 && durationSec <= 5.50) {
    const current = getActiveStrokeSegment();
    current.strokes.push(Number(durationSec.toFixed(2)));
    renderStrokeHistory();
  }
}

function loadStoredStrokeSegmentsMap() {
  try {
    return JSON.parse(localStorage.getItem(STROKE_SEGMENTS_STORAGE_KEY) || "{}");
  } catch (e) {
    return {};
  }
}

function saveStrokeSegmentsForSession(sessionId, segments, poolLengthM = selectedPoolLengthM, styleKey = selectedStrokeStyle) {
  if (!sessionId || !Array.isArray(segments)) return;
  try {
    const map = loadStoredStrokeSegmentsMap();
    map[sessionId] = {
      pool_length_m: poolLengthM,
      style: normalizeSwimmingStyle(styleKey),
      segments: segments.map(seg => ({
        number: seg.number,
        route: seg.route,
        strokes: [...seg.strokes],
        active: false,
        startedAt: seg.startedAt,
        endedAt: seg.endedAt || Date.now(),
        pushForceN: Number(seg.pushForceN || 0),
        pushContactSec: Number(seg.pushContactSec || 0)
      }))
    };
    localStorage.setItem(STROKE_SEGMENTS_STORAGE_KEY, JSON.stringify(map));
  } catch (e) {
    console.warn("[saveStrokeSegmentsForSession]", e);
  }
}

function getStrokeExportData(targetSession) {
  const fallbackStyle = normalizeSwimmingStyle((targetSession && targetSession.style) || selectedStrokeStyle);

  if (targetSession && Array.isArray(targetSession.stroke_segments) && targetSession.stroke_segments.length > 0) {
    return {
      poolLengthM: Number(targetSession.pool_length_m) || selectedPoolLengthM,
      styleKey: fallbackStyle,
      segments: targetSession.stroke_segments
    };
  }
  if (targetSession && targetSession.id) {
    const map = loadStoredStrokeSegmentsMap();
    const stored = map[targetSession.id];
    if (Array.isArray(stored) && stored.length > 0) {
      return { poolLengthM: selectedPoolLengthM, styleKey: fallbackStyle, segments: stored };
    }
    if (stored && Array.isArray(stored.segments) && stored.segments.length > 0) {
      return {
        poolLengthM: Number(stored.pool_length_m) || selectedPoolLengthM,
        styleKey: normalizeSwimmingStyle(stored.style || fallbackStyle),
        segments: stored.segments
      };
    }
  }
  const hasLiveStrokes = strokeSegments.some(seg => Array.isArray(seg.strokes) && seg.strokes.length > 0);
  return {
    poolLengthM: selectedPoolLengthM,
    styleKey: hasLiveStrokes ? selectedStrokeStyle : fallbackStyle,
    segments: hasLiveStrokes ? strokeSegments : []
  };
}

function getActiveStrokeSegment() {
  if (strokeSegments.length === 0) {
    strokeSegments.push({ number: 1, route: "A → B", strokes: [], active: true, startedAt: Date.now(), endedAt: null, pushForceN: 0, pushContactSec: 0 });
  }
  return strokeSegments[strokeSegments.length - 1];
}

function advanceStrokeSegment(targetNextRoute, pushForceN = 0, pushContactSec = 0) {
  const now = Date.now();
  const current = getActiveStrokeSegment();
  current.active = false;
  current.endedAt = now;

  strokeSegments.push({
    number: strokeSegments.length + 1,
    route: targetNextRoute,
    strokes: [],
    active: true,
    startedAt: now,
    endedAt: null,
    pushForceN: Number(pushForceN || 0),
    pushContactSec: Number(pushContactSec || 0)
  });

  // Reinicia el detector para que el viraje en pared no cuente como brazada
  resetStrokeDetectorState();
  renderStrokeHistory();
}

function attachPushForceToActiveSegment(platform, forceN, contactSec) {
  const f = Number(forceN || 0);
  const t = Number(contactSec || 0);
  if (f <= 0 || t <= 0) return;

  const current = getActiveStrokeSegment();
  const matchesRoute = (platform === "A" && current.route === "A → B") ||
                       (platform === "B" && current.route === "B → A");
  const isFreshTakeoff = current.strokes.length === 0 || (Date.now() - current.startedAt) <= 4500;

  if (matchesRoute && isFreshTakeoff) {
    if (f > current.pushForceN || t > current.pushContactSec) {
      current.pushForceN = Math.max(current.pushForceN || 0, f);
      current.pushContactSec = Math.max(current.pushContactSec || 0, t);
      renderStrokeHistory();
    }
  }
}

function handlePlatformTouchForStrokes(platform, pushForceN = 0, pushContactSec = 0) {
  const now = Date.now();
  const refPush = platform === "A" ? latestPad1Push : latestPad2Push;
  const f = Number(pushForceN || refPush.forceN || 0);
  const t = Number(pushContactSec || refPush.contactSec || 0);

  if (now - lastPadSwitchMs < 2500) {
    // Si es la actualización final del mismo toque (al despegar), guarda su fuerza pico real
    attachPushForceToActiveSegment(platform, f, t);
    return;
  }

  const current = getActiveStrokeSegment();
  if (platform === "B") {
    if (current.route === "A → B") {
      lastPadSwitchMs = now;
      advanceStrokeSegment("B → A", f, t);
    } else if (current.strokes.length === 0) {
      current.startedAt = now;
      current.pushForceN = f;
      current.pushContactSec = t;
      resetStrokeDetectorState();
      lastPadSwitchMs = now;
      renderStrokeHistory();
    }
  } else if (platform === "A") {
    if (current.route === "B → A") {
      lastPadSwitchMs = now;
      advanceStrokeSegment("A → B", f, t);
    } else if (current.strokes.length === 0) {
      current.startedAt = now;
      current.pushForceN = f;
      current.pushContactSec = t;
      resetStrokeDetectorState();
      lastPadSwitchMs = now;
      renderStrokeHistory();
    }
  }
}

function processStrokeCycleAngle(armCycle360) {
  const now = Date.now();

  if (prevRawAngle === null) {
    prevRawAngle = armCycle360;
    lastAngleChangeMs = now;
    lastMotionMs = now;
    unwrappedAngle = armCycle360;
    resetStrokeDetectorState();
    return;
  }

  let delta = shortestAngleDelta(prevRawAngle, armCycle360);

  // Recupera salto rápido (>180° en 1 paquete) si ya venía girando rápido en el mismo sentido
  if (
    inMotion &&
    Math.abs(rotAccum) >= 120 &&
    Math.abs(lastDelta) >= 60 &&
    Math.abs(delta) >= 110 &&
    Math.sign(delta) !== Math.sign(rotAccum)
  ) {
    delta += Math.sign(rotAccum) * 360;
  }

  // Sin cambio real de ángulo (reposo o mismo paquete repetido): controla pausas
  if (Math.abs(delta) < STROKE_NOISE_DELTA_DEG) {
    if (inMotion) {
      const idleMs = now - lastMotionMs;
      // Si terminó el regreso de una brazada corta/doblada y se detuvo, registra esa última brazada
      if (oscStage === "RETURN" && idleMs >= 550) {
        const returnAmp = Math.abs(oscPeakDeg - oscReturnDeg);
        if (returnAmp >= STROKE_MIN_AMP_DEG && oscReturnMs > cycleStartMs) {
          recordDetectedStroke((oscReturnMs - cycleStartMs) / 1000);
        }
        resetStrokeDetectorState();
      } else if (idleMs >= 1400) {
        // Pausa real: limpia el cronómetro para no sumar tiempo quieto al siguiente giro
        resetStrokeDetectorState();
      }
    }
    return;
  }

  const prevChangeMs = lastAngleChangeMs;
  const dtMs = Math.max(1, now - prevChangeMs);
  prevRawAngle = armCycle360;
  lastAngleChangeMs = now;
  lastMotionMs = now;
  unwrappedAngle += delta;

  if (!inMotion) {
    inMotion = true;
    cycleStartMs = Math.max(now - 150, prevChangeMs);
    rotAccum = 0;
    oscStage = "OUTBOUND";
    oscDir = Math.sign(delta);
    oscStartDeg = unwrappedAngle - delta;
    oscPeakDeg = unwrappedAngle;
    oscReturnDeg = unwrappedAngle;
    oscReturnMs = now;
  }

  const prevRotAccum = rotAccum;
  rotAccum += delta;
  lastDelta = delta;

  // 1) MODO GIRO COMPLETO (360° continuos, ej. giro en su eje o brazada circular)
  if (Math.abs(rotAccum) >= 360) {
    const dirSign = Math.sign(rotAccum);
    const target = dirSign * 360;
    const step = rotAccum - prevRotAccum;
    let frac = step !== 0 ? (target - prevRotAccum) / step : 1;
    frac = Math.max(0, Math.min(1, frac));
    const crossMs = prevChangeMs + frac * dtMs;

    recordDetectedStroke((crossMs - cycleStartMs) / 1000);

    // Conserva el excedente del ángulo y continúa desde el instante exacto del cruce
    rotAccum -= target;
    cycleStartMs = crossMs;
    oscStage = "OUTBOUND";
    oscDir = dirSign;
    oscStartDeg = unwrappedAngle - rotAccum;
    oscPeakDeg = unwrappedAngle;
    oscReturnDeg = unwrappedAngle;
    oscReturnMs = now;
    return;
  }

  // 2) MODO OSCILACIÓN (brazada con codo doblado o estilos cortos <= 60°: ida >= 35° y vuelta >= 35°)
  if (oscStage === "OUTBOUND") {
    if (oscDir > 0) {
      if (unwrappedAngle > oscPeakDeg) {
        oscPeakDeg = unwrappedAngle;
      } else if ((oscPeakDeg - oscStartDeg) >= STROKE_MIN_AMP_DEG && (oscPeakDeg - unwrappedAngle) >= STROKE_REVERSAL_DEG) {
        oscStage = "RETURN";
        oscReturnDeg = unwrappedAngle;
        oscReturnMs = now;
      } else if ((oscPeakDeg - oscStartDeg) < STROKE_MIN_AMP_DEG && unwrappedAngle < (oscStartDeg - STROKE_FEINT_DEG)) {
        oscDir = -1;
        oscStartDeg = oscPeakDeg;
        oscPeakDeg = unwrappedAngle;
        cycleStartMs = Math.max(now - 150, prevChangeMs);
      }
    } else {
      if (unwrappedAngle < oscPeakDeg) {
        oscPeakDeg = unwrappedAngle;
      } else if ((oscStartDeg - oscPeakDeg) >= STROKE_MIN_AMP_DEG && (unwrappedAngle - oscPeakDeg) >= STROKE_REVERSAL_DEG) {
        oscStage = "RETURN";
        oscReturnDeg = unwrappedAngle;
        oscReturnMs = now;
      } else if ((oscStartDeg - oscPeakDeg) < STROKE_MIN_AMP_DEG && unwrappedAngle > (oscStartDeg + STROKE_FEINT_DEG)) {
        oscDir = 1;
        oscStartDeg = oscPeakDeg;
        oscPeakDeg = unwrappedAngle;
        cycleStartMs = Math.max(now - 150, prevChangeMs);
      }
    }
  } else if (oscStage === "RETURN") {
    if (oscDir > 0) {
      if (unwrappedAngle < oscReturnDeg) {
        oscReturnDeg = unwrappedAngle;
        oscReturnMs = now;
      } else if ((oscPeakDeg - oscReturnDeg) >= STROKE_MIN_AMP_DEG && (unwrappedAngle - oscReturnDeg) >= STROKE_REVERSAL_DEG) {
        recordDetectedStroke((oscReturnMs - cycleStartMs) / 1000);
        cycleStartMs = oscReturnMs;
        rotAccum = unwrappedAngle - oscReturnDeg;
        oscStage = "OUTBOUND";
        oscStartDeg = oscReturnDeg;
        oscPeakDeg = unwrappedAngle;
      } else if (unwrappedAngle > oscPeakDeg) {
        oscStage = "OUTBOUND";
        oscPeakDeg = unwrappedAngle;
      }
    } else {
      if (unwrappedAngle > oscReturnDeg) {
        oscReturnDeg = unwrappedAngle;
        oscReturnMs = now;
      } else if ((oscReturnDeg - oscPeakDeg) >= STROKE_MIN_AMP_DEG && (oscReturnDeg - unwrappedAngle) >= STROKE_REVERSAL_DEG) {
        recordDetectedStroke((oscReturnMs - cycleStartMs) / 1000);
        cycleStartMs = oscReturnMs;
        rotAccum = unwrappedAngle - oscReturnDeg;
        oscStage = "OUTBOUND";
        oscStartDeg = oscReturnDeg;
        oscPeakDeg = unwrappedAngle;
      } else if (unwrappedAngle < oscPeakDeg) {
        oscStage = "OUTBOUND";
        oscPeakDeg = unwrappedAngle;
      }
    }
  }
}

function computeRouteStatsFromSegments(segments, routeLabel, poolLengthM = selectedPoolLengthM, styleRaw = selectedStrokeStyle) {
  const segs = segments.filter(s => s.route === routeLabel && Array.isArray(s.strokes) && s.strokes.length > 0);
  const all = segs.flatMap(s => s.strokes);
  const avgStrokesPerLeg = segs.length > 0 ? all.length / segs.length : 0;
  const avgTime = all.length > 0 ? all.reduce((a, b) => a + b, 0) / all.length : 0;
  const spm = avgTime > 0 ? 60 / avgTime : 0;
  const sl = computeAggregateStrokeLength(segs, poolLengthM, styleRaw);
  return {
    count: all.length,
    legs: segs.length,
    avgStrokesPerLeg,
    avgTime,
    spm,
    strokeLengthCycleM: sl.perCycleM,
    strokeLengthSingleM: sl.perSingleStrokeM,
    effectiveDistM: sl.effectiveDistM,
    glideM: sl.glideM,
    isDynamic: sl.isDynamic,
    unitCycle: sl.unitCycle,
    strokesPerCycle: sl.strokesPerCycle
  };
}

function getRealGlobalStrokeSpm() {
  const allStrokes = strokeSegments.flatMap(s => s.strokes);
  if (allStrokes.length === 0) return 0;
  const avgSec = allStrokes.reduce((a, b) => a + b, 0) / allStrokes.length;
  return avgSec > 0 ? 60 / avgSec : 0;
}

function renderStrokeHistory() {
  const activeSeg = getActiveStrokeSegment();
  const allStrokes = strokeSegments.flatMap(s => s.strokes);
  const segsWithStrokes = strokeSegments.filter(s => s.strokes.length > 0);
  const styleCfg = getStyleConfig(selectedStrokeStyle);

  const avgSec = allStrokes.length > 0
    ? allStrokes.reduce((a, b) => a + b, 0) / allStrokes.length
    : 0;
  const freqSpm = avgSec > 0 ? 60 / avgSec : 0;
  const avgPerLeg = segsWithStrokes.length > 0
    ? allStrokes.length / segsWithStrokes.length
    : 0;

  const globalSl = computeAggregateStrokeLength(strokeSegments, selectedPoolLengthM, selectedStrokeStyle);

  const badgeEl = document.getElementById("sw-active-segment-badge");
  const spmEl = document.getElementById("sw-freq-spm");
  const avgEl = document.getElementById("sw-stroke-avg-sec");
  const countEl = document.getElementById("sw-stroke-count");
  const avgLegEl = document.getElementById("sw-stroke-avg-per-leg");
  const slRefEl = document.getElementById("sw-stroke-length-ref");
  const slMetaEl = document.getElementById("sw-stroke-length-meta");
  const slRangeEl = document.getElementById("sw-stroke-length-range");
  const listEl = document.getElementById("sw-stroke-history-list");

  if (badgeEl) {
    badgeEl.textContent = `● Tramo #${activeSeg.number} en curso: ${activeSeg.route} (${selectedPoolLengthM} m • ${styleCfg.label})`;
    badgeEl.className = activeSeg.route === "A → B"
      ? "bg-emerald-100 text-emerald-800 px-2.5 py-0.5 rounded-full text-[11px] font-black"
      : "bg-indigo-100 text-indigo-800 px-2.5 py-0.5 rounded-full text-[11px] font-black";
  }

  if (spmEl) spmEl.textContent = `${freqSpm.toFixed(1)} braz/min`;
  if (avgEl) avgEl.textContent = `${avgSec.toFixed(2)} s`;
  if (countEl) countEl.textContent = `${allStrokes.length}`;
  if (avgLegEl) {
    avgLegEl.textContent = `Prom./tramo: ${avgPerLeg.toFixed(1)} ciclos (${segsWithStrokes.length} tramos)`;
  }

  if (slRefEl) {
    slRefEl.textContent = `${globalSl.perCycleM.toFixed(2)} ${globalSl.unitCycle}`;
  }
  if (slMetaEl) {
    const glideSource = globalSl.isDynamic ? "Dinámico (Fuerza Plat.)" : "Base estilo";
    if (globalSl.strokesPerCycle === 2) {
      slMetaEl.textContent = `Simple: ${globalSl.perSingleStrokeM.toFixed(2)} m/braz | Efec: ${globalSl.effectiveDistM.toFixed(1)} m (-${globalSl.glideM.toFixed(1)} m • ${glideSource})`;
    } else {
      slMetaEl.textContent = `Simultáneo (1:1) | Efec: ${globalSl.effectiveDistM.toFixed(1)} m (-${globalSl.glideM.toFixed(1)} m • ${glideSource})`;
    }
  }
  if (slRangeEl) {
    slRangeEl.textContent = `Ref. ${globalSl.styleLabel}: ${globalSl.refRange}`;
  }

  // Promedios separados A -> B y B -> A
  const ab = computeRouteStatsFromSegments(strokeSegments, "A → B", selectedPoolLengthM, selectedStrokeStyle);
  const ba = computeRouteStatsFromSegments(strokeSegments, "B → A", selectedPoolLengthM, selectedStrokeStyle);

  const abStrokesEl = document.getElementById("sw-ab-strokes-avg");
  const abTimeEl = document.getElementById("sw-ab-time-avg");
  const abSpmEl = document.getElementById("sw-ab-spm");
  const abLenEl = document.getElementById("sw-ab-stroke-len");
  if (abStrokesEl) abStrokesEl.textContent = ab.avgStrokesPerLeg.toFixed(1);
  if (abTimeEl) abTimeEl.textContent = `${ab.avgTime.toFixed(2)} s`;
  if (abSpmEl) abSpmEl.textContent = `${ab.spm.toFixed(1)} braz/min`;
  if (abLenEl) abLenEl.textContent = `${ab.strokeLengthCycleM.toFixed(2)} ${ab.unitCycle}`;

  const baStrokesEl = document.getElementById("sw-ba-strokes-avg");
  const baTimeEl = document.getElementById("sw-ba-time-avg");
  const baSpmEl = document.getElementById("sw-ba-spm");
  const baLenEl = document.getElementById("sw-ba-stroke-len");
  if (baStrokesEl) baStrokesEl.textContent = ba.avgStrokesPerLeg.toFixed(1);
  if (baTimeEl) baTimeEl.textContent = `${ba.avgTime.toFixed(2)} s`;
  if (baSpmEl) baSpmEl.textContent = `${ba.spm.toFixed(1)} braz/min`;
  if (baLenEl) baLenEl.textContent = `${ba.strokeLengthCycleM.toFixed(2)} ${ba.unitCycle}`;

  if (listEl) {
    if (allStrokes.length === 0 && strokeSegments.length <= 1) {
      listEl.innerHTML = '<div class="text-xs text-slate-400 italic">Sin brazadas registradas aún...</div>';
    } else {
      listEl.innerHTML = strokeSegments.map(seg => {
        const segCount = seg.strokes.length;
        const segAvg = segCount > 0 ? seg.strokes.reduce((a, b) => a + b, 0) / segCount : 0;
        const segSpm = segAvg > 0 ? 60 / segAvg : 0;
        const segSl = calcSegmentStrokeLength(seg, selectedPoolLengthM, selectedStrokeStyle);
        const isAB = seg.route === "A → B";
        const borderClass = isAB ? "border-emerald-200 bg-emerald-50/40" : "border-indigo-200 bg-indigo-50/40";
        const pillClass = isAB ? "bg-emerald-100 text-emerald-800" : "bg-indigo-100 text-indigo-800";

        const slLabel = segSl.strokesPerCycle === 2
          ? `${segSl.perCycleM.toFixed(2)} m/ciclo (${segSl.perSingleStrokeM.toFixed(2)} m/braz)`
          : `${segSl.perCycleM.toFixed(2)} m/braz`;

        const glideTag = segSl.isDynamic
          ? `F. salida: ${segSl.pushForceN.toFixed(0)} N → Desliz: ${segSl.glideM.toFixed(1)} m`
          : `Desliz. base: ${segSl.glideM.toFixed(1)} m`;

        const strokesHtml = segCount === 0
          ? '<div class="text-[11px] text-slate-400 italic">Esperando brazadas en este tramo...</div>'
          : `<div class="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 gap-1.5 font-mono text-xs text-slate-700 mt-1.5">
              ${seg.strokes.map((sec, idx) => `<div class="bg-white border border-slate-200 rounded-lg px-2 py-1">- ${idx + 1}: <span class="font-black text-slate-900">${sec.toFixed(2)} s</span></div>`).join("")}
            </div>`;

        return `
          <div class="p-3 rounded-xl border ${borderClass}">
            <div class="flex flex-wrap justify-between items-center gap-2 text-xs">
              <div class="flex items-center gap-2">
                <span class="px-2 py-0.5 rounded-full font-black text-[11px] ${pillClass}">Tramo #${seg.number}: ${seg.route} (${selectedPoolLengthM} m)</span>
                ${seg.active ? '<span class="text-[10px] font-black text-emerald-600 uppercase">● En curso</span>' : '<span class="text-[10px] font-bold text-slate-400 uppercase">Completado</span>'}
                <span class="text-[10px] font-semibold text-slate-500">(${glideTag})</span>
              </div>
              <div class="font-bold text-slate-700 text-[11px]">
                <strong>${segCount}</strong> ciclos | Prom: <strong>${segAvg.toFixed(2)} s</strong> | <strong>${segSpm.toFixed(1)} braz/min</strong> | Long. Ref: <strong class="text-sky-700">${slLabel}</strong>
              </div>
            </div>
            ${strokesHtml}
          </div>
        `;
      }).join("");
      listEl.scrollTop = listEl.scrollHeight;
    }
  }
}

function resetStrokeHistory() {
  strokeSegments = [
    { number: 1, route: "A → B", strokes: [], active: true, startedAt: Date.now(), endedAt: null, pushForceN: 0, pushContactSec: 0 }
  ];
  resetStrokeDetectorState();
  lastPadSwitchMs = 0;
  renderStrokeHistory();
}

function updatePostureDiagrams(cycleDeg) {
  const upperArm = document.getElementById("svg-upper-arm");
  const forearm = document.getElementById("svg-forearm");
  const elbowDot = document.getElementById("svg-elbow-dot");
  const elbowLabel = document.getElementById("svg-elbow-label");
  const wristDot = document.getElementById("svg-wrist-dot");
  const wristLabel = document.getElementById("svg-wrist-label");
  if (!upperArm || !forearm) return;

  const cx = 260;
  const cy = 155;
  const L1 = 48;
  const L2 = 47;

  // Ciclo completo 0° a 360°:
  // 0° = izquierda (Entrada), 90° = abajo (Fondo), 180° = derecha (Salida atrás), 270° = arriba (Aire)
  const deg = ((Number(cycleDeg ?? 0) % 360) + 360) % 360;
  const rad = (deg * Math.PI) / 180;

  const ex = cx - L1 * Math.cos(rad);
  const ey = cy + L1 * Math.sin(rad);
  const wx = cx - (L1 + L2) * Math.cos(rad);
  const wy = cy + (L1 + L2) * Math.sin(rad);

  upperArm.setAttribute("x2", ex.toFixed(1));
  upperArm.setAttribute("y2", ey.toFixed(1));

  forearm.setAttribute("x1", ex.toFixed(1));
  forearm.setAttribute("y1", ey.toFixed(1));
  forearm.setAttribute("x2", wx.toFixed(1));
  forearm.setAttribute("y2", wy.toFixed(1));

  if (elbowDot) {
    elbowDot.setAttribute("cx", ex.toFixed(1));
    elbowDot.setAttribute("cy", ey.toFixed(1));
  }
  if (elbowLabel) {
    const leftSide = ex <= cx;
    elbowLabel.setAttribute("text-anchor", leftSide ? "end" : "start");
    elbowLabel.setAttribute("x", (leftSide ? ex - 10 : ex + 10).toFixed(1));
    elbowLabel.setAttribute("y", (ey < cy ? ey - 6 : ey + 4).toFixed(1));
  }
  if (wristDot) {
    wristDot.setAttribute("cx", wx.toFixed(1));
    wristDot.setAttribute("cy", wy.toFixed(1));
  }
  if (wristLabel) {
    const leftSide = wx < cx;
    wristLabel.setAttribute("text-anchor", leftSide ? "end" : "start");
    wristLabel.setAttribute("x", (leftSide ? wx - 10 : wx + 10).toFixed(1));
    wristLabel.setAttribute("y", (wy < cy ? wy - 8 : wy + 14).toFixed(1));
  }
}

function buildJsonHeaders() {
  const csrfMeta = document.querySelector('meta[name="csrf-token"]');
  const headers = { "Content-Type": "application/json" };
  if (csrfMeta) headers["X-CSRF-Token"] = csrfMeta.getAttribute("content");
  return headers;
}

document.addEventListener("DOMContentLoaded", async () => {
  try {
    const res = await fetch("/api/me", { cache: "no-store" });
    const data = await res.json();
    if (data.authenticated && data.user) {
      currentUser = data.user;
      applyUserData(currentUser);
      document.getElementById("auth-modal").classList.add("hidden");
    } else {
      localStorage.removeItem("sw_user_session");
    }
  } catch (error) {
    console.warn("[auth/me]", error);
  }

  syncPoolLengthUi();
  syncStrokeStyleUi();
  renderStrokeHistory();
  loadInitialData();
  setInterval(pollPoolSessionStatus, 1000);
  setInterval(pollSmartwatchLive, 100);
});

async function loadInitialData() {
  const [athletesRes, sessionsRes] = await Promise.all([
    fetch("/api/athletes"),
    fetch("/api/sessions")
  ]);
  allAthletes = await athletesRes.json();
  allSessions = await sessionsRes.json();

  populateAthleteSelectors();
  await pollPoolSessionStatus();
  await pollSmartwatchLive();
  renderLeaderboard();
  if (currentUser && currentUser.role === "admin") {
    loadAdminOverview();
  }
}

function showNotificationAlert(tag, title, message) {
  const container = document.getElementById("floating-alert-container");
  document.getElementById("alert-tag").textContent = tag;
  document.getElementById("alert-title").textContent = title;
  document.getElementById("alert-message").textContent = message;
  const now = new Date();
  document.getElementById("alert-timestamp").textContent = "Timestamp: " + now.toTimeString().split(" ")[0];
  container.classList.remove("hidden");
  lucide.createIcons();
}

function dismissAlert() {
  document.getElementById("floating-alert-container").classList.add("hidden");
}

function triggerSampleAlert() {
  const session = selectedSession || {
    athlete: activeAthlete || "Mario Peinado",
    elbow_angle: { phase_pull: 90, avg: 90 },
    force_left: { avg: 410 },
    force_right: { avg: 448 }
  };
  showNotificationAlert(
    "ALERTA TÉCNICA & TELEMETRÍA IoT",
    `Umbral Crítico Detectado — ${session.athlete}`,
    `Asimetría de fuerza de tracción detectada (${session.force_left.avg} N Izq vs. ${session.force_right.avg} N Der) en ángulo de brazo (${session.elbow_angle.phase_pull ?? session.elbow_angle.avg}°).`
  );
}

function resolveTargetSession(sessionId) {
  let target = selectedSession;
  if (sessionId) {
    const found = allSessions.find(s => s.id === sessionId);
    if (found) target = found;
  }
  if (!target) {
    const athleteSessions = allSessions.filter(s => s.athlete === activeAthlete);
    target = athleteSessions[athleteSessions.length - 1] || allSessions[0];
  }
  return target;
}

function exportSessionPdf(sessionId) {
  const targetSession = resolveTargetSession(sessionId);
  if (!targetSession) {
    alert("No hay sesión disponible para exportar.");
    return;
  }

  const { poolLengthM, styleKey, segments } = getStrokeExportData(targetSession);
  const refSl = computeAggregateStrokeLength(segments, poolLengthM, styleKey);
  const hasCycles = refSl.totalLegs > 0;
  const slPdfValue = hasCycles
    ? (refSl.strokesPerCycle === 2
        ? `${refSl.perCycleM.toFixed(2)} m/ciclo (${refSl.perSingleStrokeM.toFixed(2)} m/braz)`
        : `${refSl.perCycleM.toFixed(2)} m/braz`)
    : "Sin ciclos registrados";
  const glideMethodLabel = refSl.isDynamic
    ? `Desliz. dinamico por fuerza de plataforma (${refSl.glideM.toFixed(1)} m)`
    : `Desliz. base por estilo (${refSl.glideM.toFixed(1)} m)`;

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();

  doc.setFillColor(2, 132, 199);
  doc.rect(0, 0, 210, 34, "F");
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(18);
  doc.setFont("helvetica", "bold");
  doc.text("SWiiTroom - Reporte Biomecanico y Cronometrico", 14, 16);
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.text(`Sistema IoT de Evaluacion Tecnica en Natacion | ID Sesion: ${targetSession.id} | Piscina: ${poolLengthM} m | Fecha: ${targetSession.date}`, 14, 25);

  doc.setTextColor(15, 23, 42);
  doc.setFontSize(12);
  doc.setFont("helvetica", "bold");
  doc.text("1. Informacion General de la Prueba", 14, 45);

  doc.autoTable({
    startY: 49,
    head: [["Atleta Evaluado", "Estilo Oficial", "Distancia", "Piscina", "Fecha de Registro", "Estado de Validacion"]],
    body: [[
      targetSession.athlete,
      targetSession.style,
      targetSession.distance,
      `${poolLengthM} m`,
      targetSession.date,
      "Verificado (IMU 9-DoF + Plataformas)"
    ]],
    theme: "grid",
    headStyles: { fillColor: [3, 105, 161] }
  });

  doc.setFontSize(12);
  doc.setFont("helvetica", "bold");
  doc.text("2. Metricas Cronometricas y Cinematicas (Plataformas de Contacto)", 14, doc.lastAutoTable.finalY + 12);

  doc.autoTable({
    startY: doc.lastAutoTable.finalY + 16,
    head: [["Tiempo Total (s)", "Parcial 50m (s)", "Tiempo Vuelta (s)", "Velocidad Media", "Frec. Brazada", "Long. Brazada (Ref.)"]],
    body: [[
      `${targetSession.time_sec.toFixed(2)} s`,
      `${targetSession.split_50m.toFixed(2)} s`,
      `${(targetSession.turn_time ?? 0).toFixed(2)} s`,
      `${targetSession.speed_ms.toFixed(2)} m/s`,
      `${Number(targetSession.stroke_rate ?? 0).toFixed(1)} braz/min`,
      slPdfValue
    ]],
    theme: "striped",
    headStyles: { fillColor: [5, 150, 105] }
  });

  doc.setFontSize(12);
  doc.setFont("helvetica", "bold");
  doc.text("3. Analisis Biomecanico Articular y Propulsivo (Wearable MPU-9250)", 14, doc.lastAutoTable.finalY + 12);

  const asymmetry = Math.abs(targetSession.force_left.avg - targetSession.force_right.avg);
  const asymmetryPct = ((asymmetry / Math.max(1, targetSession.force_right.avg)) * 100).toFixed(1);
  const armAngle = targetSession.elbow_angle.phase_pull ?? targetSession.elbow_angle.avg;

  doc.autoTable({
    startY: doc.lastAutoTable.finalY + 16,
    head: [["Parametro Biomecanico", "Promedio", "Minimo", "Maximo", "Dispersion (IQR)", "Referencia Tecnica"]],
    body: [
      ["Angulo de Brazo (Ciclo 0 - 360 deg)", `${armAngle} deg`, `${targetSession.elbow_angle.min} deg`, `${targetSession.elbow_angle.max} deg`, `${targetSession.elbow_angle.iqr} deg`, "Ciclo: 0 - 360 deg"],
      ["Pronacion / Supinacion de Muneca", `${targetSession.shoulder_angle.avg} deg`, `${targetSession.shoulder_angle.min} deg`, `${targetSession.shoulder_angle.max} deg`, `${targetSession.shoulder_angle.iqr} deg`, "Rango: -180 a +180 deg"],
      ["Fases de Brazada (Entrada / Ciclo / Empuje)", `${targetSession.elbow_angle.phase_entry} deg`, `${armAngle} deg`, `${targetSession.elbow_angle.phase_push} deg`, "-", "3 Fases de Brazada"],
      ["Longitud de Brazada Referencial", slPdfValue, "-", "-", "-", `Efec: ${refSl.effectiveDistM.toFixed(1)} m (${glideMethodLabel})`],
      ["Fuerza Propulsiva Brazo Izquierdo", `${targetSession.force_left.avg} N`, `${targetSession.force_left.min} N`, `${targetSession.force_left.max} N`, "-", "Filtro IQR Aplicado"],
      ["Fuerza Propulsiva Brazo Derecho", `${targetSession.force_right.avg} N`, `${targetSession.force_right.min} N`, `${targetSession.force_right.max} N`, "-", `Asimetria: ${asymmetryPct}%`]
    ],
    theme: "grid",
    headStyles: { fillColor: [79, 70, 229] }
  });

  doc.setFontSize(11);
  doc.setFont("helvetica", "bold");
  doc.text("4. Diagnostico Tecnico Automatizado:", 14, doc.lastAutoTable.finalY + 12);
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  const diagnosisText = `El atleta ${targetSession.athlete} registro en piscina de ${poolLengthM} m (${refSl.styleLabel}) una velocidad media de ${targetSession.speed_ms.toFixed(2)} m/s con frecuencia de ${Number(targetSession.stroke_rate ?? 0).toFixed(1)} brazadas/min, longitud de brazada referencial de ${slPdfValue} (${glideMethodLabel}) y tiempo de vuelta de ${(targetSession.turn_time ?? 0).toFixed(2)} s.`;
  const wrappedDiagnosis = doc.splitTextToSize(diagnosisText, 182);
  doc.text(wrappedDiagnosis, 14, doc.lastAutoTable.finalY + 19);

  doc.setFontSize(8);
  doc.setTextColor(100, 116, 139);
  doc.text("Generado automaticamente por la plataforma SWiiTroom IoT - Validacion Experimental", 14, 285);

  doc.save(`Reporte_SWiiTroom_${targetSession.id}_${targetSession.athlete.replace(/\s+/g, "_")}.pdf`);
}

function exportSessionExcelTable(sessionId) {
  const targetSession = resolveTargetSession(sessionId);
  if (!targetSession) {
    alert("No hay sesión disponible para exportar a Excel.");
    return;
  }

  const thinBorder = {
    top: { style: "thin", color: { rgb: "CBD5E1" } },
    bottom: { style: "thin", color: { rgb: "CBD5E1" } },
    left: { style: "thin", color: { rgb: "CBD5E1" } },
    right: { style: "thin", color: { rgb: "CBD5E1" } }
  };

  const bannerTitleStyle = {
    font: { name: "Arial", sz: 14, bold: true, color: { rgb: "FFFFFF" } },
    fill: { fgColor: { rgb: "0284C7" } },
    alignment: { horizontal: "left", vertical: "center" }
  };
  const bannerSubStyle = {
    font: { name: "Arial", sz: 10, italic: true, color: { rgb: "E0F2FE" } },
    fill: { fgColor: { rgb: "0369A1" } },
    alignment: { horizontal: "left", vertical: "center" }
  };
  const sectionTitleStyle = {
    font: { name: "Arial", sz: 11, bold: true, color: { rgb: "0F172A" } },
    fill: { fgColor: { rgb: "E2E8F0" } },
    alignment: { horizontal: "left", vertical: "center" },
    border: thinBorder
  };
  const createHeaderStyle = (hexColor) => ({
    font: { name: "Arial", sz: 10, bold: true, color: { rgb: "FFFFFF" } },
    fill: { fgColor: { rgb: hexColor } },
    alignment: { horizontal: "center", vertical: "center", wrapText: true },
    border: thinBorder
  });
  const createDataStyle = (isEven, isBold = false, align = "center") => ({
    font: { name: "Arial", sz: 10, bold: isBold, color: { rgb: "0F172A" } },
    fill: { fgColor: { rgb: isEven ? "F8FAFC" : "FFFFFF" } },
    alignment: { horizontal: align, vertical: "center", wrapText: true },
    border: thinBorder
  });

  const { poolLengthM: exportPoolLength, styleKey: exportStyleKey, segments: exportSegments } = getStrokeExportData(targetSession);
  const styleCfg = getStyleConfig(exportStyleKey);
  const asymmetry = Math.abs(targetSession.force_left.avg - targetSession.force_right.avg);
  const asymmetryPct = ((asymmetry / Math.max(1, targetSession.force_right.avg)) * 100).toFixed(1);
  const armAngle = targetSession.elbow_angle.phase_pull ?? targetSession.elbow_angle.avg;

  // Hoja 1: Ficha Técnica
  const summarySheetRows = [
    ["SWiiTroom - Reporte Biomecánico y Cronométrico (Formato Tabla)", "", "", "", "", ""],
    [`Sistema IoT de Evaluación Técnica en Natación | ID Sesión: ${targetSession.id} | Piscina: ${exportPoolLength} m | Estilo: ${styleCfg.label} | Fecha: ${targetSession.date}`, "", "", "", "", ""],
    ["", "", "", "", "", ""],
    ["1. Información General de la Prueba", "", "", "", "", ""],
    ["Atleta Evaluado", "Estilo Oficial", "Distancia / Piscina", "Fecha de Registro", "ID Sesión", "Estado de Validación"],
    [targetSession.athlete, targetSession.style, `${targetSession.distance} (Piscina ${exportPoolLength} m)`, targetSession.date, targetSession.id, "Verificado (IMU 9-DoF + Plataformas)"],
    ["", "", "", "", "", ""],
    ["2. Métricas Cronométricas y Cinemáticas (Plataformas de Contacto)", "", "", "", "", ""],
    ["Tiempo Total (s)", "Parcial 50m (s)", "Distancia (m)", "Tiempo Vuelta (s)", "Velocidad Media (m/s)", "Frec. Brazada (braz/min)"],
    [
      `${targetSession.time_sec.toFixed(2)} s`,
      `${targetSession.split_50m.toFixed(2)} s`,
      `${targetSession.distance_m || 50} m`,
      `${(targetSession.turn_time ?? 0).toFixed(2)} s`,
      `${targetSession.speed_ms.toFixed(2)} m/s`,
      `${Number(targetSession.stroke_rate ?? 0).toFixed(1)} spm`
    ],
    ["", "", "", "", "", ""],
    ["3. Análisis Biomecánico Articular y Propulsivo (Wearable MPU-9250)", "", "", "", "", ""],
    ["Parámetro Biomecánico", "Promedio", "Mínimo", "Máximo", "Dispersión (IQR)", "Referencia Técnica"],
    ["Ángulo de Brazo (Ciclo 0° - 360°)", `${armAngle}°`, `${targetSession.elbow_angle.min}°`, `${targetSession.elbow_angle.max}°`, `${targetSession.elbow_angle.iqr}°`, "Ciclo: 0° - 360°"],
    ["Pronación / Supinación de Muñeca", `${targetSession.shoulder_angle.avg}°`, `${targetSession.shoulder_angle.min}°`, `${targetSession.shoulder_angle.max}°`, `${targetSession.shoulder_angle.iqr}°`, "Rango: -180° a +180°"],
    ["Fases de Brazada (Entrada / Ciclo / Empuje)", `${targetSession.elbow_angle.phase_entry}°`, `${armAngle}°`, `${targetSession.elbow_angle.phase_push}°`, "-", "3 Fases de Brazada"],
    ["Fuerza Propulsiva Brazo Izquierdo", `${targetSession.force_left.avg} N`, `${targetSession.force_left.min} N`, `${targetSession.force_left.max} N`, "-", "Filtro IQR Aplicado"],
    ["Fuerza Propulsiva Brazo Derecho", `${targetSession.force_right.avg} N`, `${targetSession.force_right.min} N`, `${targetSession.force_right.max} N`, "-", `Asimetría: ${asymmetryPct}%`],
    ["", "", "", "", "", ""],
    ["4. Diagnóstico Técnico Automatizado", "", "", "", "", ""],
    [`El atleta ${targetSession.athlete} registró en piscina de ${exportPoolLength} m (${styleCfg.label}) una velocidad media de ${targetSession.speed_ms.toFixed(2)} m/s con frecuencia de ${Number(targetSession.stroke_rate ?? 0).toFixed(1)} braz/min y tiempo de vuelta de ${(targetSession.turn_time ?? 0).toFixed(2)} s.`, "", "", "", "", ""]
  ];

  const summarySheet = XLSX.utils.aoa_to_sheet(summarySheetRows);
  summarySheet["!merges"] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 5 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: 5 } },
    { s: { r: 3, c: 0 }, e: { r: 3, c: 5 } },
    { s: { r: 7, c: 0 }, e: { r: 7, c: 5 } },
    { s: { r: 11, c: 0 }, e: { r: 11, c: 5 } },
    { s: { r: 19, c: 0 }, e: { r: 19, c: 5 } },
    { s: { r: 20, c: 0 }, e: { r: 20, c: 5 } }
  ];
  summarySheet["!cols"] = [
    { wch: 38 }, { wch: 18 }, { wch: 24 }, { wch: 18 }, { wch: 20 }, { wch: 28 }
  ];

  for (let col = 0; col <= 5; col++) {
    if (summarySheet[XLSX.utils.encode_cell({ r: 0, c: col })]) summarySheet[XLSX.utils.encode_cell({ r: 0, c: col })].s = bannerTitleStyle;
    if (summarySheet[XLSX.utils.encode_cell({ r: 1, c: col })]) summarySheet[XLSX.utils.encode_cell({ r: 1, c: col })].s = bannerSubStyle;
    [3, 7, 11, 19].forEach(rowIdx => {
      const ref = XLSX.utils.encode_cell({ r: rowIdx, c: col });
      if (summarySheet[ref]) summarySheet[ref].s = sectionTitleStyle;
    });
    if (summarySheet[XLSX.utils.encode_cell({ r: 4, c: col })]) summarySheet[XLSX.utils.encode_cell({ r: 4, c: col })].s = createHeaderStyle("0369A1");
    if (summarySheet[XLSX.utils.encode_cell({ r: 5, c: col })]) summarySheet[XLSX.utils.encode_cell({ r: 5, c: col })].s = createDataStyle(false, col === 0);
    if (summarySheet[XLSX.utils.encode_cell({ r: 8, c: col })]) summarySheet[XLSX.utils.encode_cell({ r: 8, c: col })].s = createHeaderStyle("059669");
    if (summarySheet[XLSX.utils.encode_cell({ r: 9, c: col })]) summarySheet[XLSX.utils.encode_cell({ r: 9, c: col })].s = createDataStyle(true, true);
    if (summarySheet[XLSX.utils.encode_cell({ r: 12, c: col })]) summarySheet[XLSX.utils.encode_cell({ r: 12, c: col })].s = createHeaderStyle("4F46E5");
    for (let row = 13; row <= 17; row++) {
      const ref = XLSX.utils.encode_cell({ r: row, c: col });
      if (summarySheet[ref]) summarySheet[ref].s = createDataStyle(row % 2 === 0, col === 0, col === 0 ? "left" : "center");
    }
    if (summarySheet[XLSX.utils.encode_cell({ r: 20, c: col })]) summarySheet[XLSX.utils.encode_cell({ r: 20, c: col })].s = createDataStyle(false, false, "left");
  }

  // Hoja 2: Tabla General de Sesiones
  const masterHeaders = [
    "ID Sesión", "Atleta Evaluado", "Fecha", "Estilo Oficial", "Distancia (m)",
    "Tiempo Total (s)", "Parcial 50m (s)", "T. Vuelta (s)",
    "Velocidad (m/s)", "Frecuencia (spm)", "Brazo (°)", "Brazo Mín (°)",
    "Brazo Máx (°)", "Brazo IQR (°)", "Pron./Sup. Muñeca (°)", "Fuerza Izq (N)", "Fuerza Der (N)"
  ];

  const masterSheetRows = [
    ["SWiiTroom - Tabla General Consolidada de Sesiones Biomecánicas y Cronométricas", ...Array(16).fill("")],
    masterHeaders
  ];

  allSessions.forEach(session => {
    masterSheetRows.push([
      session.id,
      session.athlete,
      session.date,
      session.style,
      session.distance_m,
      Number(session.time_sec.toFixed(2)),
      Number(session.split_50m.toFixed(2)),
      Number((session.turn_time ?? 0).toFixed(2)),
      Number(session.speed_ms.toFixed(2)),
      Number(Number(session.stroke_rate ?? 0).toFixed(1)),
      session.elbow_angle.phase_pull ?? session.elbow_angle.avg,
      session.elbow_angle.min,
      session.elbow_angle.max,
      session.elbow_angle.iqr,
      session.shoulder_angle.avg,
      session.force_left.avg,
      session.force_right.avg
    ]);
  });

  const totalSessions = Math.max(1, allSessions.length);
  const averageColumn = (selector) => Number((allSessions.reduce((acc, s) => acc + selector(s), 0) / totalSessions).toFixed(2));
  masterSheetRows.push([
    "PROMEDIO GENERAL",
    `${allSessions.length} Sesiones`,
    "-",
    "Todos",
    averageColumn(s => s.distance_m || 50),
    averageColumn(s => s.time_sec),
    averageColumn(s => s.split_50m),
    averageColumn(s => s.turn_time ?? 0),
    averageColumn(s => s.speed_ms),
    averageColumn(s => Number(s.stroke_rate ?? 0)),
    averageColumn(s => s.elbow_angle.phase_pull ?? s.elbow_angle.avg),
    averageColumn(s => s.elbow_angle.min),
    averageColumn(s => s.elbow_angle.max),
    averageColumn(s => s.elbow_angle.iqr),
    averageColumn(s => s.shoulder_angle.avg),
    averageColumn(s => s.force_left.avg),
    averageColumn(s => s.force_right.avg)
  ]);

  const masterSheet = XLSX.utils.aoa_to_sheet(masterSheetRows);
  masterSheet["!merges"] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 16 } }];
  masterSheet["!cols"] = [
    { wch: 16 }, { wch: 20 }, { wch: 13 }, { wch: 16 }, { wch: 14 },
    { wch: 15 }, { wch: 15 }, { wch: 14 }, { wch: 15 },
    { wch: 16 }, { wch: 14 }, { wch: 13 }, { wch: 13 }, { wch: 13 },
    { wch: 20 }, { wch: 15 }, { wch: 15 }
  ];

  for (let col = 0; col < 17; col++) {
    const topRef = XLSX.utils.encode_cell({ r: 0, c: col });
    if (masterSheet[topRef]) masterSheet[topRef].s = bannerTitleStyle;

    const headerRef = XLSX.utils.encode_cell({ r: 1, c: col });
    if (masterSheet[headerRef]) masterSheet[headerRef].s = createHeaderStyle("0284C7");

    for (let row = 2; row < masterSheetRows.length - 1; row++) {
      const cellRef = XLSX.utils.encode_cell({ r: row, c: col });
      if (masterSheet[cellRef]) {
        masterSheet[cellRef].s = createDataStyle(row % 2 === 0, col === 0, col <= 3 ? "left" : "center");
      }
    }

    const lastRowIdx = masterSheetRows.length - 1;
    const footerRef = XLSX.utils.encode_cell({ r: lastRowIdx, c: col });
    if (masterSheet[footerRef]) {
      masterSheet[footerRef].s = {
        font: { name: "Arial", sz: 10, bold: true, color: { rgb: "0F172A" } },
        fill: { fgColor: { rgb: "E0F2FE" } },
        alignment: { horizontal: col <= 3 ? "left" : "center", vertical: "center" },
        border: thinBorder
      };
    }
  }

  // Hoja 3: Histórico de Brazadas Punto a Punto + Longitud Referencial Ajustada por Fuerza de Plataforma
  const abStats = computeRouteStatsFromSegments(exportSegments, "A → B", exportPoolLength, exportStyleKey);
  const baStats = computeRouteStatsFromSegments(exportSegments, "B → A", exportPoolLength, exportStyleKey);
  const allExportStrokes = exportSegments.flatMap(s => s.strokes || []);
  const legsWithData = exportSegments.filter(s => (s.strokes || []).length > 0);
  const generalAvgTime = allExportStrokes.length > 0
    ? allExportStrokes.reduce((a, b) => a + b, 0) / allExportStrokes.length
    : 0;
  const generalSpm = generalAvgTime > 0 ? 60 / generalAvgTime : 0;
  const generalAvgPerLeg = legsWithData.length > 0
    ? allExportStrokes.length / legsWithData.length
    : 0;
  const generalSl = computeAggregateStrokeLength(exportSegments, exportPoolLength, exportStyleKey);
  const glideSubtitle = generalSl.isDynamic
    ? `Desliz. Prom. Dinámico (Fuerza Plat.): ${generalSl.glideM.toFixed(1)} m`
    : `Desliz. Base Estilo: ${generalSl.glideM.toFixed(1)} m`;

  const strokeSheetRows = [
    [`SWiiTroom - Brazadas Punto a Punto y Longitud Referencial (Piscina ${exportPoolLength} m • ${styleCfg.label})`, "", "", "", "", "", "", "", ""],
    [`Atleta: ${targetSession.athlete} | ID Sesión: ${targetSession.id} | Dist. Efectiva Prom.: ${generalSl.effectiveDistM.toFixed(1)} m | ${glideSubtitle} | Ref.: ${styleCfg.refRange}`, "", "", "", "", "", "", "", ""],
    ["", "", "", "", "", "", "", "", ""],
    ["1. Resumen Comparativo por Sentido (A → B vs. B → A)", "", "", "", "", "", "", "", ""],
    ["Sentido / Resumen", "Tramos", "Total Ciclos", "Prom. Ciclos / Tramo", "Prom. Tiempo / Ciclo (s)", "Frecuencia (braz/min)", "Desliz. Prom. (m)", `Long. Ref. (${styleCfg.unitCycle})`, "Long. Brazada Simple (m/braz)"],
    ["Tramos A → B", abStats.legs, abStats.count, Number(abStats.avgStrokesPerLeg.toFixed(1)), Number(abStats.avgTime.toFixed(2)), Number(abStats.spm.toFixed(1)), Number(abStats.glideM.toFixed(2)), Number(abStats.strokeLengthCycleM.toFixed(2)), Number(abStats.strokeLengthSingleM.toFixed(2))],
    ["Tramos B → A", baStats.legs, baStats.count, Number(baStats.avgStrokesPerLeg.toFixed(1)), Number(baStats.avgTime.toFixed(2)), Number(baStats.spm.toFixed(1)), Number(baStats.glideM.toFixed(2)), Number(baStats.strokeLengthCycleM.toFixed(2)), Number(baStats.strokeLengthSingleM.toFixed(2))],
    ["PROMEDIO GENERAL", legsWithData.length, allExportStrokes.length, Number(generalAvgPerLeg.toFixed(1)), Number(generalAvgTime.toFixed(2)), Number(generalSpm.toFixed(1)), Number(generalSl.glideM.toFixed(2)), Number(generalSl.perCycleM.toFixed(2)), Number(generalSl.perSingleStrokeM.toFixed(2))],
    ["", "", "", "", "", "", "", "", ""]
  ];

  const sec2TitleRow = strokeSheetRows.length;
  strokeSheetRows.push([`2. Resumen por Tramo Registrado (${exportPoolLength} m • Ajuste Dinámico por Fuerza de Plataforma)`, "", "", "", "", "", "", "", ""]);
  const sec2HeaderRow = strokeSheetRows.length;
  strokeSheetRows.push(["Tramo #", "Sentido", "Ciclos", "Fuerza Salida (N)", "Desliz. Calc. (m)", "Prom. Tiempo (s)", `Long. Ref. (${styleCfg.unitCycle})`, "Long. Simple (m/braz)", "Detalle de Ciclos"]);

  const sec2DataStart = strokeSheetRows.length;
  if (exportSegments.length === 0) {
    strokeSheetRows.push(["-", "-", 0, 0, 0, 0, 0, 0, "Sin brazadas registradas en esta sesión"]);
  } else {
    exportSegments.forEach(seg => {
      const list = seg.strokes || [];
      const count = list.length;
      const avg = count > 0 ? list.reduce((a, b) => a + b, 0) / count : 0;
      const segSl = calcSegmentStrokeLength(seg, exportPoolLength, exportStyleKey);
      const detailText = count > 0
        ? list.map((sec, idx) => `${idx + 1}: ${Number(sec).toFixed(2)}s`).join(" | ")
        : "Sin brazadas";
      strokeSheetRows.push([
        `Tramo #${seg.number}`,
        seg.route,
        count,
        segSl.isDynamic ? Number(segSl.pushForceN.toFixed(1)) : "Base estilo",
        Number(segSl.glideM.toFixed(2)),
        Number(avg.toFixed(2)),
        Number(segSl.perCycleM.toFixed(2)),
        Number(segSl.perSingleStrokeM.toFixed(2)),
        detailText
      ]);
    });
  }
  const sec2DataEnd = strokeSheetRows.length - 1;

  strokeSheetRows.push(["", "", "", "", "", "", "", "", ""]);
  const sec3TitleRow = strokeSheetRows.length;
  strokeSheetRows.push(["3. Histórico Detallado Ciclo por Ciclo", "", "", "", "", "", "", "", ""]);
  const sec3HeaderRow = strokeSheetRows.length;
  strokeSheetRows.push(["Tramo #", "Sentido", "Ciclo #", "Tiempo por Ciclo (s)", "Frecuencia (braz/min)", "Piscina (m)", "Estilo", "Método Desliz.", "Registro"]);

  const sec3DataStart = strokeSheetRows.length;
  let detailCount = 0;
  exportSegments.forEach(seg => {
    const segSl = calcSegmentStrokeLength(seg, exportPoolLength, exportStyleKey);
    const methodText = segSl.isDynamic ? "Dinámico (F. Plat.)" : "Base estilo";
    (seg.strokes || []).forEach((sec, idx) => {
      const val = Number(sec);
      const instSpm = val > 0 ? 60 / val : 0;
      strokeSheetRows.push([
        `Tramo #${seg.number}`,
        seg.route,
        idx + 1,
        Number(val.toFixed(2)),
        Number(instSpm.toFixed(1)),
        exportPoolLength,
        styleCfg.label,
        methodText,
        `- ${idx + 1}: ${val.toFixed(2)} s`
      ]);
      detailCount++;
    });
  });
  if (detailCount === 0) {
    strokeSheetRows.push(["-", "-", "-", 0, 0, exportPoolLength, styleCfg.label, "-", "Sin brazadas registradas"]);
  }
  const sec3DataEnd = strokeSheetRows.length - 1;

  const strokeSheet = XLSX.utils.aoa_to_sheet(strokeSheetRows);
  strokeSheet["!merges"] = [
    { s: { r: 0, c: 0 }, e: { r: 0, c: 8 } },
    { s: { r: 1, c: 0 }, e: { r: 1, c: 8 } },
    { s: { r: 3, c: 0 }, e: { r: 3, c: 8 } },
    { s: { r: sec2TitleRow, c: 0 }, e: { r: sec2TitleRow, c: 8 } },
    { s: { r: sec3TitleRow, c: 0 }, e: { r: sec3TitleRow, c: 8 } }
  ];
  strokeSheet["!cols"] = [
    { wch: 20 }, { wch: 14 }, { wch: 13 }, { wch: 18 }, { wch: 18 }, { wch: 18 }, { wch: 20 }, { wch: 22 }, { wch: 42 }
  ];

  for (let col = 0; col <= 8; col++) {
    if (strokeSheet[XLSX.utils.encode_cell({ r: 0, c: col })]) strokeSheet[XLSX.utils.encode_cell({ r: 0, c: col })].s = bannerTitleStyle;
    if (strokeSheet[XLSX.utils.encode_cell({ r: 1, c: col })]) strokeSheet[XLSX.utils.encode_cell({ r: 1, c: col })].s = bannerSubStyle;

    [3, sec2TitleRow, sec3TitleRow].forEach(rowIdx => {
      const ref = XLSX.utils.encode_cell({ r: rowIdx, c: col });
      if (strokeSheet[ref]) strokeSheet[ref].s = sectionTitleStyle;
    });

    if (strokeSheet[XLSX.utils.encode_cell({ r: 4, c: col })]) strokeSheet[XLSX.utils.encode_cell({ r: 4, c: col })].s = createHeaderStyle("059669");
    for (let row = 5; row <= 6; row++) {
      const ref = XLSX.utils.encode_cell({ r: row, c: col });
      if (strokeSheet[ref]) strokeSheet[ref].s = createDataStyle(row % 2 === 0, col === 0, col === 0 ? "left" : "center");
    }
    const genRef = XLSX.utils.encode_cell({ r: 7, c: col });
    if (strokeSheet[genRef]) {
      strokeSheet[genRef].s = {
        font: { name: "Arial", sz: 10, bold: true, color: { rgb: "0F172A" } },
        fill: { fgColor: { rgb: "E0F2FE" } },
        alignment: { horizontal: col === 0 ? "left" : "center", vertical: "center" },
        border: thinBorder
      };
    }

    if (strokeSheet[XLSX.utils.encode_cell({ r: sec2HeaderRow, c: col })]) strokeSheet[XLSX.utils.encode_cell({ r: sec2HeaderRow, c: col })].s = createHeaderStyle("0369A1");
    for (let row = sec2DataStart; row <= sec2DataEnd; row++) {
      const ref = XLSX.utils.encode_cell({ r: row, c: col });
      if (strokeSheet[ref]) strokeSheet[ref].s = createDataStyle(row % 2 === 0, col === 0, col === 8 ? "left" : "center");
    }

    if (strokeSheet[XLSX.utils.encode_cell({ r: sec3HeaderRow, c: col })]) strokeSheet[XLSX.utils.encode_cell({ r: sec3HeaderRow, c: col })].s = createHeaderStyle("4F46E5");
    for (let row = sec3DataStart; row <= sec3DataEnd; row++) {
      const ref = XLSX.utils.encode_cell({ r: row, c: col });
      if (strokeSheet[ref]) strokeSheet[ref].s = createDataStyle(row % 2 === 0, col === 2, col === 8 ? "left" : "center");
    }
  }

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, summarySheet, "Reporte_Ficha_Tecnica");
  XLSX.utils.book_append_sheet(workbook, masterSheet, "Tabla_General_Sesiones");
  XLSX.utils.book_append_sheet(workbook, strokeSheet, "Brazadas_Punto_a_Punto");

  XLSX.writeFile(workbook, `Tabla_SWiiTroom_${targetSession.id}_${targetSession.athlete.replace(/\s+/g, "_")}.xlsx`);
}

async function pollSmartwatchLive() {
  if (isPollingSmartwatch) return;
  isPollingSmartwatch = true;
  try {
    const response = await fetch("/api/smartwatch/status", { cache: "no-store" });
    const status = await response.json();

    const bannerSwEl = document.getElementById("banner-smartwatch-status");
    const badgeLiveEl = document.getElementById("smartwatch-badge-live");
    const handEl = document.getElementById("sw-live-hand");
    const batteryEl = document.getElementById("sw-live-battery");
    const uptimeEl = document.getElementById("sw-live-uptime");
    const spmEl = document.getElementById("sw-live-spm");

    const padBadgeEl = document.getElementById("pad-live-badge");
    const padForceEl = document.getElementById("pad-live-force-n");
    const padWeightEl = document.getElementById("pad-live-weight-kg");
    const padContactEl = document.getElementById("pad-live-contact");
    const padMetaEl = document.getElementById("pad-live-meta");
    const speedAvgEl = document.getElementById("sw-speed-avg");
    const speedDispEl = document.getElementById("sw-speed-disp");

    const pad1Live = Boolean(status.pad_live);
    const pad2Live = Boolean(status.pad2_live);
    const pad1Time = status.pad_time || "";
    const pad2Time = status.pad2_time || "";

    const pad1ForceCurrent = pad1Live
      ? Number(status.pad_live_force_n || 0)
      : Number(status.pad_peak || 0);
    const pad1ContactCurrent = pad1Live
      ? Number(status.pad_live_contact_time || 0)
      : Number(status.pad_contact_time || 0);

    const pad2ForceCurrent = pad2Live
      ? Number(status.pad2_live_force_n || 0)
      : Number(status.pad2_peak || 0);
    const pad2ContactCurrent = pad2Live
      ? Number(status.pad2_live_contact_time || 0)
      : Number(status.pad2_contact_time || 0);

    if (pad1ForceCurrent > 0 && pad1ContactCurrent > 0) {
      latestPad1Push = { forceN: pad1ForceCurrent, contactSec: pad1ContactCurrent };
    }
    if (pad2ForceCurrent > 0 && pad2ContactCurrent > 0) {
      latestPad2Push = { forceN: pad2ForceCurrent, contactSec: pad2ContactCurrent };
    }

    // Cambio automático de tramo A -> B y B -> A según plataformas (capturando fuerza de despegue)
    if (!padStateInitialized) {
      prevPad1Live = pad1Live;
      prevPad2Live = pad2Live;
      lastSeenPad1Time = pad1Time;
      lastSeenPad2Time = pad2Time;
      padStateInitialized = true;
    } else {
      const pad1Triggered = (pad1Live && !prevPad1Live) || (pad1Time && pad1Time !== lastSeenPad1Time);
      const pad2Triggered = (pad2Live && !prevPad2Live) || (pad2Time && pad2Time !== lastSeenPad2Time);
      const pad1Released = !pad1Live && prevPad1Live;
      const pad2Released = !pad2Live && prevPad2Live;

      if (pad2Triggered) {
        handlePlatformTouchForStrokes("B", pad2ForceCurrent, pad2ContactCurrent);
      } else if (pad1Triggered) {
        handlePlatformTouchForStrokes("A", pad1ForceCurrent, pad1ContactCurrent);
      }

      // Al despegar de la pared, asegura que el tramo nuevo tenga la fuerza pico y tiempo de contacto definitivos
      if (pad1Released || pad1Live) {
        attachPushForceToActiveSegment("A", pad1ForceCurrent, pad1ContactCurrent);
      }
      if (pad2Released || pad2Live) {
        attachPushForceToActiveSegment("B", pad2ForceCurrent, pad2ContactCurrent);
      }

      prevPad1Live = pad1Live;
      prevPad2Live = pad2Live;
      if (pad1Time) lastSeenPad1Time = pad1Time;
      if (pad2Time) lastSeenPad2Time = pad2Time;
    }

    // 1. Plataforma de Viraje en Vivo (Punto A)
    if (pad1Live) {
      const liveForceN = Number(status.pad_live_force_n || 0);
      const liveWeightKg = Number(status.pad_live_weight_kg || (liveForceN / 9.81));
      const liveContactSec = Number(status.pad_live_contact_time || 0);
      const liveExitSpeed = calcTakeoffSpeed(liveForceN, liveContactSec);

      if (padBadgeEl) {
        padBadgeEl.textContent = "🟢 CONTACTO ACTIVO EN VIVO";
        padBadgeEl.className = "bg-emerald-600 text-white px-3 py-0.5 rounded-full text-[11px] font-black animate-pulse";
      }
      if (padForceEl) padForceEl.textContent = `${liveForceN.toFixed(2)} N`;
      if (padWeightEl) padWeightEl.textContent = `${liveWeightKg.toFixed(2)} kg`;
      if (padContactEl) padContactEl.textContent = `${liveContactSec.toFixed(3)} s`;
      if (padMetaEl) padMetaEl.textContent = "PLATAFORMA 1 • EN VIVO";
      if (speedAvgEl) speedAvgEl.textContent = `${liveExitSpeed.toFixed(2)} m/s`;
      if (speedDispEl) speedDispEl.textContent = "Calculando impulso en vivo...";
    } else if ((status.pad_peak && status.pad_peak > 0) || (status.pad_contact_time && status.pad_contact_time > 0)) {
      const lastPeakN = Number(status.pad_peak || 0);
      const lastPeakKg = lastPeakN / 9.81;
      const lastContactSec = Number(status.pad_contact_time || 0);
      const exitSpeed = calcTakeoffSpeed(lastPeakN, lastContactSec);

      if (padBadgeEl) {
        padBadgeEl.textContent = "● Último Viraje Registrado";
        padBadgeEl.className = "bg-white border border-emerald-300 text-emerald-800 px-3 py-0.5 rounded-full text-[11px] font-bold";
      }
      if (padForceEl) padForceEl.textContent = `${lastPeakN.toFixed(2)} N`;
      if (padWeightEl) padWeightEl.textContent = `${lastPeakKg.toFixed(2)} kg`;
      if (padContactEl) padContactEl.textContent = `${lastContactSec.toFixed(3)} s`;
      if (padMetaEl) padMetaEl.textContent = `PLATAFORMA 1 • ${pad1Time || "--:--:--"}`;
      if (speedAvgEl) speedAvgEl.textContent = `${exitSpeed.toFixed(2)} m/s`;
      if (speedDispEl) speedDispEl.textContent = `Último despegue (${lastContactSec.toFixed(3)} s)`;
    }

    // 1B. Plataforma 2 (Punto B - Parcial de vuelta) en Vivo
    const pad2BadgeEl = document.getElementById("pad2-live-badge");
    const pad2ForceEl = document.getElementById("pad2-live-force-n");
    const pad2WeightEl = document.getElementById("pad2-live-weight-kg");
    const pad2ContactEl = document.getElementById("pad2-live-contact");
    const pad2MetaEl = document.getElementById("pad2-live-meta");
    const pad2ExitEl = document.getElementById("pad2-exit-speed");

    if (pad2Live) {
      const liveForceN2 = Number(status.pad2_live_force_n || 0);
      const liveWeightKg2 = Number(status.pad2_live_weight_kg || (liveForceN2 / 9.81));
      const liveContactSec2 = Number(status.pad2_live_contact_time || 0);
      const liveExitSpeed2 = calcTakeoffSpeed(liveForceN2, liveContactSec2);

      if (pad2BadgeEl) {
        pad2BadgeEl.textContent = "🟢 CONTACTO ACTIVO EN VIVO";
        pad2BadgeEl.className = "bg-indigo-600 text-white px-3 py-0.5 rounded-full text-[11px] font-black animate-pulse";
      }
      if (pad2ForceEl) pad2ForceEl.textContent = `${liveForceN2.toFixed(2)} N`;
      if (pad2WeightEl) pad2WeightEl.textContent = `${liveWeightKg2.toFixed(2)} kg`;
      if (pad2ContactEl) pad2ContactEl.textContent = `${liveContactSec2.toFixed(3)} s`;
      if (pad2MetaEl) pad2MetaEl.textContent = "PLATAFORMA 2 (B) • EN VIVO";
      if (pad2ExitEl) pad2ExitEl.textContent = `Salida: ${liveExitSpeed2.toFixed(2)} m/s`;
    } else if ((status.pad2_peak && status.pad2_peak > 0) || (status.pad2_contact_time && status.pad2_contact_time > 0)) {
      const lastPeakN2 = Number(status.pad2_peak || 0);
      const lastPeakKg2 = lastPeakN2 / 9.81;
      const lastContactSec2 = Number(status.pad2_contact_time || 0);
      const exitSpeed2 = calcTakeoffSpeed(lastPeakN2, lastContactSec2);

      if (pad2BadgeEl) {
        pad2BadgeEl.textContent = "● Último Parcial Registrado";
        pad2BadgeEl.className = "bg-white border border-indigo-300 text-indigo-800 px-3 py-0.5 rounded-full text-[11px] font-bold";
      }
      if (pad2ForceEl) pad2ForceEl.textContent = `${lastPeakN2.toFixed(2)} N`;
      if (pad2WeightEl) pad2WeightEl.textContent = `${lastPeakKg2.toFixed(2)} kg`;
      if (pad2ContactEl) pad2ContactEl.textContent = `${lastContactSec2.toFixed(3)} s`;
      if (pad2MetaEl) pad2MetaEl.textContent = `PLATAFORMA 2 (B) • ${pad2Time || "--:--:--"}`;
      if (pad2ExitEl) pad2ExitEl.textContent = `Salida: ${exitSpeed2.toFixed(2)} m/s`;
    }

    // 2. Live Smartwatch update (ESP32-C3 + MPU-9250)
    if (handEl) handEl.textContent = status.hand;
    if (batteryEl) {
      batteryEl.textContent = `${status.battery}%`;
      batteryEl.className = `text-xs font-black px-3 py-1 rounded-full border bg-white ${status.battery <= 20 ? "text-rose-600 border-rose-300" : "text-emerald-700"}`;
    }
    if (uptimeEl) uptimeEl.textContent = `${status.uptime_sec} s`;

    if (status.connected && status.battery <= 20 && !batteryAlertShown) {
      batteryAlertShown = true;
      showNotificationAlert(
        "ALERTA DE BATERÍA CRÍTICA",
        "Nivel de Batería del Smartwatch ≤ 20%",
        `El wearable reporta ${status.battery}% de carga restante (${status.uptime_sec} s de uso). Se recomienda colocar el reloj en la base de carga Qi.`
      );
    }

    if (status.connected) {
      if (bannerSwEl) {
        bannerSwEl.textContent = `🟢 ${status.hand} (${status.battery}%)`;
        bannerSwEl.className = "text-xs font-black text-emerald-300";
      }
      if (badgeLiveEl) {
        badgeLiveEl.textContent = `● MPU-9250 En Vivo (${status.hand} | Bat: ${status.battery}%)`;
        badgeLiveEl.className = "bg-emerald-100 text-emerald-800 px-3 py-1 rounded-full text-xs font-bold animate-pulse";
      }

      // Ángulo completo del brazo (0° - 360°)
      const armCycle360 = ((Number(status.phase_pull ?? 0) % 360) + 360) % 360;
      const armZone = armCycle360 > 180 ? "AIRE (Recobro)" : "AGUA (Tracción)";
      document.getElementById("sw-elbow-avg").textContent = `${armCycle360}°`;

      // Conteo real de brazadas (giro 360° + oscilación corta 35° - 60°+)
      processStrokeCycleAngle(armCycle360);

      // Mostrar frecuencia real calculada
      const realSpm = getRealGlobalStrokeSpm();
      if (spmEl) {
        spmEl.textContent = `${realSpm.toFixed(1)} braz/min`;
      }

      // Pronación / Supinación de muñeca (-180° a +180°)
      document.getElementById("sw-wrist-avg").textContent = `${status.shoulder_angle}°`;

      const isLeftHand = status.is_left !== undefined
        ? Boolean(status.is_left)
        : (status.hand || "").toLowerCase().includes("izq");

      const activeForce = Number(status.force_n || (isLeftHand ? status.force_left : status.force_right) || 0);
      const forceLeft = isLeftHand ? activeForce : 0;
      const forceRight = isLeftHand ? 0 : activeForce;

      document.getElementById("sw-force-avg").textContent = isLeftHand
        ? `${forceLeft} N / --`
        : `-- / ${forceRight} N`;

      const phaseEntry = status.phase_entry || 0;
      const phasePush = status.phase_push || 0;
      document.getElementById("ref-angle-entry").textContent = `${phaseEntry}°`;
      document.getElementById("ref-angle-pull").textContent = `${armCycle360}° (${armZone})`;
      document.getElementById("ref-angle-wrist").textContent = `${status.shoulder_angle || 0}°`;
      document.getElementById("ref-angle-push").textContent = `${phasePush}°`;

      updatePostureDiagrams(armCycle360);

      liveForceLeftBuffer.shift();
      liveForceLeftBuffer.push(isLeftHand ? forceLeft : 0);
      liveForceRightBuffer.shift();
      liveForceRightBuffer.push(isLeftHand ? 0 : forceRight);

      liveArmBuffer.shift();
      liveArmBuffer.push(armCycle360);
      liveWristBuffer.shift();
      liveWristBuffer.push(Number(status.shoulder_angle || 0));

      renderSmartwatchCharts(
        [...liveForceLeftBuffer],
        [...liveForceRightBuffer],
        [...liveArmBuffer],
        [...liveWristBuffer],
        true
      );
    } else {
      if (bannerSwEl) {
        bannerSwEl.textContent = "⚪ Desconectado / Deep Sleep";
        bannerSwEl.className = "text-xs font-bold text-sky-200";
      }
      if (badgeLiveEl) {
        badgeLiveEl.textContent = "⚪ Smartwatch en Espera / Mostrando Histórico";
        badgeLiveEl.className = "bg-slate-200 text-slate-700 px-3 py-1 rounded-full text-xs font-bold";
      }
    }
  } catch (error) {
    console.warn("[pollSmartwatchLive]", error);
  } finally {
    isPollingSmartwatch = false;
  }
}

function populateAthleteSelectors() {
  const activeSelect = document.getElementById("select-active-athlete");
  const targetSelect = document.getElementById("activity-target-athlete");
  const liveSelect = document.getElementById("live-session-athlete");

  const optionsHtml = allAthletes.length === 0
    ? '<option value="">Sin atletas</option>'
    : allAthletes.map(athlete => `<option value="${athlete.name}">${athlete.name}</option>`).join("");

  if (activeSelect) activeSelect.innerHTML = optionsHtml;
  if (targetSelect) targetSelect.innerHTML = optionsHtml;
  if (liveSelect) liveSelect.innerHTML = optionsHtml;

  if (currentUser && currentUser.role === "athlete") {
    activeAthlete = currentUser.name;
  } else if (allAthletes.length > 0) {
    if (!activeAthlete || !allAthletes.some(a => a.name === activeAthlete)) {
      activeAthlete = allAthletes[0].name;
    }
  }

  if (activeSelect) activeSelect.value = activeAthlete;
  if (targetSelect) targetSelect.value = activeAthlete;
  if (liveSelect) liveSelect.value = activeAthlete;

  updateActiveAthleteData(activeAthlete);
}

function changeActiveAthlete(name) {
  activeAthlete = name;
  const targetSelect = document.getElementById("activity-target-athlete");
  const liveSelect = document.getElementById("live-session-athlete");
  if (targetSelect) targetSelect.value = name;
  if (liveSelect && !poolSessionState.active) liveSelect.value = name;
  updateActiveAthleteData(name);
}

function updateActiveAthleteData(name) {
  document.getElementById("stat-athlete-name").textContent = name || "--";
  document.getElementById("smartwatch-athlete-name").textContent = name || "--";
  document.getElementById("activities-title-label").textContent =
    (currentUser && currentUser.role === "athlete") ? "Mis Rutinas de Referencia" : "Rutinas Asignadas a: " + name;

  applySessionFilters();
  loadAssignedRoutines(name);
}

function applySessionFilters() {
  const styleFilter = document.getElementById("filter-session-style").value;
  const comparisonMode = document.getElementById("filter-comparison-mode").value;

  const athleteSessions = allSessions
    .filter(s => s.athlete === activeAthlete)
    .sort((a, b) => a.date.localeCompare(b.date));

  const totalMeters = athleteSessions.reduce((acc, s) => acc + (s.distance_m || 0), 0);
  const totalSeconds = athleteSessions.reduce((acc, s) => acc + (s.time_sec || 0), 0);
  const avgTurn = athleteSessions.length
    ? athleteSessions.reduce((acc, s) => acc + (s.turn_time ?? 0), 0) / athleteSessions.length
    : 0;
  const avgStrokeRate = athleteSessions.length
    ? athleteSessions.reduce((acc, s) => acc + Number(s.stroke_rate ?? 0), 0) / athleteSessions.length
    : 0;

  document.getElementById("stat-distance").textContent = `${totalMeters} m`;
  document.getElementById("stat-time").textContent = (totalSeconds / 60).toFixed(1) + " min";
  document.getElementById("stat-turn").textContent = avgTurn.toFixed(2) + " s";
  document.getElementById("stat-stroke-rate").textContent = avgStrokeRate.toFixed(1) + " spm";

  let filtered = athleteSessions.filter(s => styleFilter === "ALL" || s.style === styleFilter);

  if (comparisonMode === "prev") {
    filtered = filtered.slice(-2);
  } else if (comparisonMode === "last5") {
    filtered = filtered.slice(-5);
  }

  renderSessionsTable(filtered);
  renderComparisonChart(filtered);

  if (filtered.length > 0) {
    inspectSessionDetail(filtered[filtered.length - 1].id);
  } else {
    clearBiomechanicsView();
  }
}

function renderSessionsTable(sessions) {
  const tbody = document.getElementById("sessions-history-tbody");
  if (sessions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="p-4 text-center text-slate-400">No hay sesiones registradas para ${activeAthlete}.</td></tr>`;
    document.getElementById("comparison-summary-body").innerHTML = "Sin sesiones para comparar.";
    return;
  }

  tbody.innerHTML = sessions.slice().reverse().map(s => `
    <tr class="hover:bg-sky-50/60 transition cursor-pointer" onclick="inspectSessionDetail('${s.id}')">
      <td class="p-3 font-bold text-slate-900">${s.id} <span class="block text-[10px] text-slate-400 font-normal">${s.date}</span></td>
      <td class="p-3 font-bold text-indigo-700">${s.style} <span class="block text-[10px] text-emerald-700">${s.distance}</span></td>
      <td class="p-3 font-mono font-black text-slate-900">${s.time_sec.toFixed(2)} s <span class="block text-[10px] text-sky-700">${s.speed_ms.toFixed(2)} m/s</span></td>
      <td class="p-3 font-mono font-bold text-rose-700">${(s.turn_time ?? 0).toFixed(2)} s</td>
      <td class="p-3 font-mono font-bold text-emerald-700">${Number(s.stroke_rate ?? 0).toFixed(1)} spm</td>
      <td class="p-3 font-bold">${s.elbow_angle.phase_pull ?? s.elbow_angle.avg}° / ${s.shoulder_angle.avg}°</td>
      <td class="p-3 font-bold">${s.force_left.avg > 0 ? s.force_left.avg + "N" : "--"} / ${s.force_right.avg > 0 ? s.force_right.avg + "N" : "--"}</td>
      <td class="p-3 text-right space-x-1 whitespace-nowrap">
        <button onclick="event.stopPropagation(); exportSessionPdf('${s.id}')" class="bg-rose-100 hover:bg-rose-200 text-rose-800 px-2.5 py-1 rounded-lg font-bold text-[11px]">PDF</button>
        <button onclick="event.stopPropagation(); exportSessionExcelTable('${s.id}')" class="bg-emerald-100 hover:bg-emerald-200 text-emerald-800 px-2.5 py-1 rounded-lg font-bold text-[11px]">Excel</button>
      </td>
    </tr>
  `).join("");
}

function inspectSessionDetail(sessionId) {
  const athleteSessions = allSessions
    .filter(s => s.athlete === activeAthlete)
    .sort((a, b) => a.date.localeCompare(b.date));

  const index = athleteSessions.findIndex(s => s.id === sessionId);
  if (index === -1) return;

  const current = athleteSessions[index];
  const previous = index > 0 ? athleteSessions[index - 1] : null;
  selectedSession = current;

  const currentSpm = Number(current.stroke_rate ?? 0);
  const armAngle = current.elbow_angle.phase_pull ?? current.elbow_angle.avg;
  const summaryBody = document.getElementById("comparison-summary-body");
  if (previous) {
    const diffSpeed = (current.speed_ms - previous.speed_ms).toFixed(2);
    const diffTurn = ((current.turn_time ?? 0) - (previous.turn_time ?? 0)).toFixed(2);
    summaryBody.innerHTML = `
      <div class="font-bold text-sky-800">Sesión ${current.id} (${current.date}) vs. ${previous.id}</div>
      <div>• <strong>Prueba:</strong> ${current.style} (${current.distance}) — <strong>${currentSpm.toFixed(1)} spm</strong></div>
      <div>• <strong>Velocidad:</strong> ${current.speed_ms.toFixed(2)} m/s (<span class="${diffSpeed >= 0 ? "text-emerald-600" : "text-rose-600"} font-bold">${diffSpeed >= 0 ? "+" : ""}${diffSpeed} m/s</span>)</div>
      <div>• <strong>T. Vuelta:</strong> ${(current.turn_time ?? 0).toFixed(2)}s (${diffTurn}s)</div>
    `;
  } else {
    summaryBody.innerHTML = `
      <div class="font-bold text-sky-800">Sesión ${current.id} (${current.date})</div>
      <div>• <strong>Prueba:</strong> ${current.style} (${current.distance})</div>
      <div>• <strong>T. Vuelta:</strong> ${(current.turn_time ?? 0).toFixed(2)} s</div>
      <div>• <strong>Frecuencia:</strong> ${currentSpm.toFixed(1)} braz/min</div>
    `;
  }

  document.getElementById("sw-elbow-avg").textContent = `${armAngle}°`;
  document.getElementById("sw-wrist-avg").textContent = `${current.shoulder_angle.avg}°`;

  const leftAvg = current.force_left.avg || 0;
  const rightAvg = current.force_right.avg || 0;
  if (leftAvg > 0 && rightAvg === 0) {
    document.getElementById("sw-force-avg").textContent = `${leftAvg} N / --`;
  } else if (rightAvg > 0 && leftAvg === 0) {
    document.getElementById("sw-force-avg").textContent = `-- / ${rightAvg} N`;
  } else {
    document.getElementById("sw-force-avg").textContent = `${leftAvg} N / ${rightAvg} N`;
  }

  document.getElementById("ref-angle-entry").textContent = `${current.elbow_angle.phase_entry}°`;
  document.getElementById("ref-angle-pull").textContent = `${armAngle}°`;
  document.getElementById("ref-angle-wrist").textContent = `${current.shoulder_angle.avg}°`;
  document.getElementById("ref-angle-push").textContent = `${current.elbow_angle.phase_push}°`;

  updatePostureDiagrams(armAngle);

  renderSmartwatchCharts(
    current.force_left.strokes,
    current.force_right.strokes,
    [current.elbow_angle.phase_entry, armAngle, current.elbow_angle.phase_push],
    null,
    false
  );
}

function clearBiomechanicsView() {
  document.getElementById("sw-live-spm").textContent = "0.0 braz/min";
  document.getElementById("sw-elbow-avg").textContent = "0°";
  document.getElementById("sw-wrist-avg").textContent = "0°";
  document.getElementById("sw-force-avg").textContent = "0 N / 0 N";
  updatePostureDiagrams(0);
  renderSmartwatchCharts([0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0], [0, 0, 0], null, false);
}

function renderComparisonChart(sessions) {
  const context = document.getElementById("chartProgressComparison").getContext("2d");
  if (progressChartInstance) progressChartInstance.destroy();

  progressChartInstance = new Chart(context, {
    type: "bar",
    data: {
      labels: sessions.length ? sessions.map(s => `${s.id} (${s.date})`) : ["Sin sesiones"],
      datasets: [
        {
          label: "Frecuencia de Brazada (spm)",
          data: sessions.length ? sessions.map(s => Number(s.stroke_rate ?? 0)) : [0],
          backgroundColor: "#0284c7",
          borderRadius: 6,
          yAxisID: "y"
        },
        {
          label: "Ángulo de Brazo (°)",
          data: sessions.length ? sessions.map(s => s.elbow_angle.phase_pull ?? s.elbow_angle.avg) : [0],
          type: "line",
          borderColor: "#4f46e5",
          backgroundColor: "#4f46e5",
          tension: 0.3,
          yAxisID: "y1"
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        y: { type: "linear", position: "left", title: { display: true, text: "Frec. Brazada (spm)" } },
        y1: { type: "linear", position: "right", title: { display: true, text: "Ángulo de Brazo (°)" }, grid: { drawOnChartArea: false } }
      }
    }
  });
}

function renderSmartwatchCharts(forceLeft, forceRight, angles, wristAngles = null, isLive = false) {
  const liveLabels = Array.from({ length: LIVE_POINTS }, (_, i) =>
    i === LIVE_POINTS - 1 ? "Ahora" : `-${((LIVE_POINTS - 1 - i) * 0.1).toFixed(1)}s`
  );

  if (forceChartInstance) {
    forceChartInstance.data.labels = isLive
      ? liveLabels
      : ["Brazada 1", "Brazada 2", "Brazada 3", "Brazada 4", "Brazada 5", "Brazada 6"];
    forceChartInstance.data.datasets[0].data = forceLeft;
    forceChartInstance.data.datasets[1].data = forceRight;
    forceChartInstance.update("none");
  } else {
    const forceContext = document.getElementById("chartSmartwatchForce").getContext("2d");
    forceChartInstance = new Chart(forceContext, {
      type: "bar",
      data: {
        labels: isLive ? liveLabels : ["Brazada 1", "Brazada 2", "Brazada 3", "Brazada 4", "Brazada 5", "Brazada 6"],
        datasets: [
          { label: "Brazo Izquierdo (N)", data: forceLeft, backgroundColor: "#0284c7", borderRadius: 4 },
          { label: "Brazo Derecho (N)", data: forceRight, backgroundColor: "#059669", borderRadius: 4 }
        ]
      },
      options: { responsive: true, maintainAspectRatio: false, animation: false }
    });
  }

  const angleLabels = isLive
    ? liveLabels
    : ["Fase 1 (Entrada)", "Fase 2 (Ciclo Brazo)", "Fase 3 (Empuje)"];

  const angleDatasets = isLive
    ? [
        {
          label: "Brazo (0° - 360°)",
          data: angles,
          borderColor: "#6366f1",
          backgroundColor: "rgba(99, 102, 241, 0.12)",
          fill: true,
          tension: 0.15,
          pointRadius: 2,
          segment: {
            borderColor: (ctx) =>
              Math.abs(ctx.p1.parsed.y - ctx.p0.parsed.y) > 180 ? "transparent" : "#6366f1"
          }
        },
        {
          label: "Pron./Sup. Muñeca (°)",
          data: wristAngles || Array(LIVE_POINTS).fill(0),
          borderColor: "#0284c7",
          backgroundColor: "rgba(2, 132, 199, 0.08)",
          fill: false,
          tension: 0.15,
          pointRadius: 2,
          segment: {
            borderColor: (ctx) =>
              Math.abs(ctx.p1.parsed.y - ctx.p0.parsed.y) > 180 ? "transparent" : "#0284c7"
          }
        }
      ]
    : [
        {
          label: "Ángulo de Brazo (°)",
          data: angles,
          borderColor: "#6366f1",
          backgroundColor: "rgba(99, 102, 241, 0.12)",
          fill: true,
          tension: 0.25
        }
      ];

  const angleScales = {
    y: {
      min: -180,
      max: 360,
      ticks: { stepSize: 90, callback: (v) => `${v}°` }
    }
  };

  if (angleChartInstance) {
    angleChartInstance.data.labels = angleLabels;
    angleChartInstance.data.datasets = angleDatasets;
    angleChartInstance.options.scales = angleScales;
    angleChartInstance.update("none");
  } else {
    const angleContext = document.getElementById("chartSmartwatchAngle").getContext("2d");
    angleChartInstance = new Chart(angleContext, {
      type: "line",
      data: { labels: angleLabels, datasets: angleDatasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        scales: angleScales
      }
    });
  }
}

function openConfirmModalFromForm() {
  if (poolSessionState.active) {
    alert("Ya hay una sesión activa en la piscina. Finalízala antes de iniciar otra.");
    return;
  }
  const athlete = document.getElementById("live-session-athlete").value;
  const style = document.getElementById("live-session-style").value;
  const distance = document.getElementById("live-session-distance").value;
  openConfirmModal(athlete, style, distance, "Sesión Directa en Piscina");
}

function openConfirmModalFromRoutine(athlete, style, distance, title) {
  if (poolSessionState.active) {
    alert("Ya hay una sesión activa en la piscina. Finalízala antes de iniciar otra.");
    return;
  }
  openConfirmModal(athlete, style, distance, title);
}

function openConfirmModal(athlete, style, distance, title) {
  pendingSessionPayload = {
    athlete,
    style,
    distance,
    pool_length_m: selectedPoolLengthM,
    routine_title: title,
    coach: currentUser ? currentUser.name : "Coach"
  };
  document.getElementById("confirm-athlete").textContent = athlete;
  document.getElementById("confirm-style").textContent = style;
  document.getElementById("confirm-distance").textContent = `${distance} (Piscina ${selectedPoolLengthM} m)`;
  document.getElementById("confirm-title").textContent = title;
  const modal = document.getElementById("confirm-session-modal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
}

function closeConfirmModal() {
  const modal = document.getElementById("confirm-session-modal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  pendingSessionPayload = null;
}

async function confirmAndStartPoolSession() {
  if (!pendingSessionPayload) return;
  const startedStyle = pendingSessionPayload.style;
  const response = await fetch("/api/session/start", {
    method: "POST",
    headers: buildJsonHeaders(),
    body: JSON.stringify(pendingSessionPayload)
  });
  const data = await response.json();
  closeConfirmModal();

  if (data.status === "success") {
    prevSessionPadBCount = 0;
    prevSessionLaps = 0;
    if (startedStyle) {
      selectedStrokeStyle = normalizeSwimmingStyle(startedStyle);
      lastSyncedSessionStyle = startedStyle;
      localStorage.setItem(STROKE_STYLE_STORAGE_KEY, selectedStrokeStyle);
      syncStrokeStyleUi();
    }
    resetStrokeHistory();
    await pollPoolSessionStatus();
  } else {
    alert(data.message || "No se pudo iniciar la sesión.");
  }
}

async function finishActivePoolSession() {
  const currentSegmentsSnapshot = strokeSegments.map(seg => ({
    number: seg.number,
    route: seg.route,
    strokes: [...seg.strokes],
    active: false,
    startedAt: seg.startedAt,
    endedAt: seg.endedAt || Date.now(),
    pushForceN: Number(seg.pushForceN || 0),
    pushContactSec: Number(seg.pushContactSec || 0)
  }));

  const response = await fetch("/api/session/stop", {
    method: "POST",
    headers: buildJsonHeaders(),
    body: JSON.stringify({
      pool_length_m: selectedPoolLengthM,
      style: selectedStrokeStyle,
      stroke_segments: currentSegmentsSnapshot
    })
  });
  const data = await response.json();
  if (data.status === "success") {
    if (data.session && data.session.id) {
      saveStrokeSegmentsForSession(data.session.id, currentSegmentsSnapshot, selectedPoolLengthM, selectedStrokeStyle);
    }
    alert(`Sesión finalizada y guardada para ${data.session.athlete} (${data.session.style} - ${data.session.distance}) en ${data.session.time_sec} s.`);
    const sessionsRes = await fetch("/api/sessions");
    allSessions = await sessionsRes.json();
    await pollPoolSessionStatus();
    updateActiveAthleteData(activeAthlete);
    renderLeaderboard();
  }
}

async function pollPoolSessionStatus() {
  try {
    const response = await fetch("/api/session/status", { cache: "no-store" });
    poolSessionState = await response.json();
    updatePoolSessionUi();
  } catch (error) {
    console.warn("[pollPoolSessionStatus]", error);
  }
}

function updatePoolSessionUi() {
  const dotEl = document.getElementById("live-indicator-dot");
  const statusTextEl = document.getElementById("status-text");
  const metaTextEl = document.getElementById("banner-session-meta");
  const activeBoxEl = document.getElementById("active-session-box");
  const startBtnEl = document.getElementById("btn-open-confirm-session");
  const badgeEl = document.getElementById("pool-control-badge");

  if (poolSessionState.active) {
    // Sincroniza automáticamente el estilo de la sesión activa la primera vez que se detecta
    if (poolSessionState.style && poolSessionState.style !== lastSyncedSessionStyle) {
      lastSyncedSessionStyle = poolSessionState.style;
      selectedStrokeStyle = normalizeSwimmingStyle(poolSessionState.style);
      localStorage.setItem(STROKE_STYLE_STORAGE_KEY, selectedStrokeStyle);
      syncStrokeStyleUi();
      renderStrokeHistory();
    }

    dotEl.className = "w-3.5 h-3.5 rounded-full bg-emerald-400 animate-ping";
    statusTextEl.textContent = `🟢 CAPTURANDO EN PISCINA: ${poolSessionState.athlete} (${poolSessionState.routine_title || "Sesión activa"})`;
    metaTextEl.textContent = `${poolSessionState.distance} • ${poolSessionState.style} • Piscina ${selectedPoolLengthM} m`;
    if (activeBoxEl) activeBoxEl.classList.remove("hidden");
    if (startBtnEl) {
      startBtnEl.disabled = true;
      startBtnEl.classList.add("opacity-50", "cursor-not-allowed");
    }
    if (badgeEl) {
      badgeEl.textContent = "Sesión en Curso (Bloqueada)";
      badgeEl.className = "bg-amber-100 text-amber-800 px-3 py-1 rounded-full text-xs font-black";
    }
    const infoEl = document.getElementById("active-session-info");
    if (infoEl) {
      infoEl.textContent = `Atleta: ${poolSessionState.athlete} | Estilo: ${poolSessionState.style} | Distancia: ${poolSessionState.distance} | Piscina: ${selectedPoolLengthM} m`;
    }

    if (!ascendingTimerInterval) {
      ascendingTimerInterval = setInterval(updateAscendingStopwatch, 10);
    }

    const pad2SplitEl = document.getElementById("pad2-ab-split");
    const pad2AbMetaEl = document.getElementById("pad2-ab-meta");
    const padBCount = Number(poolSessionState.pad_b_count || 0);
    const laps = Number(poolSessionState.laps || 0);
    const lastAbSplit = Number(poolSessionState.last_ab_split || 0);
    const liveAbSpeed = lastAbSplit > 0
      ? (selectedPoolLengthM / lastAbSplit)
      : Number(poolSessionState.live_ab_speed_ms || 0);

    // Respaldo automático de cambio de tramo con los contadores de sesión (Punto B y Punto A)
    if (padBCount > prevSessionPadBCount) {
      handlePlatformTouchForStrokes("B", latestPad2Push.forceN, latestPad2Push.contactSec);
    } else if (laps > prevSessionLaps) {
      handlePlatformTouchForStrokes("A", latestPad1Push.forceN, latestPad1Push.contactSec);
    }
    prevSessionPadBCount = padBCount;
    prevSessionLaps = laps;

    if (pad2SplitEl) pad2SplitEl.textContent = `${lastAbSplit.toFixed(3)} s`;
    if (pad2AbMetaEl) {
      pad2AbMetaEl.textContent = padBCount > 0
        ? `Parcial #${padBCount} (${selectedPoolLengthM} m) | Vel A→B: ${liveAbSpeed.toFixed(2)} m/s`
        : `En curso (${selectedPoolLengthM} m): esperando toque en Punto B`;
    }
  } else {
    lastSyncedSessionStyle = "";
    prevSessionPadBCount = 0;
    prevSessionLaps = 0;
    dotEl.className = "w-3.5 h-3.5 rounded-full bg-amber-400";
    statusTextEl.textContent = "⚪ Sin sesión activa en piscina (Esperando inicio del Coach)";
    metaTextEl.textContent = "--";
    document.getElementById("banner-stopwatch").textContent = "00:00.000";
    const coachTimerEl = document.getElementById("coach-ascending-timer");
    if (coachTimerEl) coachTimerEl.textContent = "00:00.000";
    if (activeBoxEl) activeBoxEl.classList.add("hidden");
    if (startBtnEl) {
      startBtnEl.disabled = false;
      startBtnEl.classList.remove("opacity-50", "cursor-not-allowed");
    }
    if (badgeEl) {
      badgeEl.textContent = "Piscina Libre";
      badgeEl.className = "bg-emerald-100 text-emerald-800 px-3 py-1 rounded-full text-xs font-black";
    }
    if (ascendingTimerInterval) {
      clearInterval(ascendingTimerInterval);
      ascendingTimerInterval = null;
    }
  }
}

function updateAscendingStopwatch() {
  if (!poolSessionState.active || !poolSessionState.start_timestamp) return;
  const totalMs = Math.max(0, Math.floor(Date.now() - (poolSessionState.start_timestamp * 1000)));
  const minutes = Math.floor(totalMs / 60000);
  const seconds = Math.floor((totalMs % 60000) / 1000);
  const millis = totalMs % 1000;
  const formatted = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
  document.getElementById("banner-stopwatch").textContent = formatted;
  const coachTimerEl = document.getElementById("coach-ascending-timer");
  if (coachTimerEl) coachTimerEl.textContent = formatted;
}

function publishRoutine() {
  const targetAthlete = document.getElementById("activity-target-athlete").value;
  const style = document.getElementById("activity-style").value;
  const distance = document.getElementById("activity-distance").value;
  const title = document.getElementById("activity-title").value.trim();
  const description = document.getElementById("activity-description").value.trim();

  if (!title || !description || !targetAthlete) {
    alert("Completa el título y las indicaciones técnicas de la rutina.");
    return;
  }

  fetch("/api/activities/add", {
    method: "POST",
    headers: buildJsonHeaders(),
    body: JSON.stringify({
      athlete: targetAthlete,
      style,
      distance,
      title,
      desc: description,
      assigned_by: currentUser ? currentUser.name : "Entrenador"
    })
  }).then(res => res.json()).then(data => {
    if (data.status === "success") {
      document.getElementById("activity-title").value = "";
      document.getElementById("activity-description").value = "";
      loadAssignedRoutines(targetAthlete);
    }
  });
}

function loadAssignedRoutines(athleteName) {
  if (!athleteName) return;
  fetch("/api/activities/" + encodeURIComponent(athleteName))
    .then(res => res.json())
    .then(routines => {
      const isCoachOrAdmin = currentUser && (currentUser.role === "coach" || currentUser.role === "admin");
      const container = document.getElementById("activities-list-container");
      if (routines.length === 0) {
        container.innerHTML = '<div class="text-xs text-slate-400 bg-slate-50 p-4 rounded-xl">No hay rutinas de referencia asignadas para este atleta.</div>';
        return;
      }
      container.innerHTML = routines.map(item => {
        const actionHtml = isCoachOrAdmin
          ? `<button onclick="openConfirmModalFromRoutine('${athleteName}', '${item.style}', '${item.distance}', '${item.title}')" class="bg-emerald-600 hover:bg-emerald-700 text-white font-black px-3.5 py-1.5 rounded-xl text-xs shadow flex items-center gap-1.5">
               <i data-lucide="play" class="w-3.5 h-3.5"></i> Iniciar en Piscina desde esta Rutina
             </button>`
          : `<span class="bg-slate-200 text-slate-700 px-3 py-1 rounded-full font-bold text-[11px]">📋 Referencia de Entrenamiento (Inicio controlado por el Coach)</span>`;

        return `
          <div class="bg-sky-50/70 p-4 rounded-2xl border border-sky-100 text-xs space-y-2">
            <div class="flex flex-wrap justify-between items-center gap-2">
              <span class="font-black text-sky-900 text-sm">${item.title}</span>
              <div class="flex gap-2">
                <span class="bg-indigo-100 text-indigo-800 px-2.5 py-0.5 rounded-full font-bold">🏊‍♂️ ${item.style}</span>
                <span class="bg-emerald-100 text-emerald-800 px-2.5 py-0.5 rounded-full font-bold">📏 ${item.distance}</span>
              </div>
            </div>
            <p class="text-slate-600">${item.desc}</p>
            <div class="flex flex-wrap justify-between items-center pt-2 border-t border-sky-100 gap-2">
              <span class="text-[10px] text-slate-400">Asignada por: ${item.assigned_by} (${item.date || "Hoy"})</span>
              ${actionHtml}
            </div>
          </div>
        `;
      }).join("");
      lucide.createIcons();
    });
}

function renderLeaderboard() {
  const selectedStyle = document.getElementById("rank-filter-style").value;
  const selectedDistance = document.getElementById("rank-filter-distance").value;
  const container = document.getElementById("leaderboard-list-container");

  const matchingSessions = allSessions.filter(s => s.style === selectedStyle && s.distance === selectedDistance);

  const bestByAthlete = {};
  matchingSessions.forEach(session => {
    if (!bestByAthlete[session.athlete] || session.time_sec < bestByAthlete[session.athlete].time_sec) {
      bestByAthlete[session.athlete] = session;
    }
  });

  const ranked = Object.values(bestByAthlete).sort((a, b) => a.time_sec - b.time_sec);

  if (ranked.length === 0) {
    container.innerHTML = `<div class="p-6 text-center text-xs text-slate-400 bg-slate-50 rounded-2xl border">Aún no existen tiempos registrados para <strong>${selectedStyle} — ${selectedDistance}</strong>.</div>`;
    return;
  }

  const medals = ["🥇", "🥈", "🥉"];
  container.innerHTML = ranked.map((item, idx) => `
    <div class="flex items-center justify-between p-3.5 rounded-2xl bg-slate-50 border text-xs">
      <div class="flex items-center gap-3">
        <span class="text-base font-black w-6 text-center">${medals[idx] || (idx + 1) + "º"}</span>
        <div>
          <div class="font-black text-slate-900 text-sm">${item.athlete}</div>
          <div class="text-[10px] text-slate-400 font-semibold">${item.style} • ${item.distance} • Fecha: ${item.date}</div>
        </div>
      </div>
      <div class="text-right">
        <span class="font-mono text-sky-700 font-black text-sm">${item.time_sec.toFixed(2)} s</span>
        <span class="block text-[10px] text-emerald-700 font-bold">${item.speed_ms.toFixed(2)} m/s (${Number(item.stroke_rate ?? 0).toFixed(1)} spm)</span>
      </div>
    </div>
  `).join("");
}

function switchAuthMode(mode) {
  authMode = mode;
  document.getElementById("auth-error-box").classList.add("hidden");
  document.getElementById("auth-success-box").classList.add("hidden");

  if (mode === "welcome") {
    document.getElementById("login-screen-welcome").classList.remove("hidden");
    document.getElementById("login-screen-form").classList.add("hidden");
    return;
  }

  document.getElementById("login-screen-welcome").classList.add("hidden");
  document.getElementById("login-screen-form").classList.remove("hidden");

  if (mode === "recover") {
    document.getElementById("form-main-title").textContent = "Recuperación de Cuenta";
    document.getElementById("auth-form").classList.add("hidden");
    document.getElementById("recover-form").classList.remove("hidden");
    document.getElementById("recover-step-1").classList.remove("hidden");
    document.getElementById("recover-step-2").classList.add("hidden");
  } else {
    document.getElementById("auth-form").classList.remove("hidden");
    document.getElementById("recover-form").classList.add("hidden");
    if (mode === "register") {
      document.getElementById("form-main-title").textContent = "Registro de Nuevo Usuario";
      document.getElementById("field-name-container").classList.remove("hidden");
      document.getElementById("forgot-password-link").classList.add("hidden");
      document.getElementById("auth-submit-btn").textContent = "Validar Correo y Crear Cuenta";
    } else {
      document.getElementById("form-main-title").textContent = "Iniciar Sesión";
      document.getElementById("field-name-container").classList.add("hidden");
      document.getElementById("forgot-password-link").classList.remove("hidden");
      document.getElementById("auth-submit-btn").textContent = "Entrar";
    }
  }
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  const email = document.getElementById("input-email").value.trim();
  const password = document.getElementById("input-password").value.trim();
  const role = document.getElementById("input-role").value;
  const name = document.getElementById("input-name").value.trim();
  const errorBox = document.getElementById("auth-error-box");
  errorBox.classList.add("hidden");

  const endpoint = authMode === "register" ? "/api/register" : "/api/login";

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: buildJsonHeaders(),
      body: JSON.stringify({ name, email, password, role })
    });
    const result = await response.json();

    if (result.status === "success") {
      localStorage.setItem("sw_user_session", JSON.stringify(result.user));
      location.reload();
    } else {
      errorBox.textContent = result.message || "Credenciales inválidas.";
      errorBox.classList.remove("hidden");
    }
  } catch (error) {
    errorBox.textContent = "Error de conexión con el servidor.";
    errorBox.classList.remove("hidden");
  }
}

async function handleRecoverRequest(event) {
  event.preventDefault();
  const email = document.getElementById("recover-email").value.trim();
  const errorBox = document.getElementById("auth-error-box");
  const successBox = document.getElementById("auth-success-box");
  const sendBtn = document.getElementById("recover-send-btn");

  errorBox.classList.add("hidden");
  successBox.classList.add("hidden");
  sendBtn.disabled = true;
  sendBtn.textContent = "Enviando código...";

  try {
    const response = await fetch("/api/recover/request", {
      method: "POST",
      headers: buildJsonHeaders(),
      body: JSON.stringify({ email })
    });
    const data = await response.json();

    if (data.status === "success") {
      successBox.textContent = data.message;
      successBox.classList.remove("hidden");
      document.getElementById("recover-step-1").classList.add("hidden");
      document.getElementById("recover-step-2").classList.remove("hidden");
    } else {
      errorBox.textContent = data.message || "No se pudo enviar el código.";
      errorBox.classList.remove("hidden");
    }
  } catch (error) {
    errorBox.textContent = "Error de conexión al enviar el código.";
    errorBox.classList.remove("hidden");
  } finally {
    sendBtn.disabled = false;
    sendBtn.textContent = "Enviar Código de Verificación";
  }
}

async function handleRecoverConfirm(event) {
  event.preventDefault();
  const email = document.getElementById("recover-email").value.trim();
  const code = document.getElementById("recover-code").value.trim();
  const newPassword = document.getElementById("recover-new-password").value.trim();
  const errorBox = document.getElementById("auth-error-box");
  const successBox = document.getElementById("auth-success-box");

  errorBox.classList.add("hidden");
  successBox.classList.add("hidden");

  try {
    const response = await fetch("/api/recover/confirm", {
      method: "POST",
      headers: buildJsonHeaders(),
      body: JSON.stringify({ email, code, new_password: newPassword })
    });
    const data = await response.json();

    if (data.status === "success") {
      successBox.textContent = data.message;
      successBox.classList.remove("hidden");
      document.getElementById("recover-code").value = "";
      document.getElementById("recover-new-password").value = "";
      setTimeout(() => switchAuthMode("login"), 2000);
    } else {
      errorBox.textContent = data.message || "Código inválido o expirado.";
      errorBox.classList.remove("hidden");
    }
  } catch (error) {
    errorBox.textContent = "Error de conexión al verificar el código.";
    errorBox.classList.remove("hidden");
  }
}

function applyUserData(user) {
  const roleLabels = { coach: "Entrenador (Coach)", athlete: "Atleta / Nadador", admin: "Administrador" };
  document.getElementById("nav-username").textContent = user.name;
  document.getElementById("nav-userrole").textContent = roleLabels[user.role] || user.role;
  document.getElementById("profile-name").textContent = user.name;
  document.getElementById("profile-email").textContent = user.email;
  document.getElementById("profile-role-text").textContent = roleLabels[user.role] || user.role;

  const initials = user.name.split(" ").map(part => part[0]).join("").substring(0, 2).toUpperCase();
  document.getElementById("profile-initials").textContent = initials;

  if (user.role === "coach" || user.role === "admin") {
    const selectorContainer = document.getElementById("coach-athlete-selector-container");
    selectorContainer.classList.remove("hidden");
    selectorContainer.classList.add("flex");
    document.getElementById("coach-pool-control-panel").classList.remove("hidden");
    document.getElementById("coach-activity-assignment").classList.remove("hidden");
  } else {
    activeAthlete = user.name;
  }

  if (user.role === "admin") {
    document.getElementById("admin-management-panel").classList.remove("hidden");
  }
}

async function loadAdminOverview() {
  const response = await fetch("/api/admin/users");
  if (!response.ok) return;
  const data = await response.json();
  const container = document.getElementById("admin-users-summary");
  container.innerHTML = `
    <div class="bg-slate-50 p-4 rounded-2xl border">
      <div class="font-black text-indigo-700 uppercase mb-2">Administradores (${data.admins.length})</div>
      ${data.admins.map(u => `<div class="py-1 border-b text-slate-700"><strong>${u.name}</strong><br><span class="text-slate-400">${u.email}</span></div>`).join("")}
    </div>
    <div class="bg-slate-50 p-4 rounded-2xl border">
      <div class="font-black text-sky-700 uppercase mb-2">Coaches (${data.coaches.length})</div>
      ${data.coaches.map(u => `<div class="py-1 border-b text-slate-700"><strong>${u.name}</strong><br><span class="text-slate-400">${u.email}</span></div>`).join("")}
    </div>
    <div class="bg-slate-50 p-4 rounded-2xl border">
      <div class="font-black text-emerald-700 uppercase mb-2">Atletas Registrados (${data.athletes.length})</div>
      ${data.athletes.map(u => `<div class="py-1 border-b text-slate-700"><strong>${u.name}</strong><br><span class="text-slate-400">${u.email}</span></div>`).join("")}
    </div>
  `;
}

function switchTab(tabName) {
  ["progress", "smartwatch", "activities", "profile", "leaderboard"].forEach(tab => {
    document.getElementById("tab-content-" + tab).classList.add("hidden");
    document.getElementById("tab-btn-" + tab).classList.remove("active");
  });
  document.getElementById("tab-content-" + tabName).classList.remove("hidden");
  document.getElementById("tab-btn-" + tabName).classList.add("active");
}

async function logout() {
  try {
    await fetch("/api/logout", {
      method: "POST",
      headers: buildJsonHeaders()
    });
  } catch (error) {
    console.warn("[logout]", error);
  }
  localStorage.removeItem("sw_user_session");
  location.reload();
}
