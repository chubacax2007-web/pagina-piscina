// =========================================================================
// SWiiTroom — Histórico Completo PostgreSQL, Comparador Libre (A vs. B)
// y Descargas de Base de Datos (CSV / Excel / PDF / Telemetría Cruda)
// =========================================================================

let freeCompareIdA = "";
let freeCompareIdB = "";

function getComparableSessionsPool() {
  const includeAllAthletes = Boolean(
    document.getElementById("filter-all-athletes-compare") &&
    document.getElementById("filter-all-athletes-compare").checked
  );
  const styleFilter = document.getElementById("filter-session-style")
    ? document.getElementById("filter-session-style").value
    : "ALL";

  return (allSessions || [])
    .filter(s => (includeAllAthletes || s.athlete === activeAthlete))
    .filter(s => styleFilter === "ALL" || s.style === styleFilter)
    .sort((a, b) => (a.date || "").localeCompare(b.date || "") || (a.id || "").localeCompare(b.id || ""));
}

function formatSessionOptionLabel(s) {
  const rawTag = s.telemetry_count > 0 ? ` • ${s.telemetry_count} muestras` : "";
  return `${s.id} | ${s.date} | ${s.athlete} | ${s.style} ${s.distance} (${Number(s.time_sec || 0).toFixed(2)}s)${rawTag}`;
}

function refreshFreeComparatorSelectors() {
  const selectA = document.getElementById("compare-select-a");
  const selectB = document.getElementById("compare-select-b");
  if (!selectA || !selectB) return;

  const pool = getComparableSessionsPool();
  if (pool.length === 0) {
    const emptyOpt = '<option value="">Sin entrenamientos disponibles</option>';
    selectA.innerHTML = emptyOpt;
    selectB.innerHTML = emptyOpt;
    freeCompareIdA = "";
    freeCompareIdB = "";
    renderFreeComparisonTable();
    return;
  }

  const orderedNewest = pool.slice().reverse();
  const optionsHtml = orderedNewest
    .map(s => `<option value="${s.id}">${formatSessionOptionLabel(s)}</option>`)
    .join("");

  selectA.innerHTML = optionsHtml;
  selectB.innerHTML = optionsHtml;

  const ids = pool.map(s => s.id);
  if (!freeCompareIdB || !ids.includes(freeCompareIdB)) {
    freeCompareIdB = orderedNewest[0].id;
  }
  if (!freeCompareIdA || !ids.includes(freeCompareIdA)) {
    freeCompareIdA = orderedNewest.length > 1 ? orderedNewest[1].id : orderedNewest[0].id;
  }

  selectA.value = freeCompareIdA;
  selectB.value = freeCompareIdB;
  renderFreeComparisonTable();
}

function handleFreeCompareChange() {
  const selectA = document.getElementById("compare-select-a");
  const selectB = document.getElementById("compare-select-b");
  if (selectA) freeCompareIdA = selectA.value;
  if (selectB) freeCompareIdB = selectB.value;

  const modeEl = document.getElementById("filter-comparison-mode");
  if (modeEl && modeEl.value !== "custom") {
    modeEl.value = "custom";
  }

  renderFreeComparisonTable();
  const sessA = allSessions.find(s => s.id === freeCompareIdA);
  const sessB = allSessions.find(s => s.id === freeCompareIdB);
  if (sessA && sessB) {
    renderFreeComparisonChart(sessA, sessB);
    renderFreeComparisonSummary(sessA, sessB);
  }
}

function selectForComparison(slot, sessionId) {
  if (slot === "A") {
    freeCompareIdA = sessionId;
  } else {
    freeCompareIdB = sessionId;
  }
  const modeEl = document.getElementById("filter-comparison-mode");
  if (modeEl) modeEl.value = "custom";

  applySessionFilters();
  const panel = document.getElementById("free-comparator-panel");
  if (panel) panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function swapComparedSessions() {
  const tmp = freeCompareIdA;
  freeCompareIdA = freeCompareIdB;
  freeCompareIdB = tmp;
  const modeEl = document.getElementById("filter-comparison-mode");
  if (modeEl) modeEl.value = "custom";
  applySessionFilters();
}

function buildComparisonMetricsRows(sA, sB) {
  const armA = Number((sA.elbow_angle && (sA.elbow_angle.phase_pull ?? sA.elbow_angle.avg)) || 0);
  const armB = Number((sB.elbow_angle && (sB.elbow_angle.phase_pull ?? sB.elbow_angle.avg)) || 0);
  const wristA = Number((sA.shoulder_angle && sA.shoulder_angle.avg) || 0);
  const wristB = Number((sB.shoulder_angle && sB.shoulder_angle.avg) || 0);
  const fLeftA = Number((sA.force_left && sA.force_left.avg) || 0);
  const fLeftB = Number((sB.force_left && sB.force_left.avg) || 0);
  const fRightA = Number((sA.force_right && sA.force_right.avg) || 0);
  const fRightB = Number((sB.force_right && sB.force_right.avg) || 0);

  return [
    { label: "Tiempo Total", a: Number(sA.time_sec || 0), b: Number(sB.time_sec || 0), unit: "s", decimals: 2, lowerIsBetter: true },
    { label: "Velocidad Media", a: Number(sA.speed_ms || 0), b: Number(sB.speed_ms || 0), unit: "m/s", decimals: 2, lowerIsBetter: false },
    { label: "Parcial 50m", a: Number(sA.split_50m || 0), b: Number(sB.split_50m || 0), unit: "s", decimals: 2, lowerIsBetter: true },
    { label: "Tiempo de Vuelta", a: Number(sA.turn_time || 0), b: Number(sB.turn_time || 0), unit: "s", decimals: 2, lowerIsBetter: true },
    { label: "Frecuencia de Brazada", a: Number(sA.stroke_rate || 0), b: Number(sB.stroke_rate || 0), unit: "spm", decimals: 1, lowerIsBetter: false },
    { label: "Velocidad Salida (Plat. 1)", a: Number(sA.takeoff_speed_ms || 0), b: Number(sB.takeoff_speed_ms || 0), unit: "m/s", decimals: 2, lowerIsBetter: false },
    { label: "Fuerza Impulso (Plat. 1)", a: Number(sA.pad1_peak_n || 0), b: Number(sB.pad1_peak_n || 0), unit: "N", decimals: 1, lowerIsBetter: false },
    { label: "Ángulo de Brazo", a: armA, b: armB, unit: "°", decimals: 0, lowerIsBetter: null },
    { label: "Rotación de Muñeca", a: wristA, b: wristB, unit: "°", decimals: 0, lowerIsBetter: null },
    { label: "Fuerza Brazo Izquierdo", a: fLeftA, b: fLeftB, unit: "N", decimals: 0, lowerIsBetter: false },
    { label: "Fuerza Brazo Derecho", a: fRightA, b: fRightB, unit: "N", decimals: 0, lowerIsBetter: false }
  ];
}

function renderFreeComparisonTable() {
  const wrap = document.getElementById("free-comparison-table-wrap");
  const tbody = document.getElementById("free-comparison-tbody");
  const colA = document.getElementById("cmp-col-a");
  const colB = document.getElementById("cmp-col-b");
  if (!wrap || !tbody) return;

  const sA = allSessions.find(s => s.id === freeCompareIdA);
  const sB = allSessions.find(s => s.id === freeCompareIdB);
  if (!sA || !sB) {
    wrap.classList.add("hidden");
    return;
  }

  wrap.classList.remove("hidden");
  if (colA) colA.textContent = `A: ${sA.id} (${sA.date} • ${sA.athlete})`;
  if (colB) colB.textContent = `B: ${sB.id} (${sB.date} • ${sB.athlete})`;

  const rows = buildComparisonMetricsRows(sA, sB);
  tbody.innerHTML = rows.map(r => {
    const diff = r.b - r.a;
    const sign = diff > 0 ? "+" : "";
    const pct = r.a !== 0 ? ` (${sign}${((diff / Math.abs(r.a)) * 100).toFixed(1)}%)` : "";
    let colorClass = "text-slate-600";
    if (r.lowerIsBetter === true && diff !== 0) {
      colorClass = diff < 0 ? "text-emerald-600" : "text-rose-600";
    } else if (r.lowerIsBetter === false && diff !== 0) {
      colorClass = diff > 0 ? "text-emerald-600" : "text-rose-600";
    }
    return `
      <tr class="hover:bg-slate-50">
        <td class="p-2.5 font-bold text-slate-800">${r.label}</td>
        <td class="p-2.5 font-mono text-sky-900">${r.a.toFixed(r.decimals)} ${r.unit}</td>
        <td class="p-2.5 font-mono text-indigo-900">${r.b.toFixed(r.decimals)} ${r.unit}</td>
        <td class="p-2.5 font-mono font-black text-right ${colorClass}">${sign}${diff.toFixed(r.decimals)} ${r.unit}${pct}</td>
      </tr>
    `;
  }).join("");
}

function renderFreeComparisonSummary(sA, sB) {
  const summaryBody = document.getElementById("comparison-summary-body");
  if (!summaryBody) return;

  const diffTime = (Number(sB.time_sec || 0) - Number(sA.time_sec || 0)).toFixed(2);
  const diffSpeed = (Number(sB.speed_ms || 0) - Number(sA.speed_ms || 0)).toFixed(2);
  const diffSpm = (Number(sB.stroke_rate || 0) - Number(sA.stroke_rate || 0)).toFixed(1);

  summaryBody.innerHTML = `
    <div class="font-black text-sky-800">Comparativa Libre: ${sA.id} vs. ${sB.id}</div>
    <div>• <strong>A:</strong> ${sA.athlete} — ${sA.style} ${sA.distance} (${sA.date})</div>
    <div>• <strong>B:</strong> ${sB.athlete} — ${sB.style} ${sB.distance} (${sB.date})</div>
    <div>• <strong>Δ Tiempo:</strong> <span class="${Number(diffTime) <= 0 ? "text-emerald-600" : "text-rose-600"} font-bold">${Number(diffTime) >= 0 ? "+" : ""}${diffTime} s</span></div>
    <div>• <strong>Δ Velocidad:</strong> <span class="${Number(diffSpeed) >= 0 ? "text-emerald-600" : "text-rose-600"} font-bold">${Number(diffSpeed) >= 0 ? "+" : ""}${diffSpeed} m/s</span></div>
    <div>• <strong>Δ Frecuencia:</strong> <strong>${Number(diffSpm) >= 0 ? "+" : ""}${diffSpm} spm</strong></div>
  `;
}

function renderFreeComparisonChart(sA, sB) {
  const canvas = document.getElementById("chartProgressComparison");
  if (!canvas) return;
  const context = canvas.getContext("2d");
  if (progressChartInstance) progressChartInstance.destroy();

  const armA = Number((sA.elbow_angle && (sA.elbow_angle.phase_pull ?? sA.elbow_angle.avg)) || 0);
  const armB = Number((sB.elbow_angle && (sB.elbow_angle.phase_pull ?? sB.elbow_angle.avg)) || 0);
  const forceA = Math.max(Number((sA.force_left && sA.force_left.avg) || 0), Number((sA.force_right && sA.force_right.avg) || 0));
  const forceB = Math.max(Number((sB.force_left && sB.force_left.avg) || 0), Number((sB.force_right && sB.force_right.avg) || 0));

  progressChartInstance = new Chart(context, {
    type: "bar",
    data: {
      labels: ["Tiempo (s)", "Velocidad (m/s ×10)", "Frecuencia (spm)", "Ángulo Brazo (°)", "Fuerza Activa (N / 10)"],
      datasets: [
        {
          label: `A: ${sA.id} (${sA.date})`,
          data: [
            Number(sA.time_sec || 0),
            Number((Number(sA.speed_ms || 0) * 10).toFixed(2)),
            Number(sA.stroke_rate || 0),
            armA,
            Number((forceA / 10).toFixed(1))
          ],
          backgroundColor: "#0284c7",
          borderRadius: 6
        },
        {
          label: `B: ${sB.id} (${sB.date})`,
          data: [
            Number(sB.time_sec || 0),
            Number((Number(sB.speed_ms || 0) * 10).toFixed(2)),
            Number(sB.stroke_rate || 0),
            armB,
            Number((forceB / 10).toFixed(1))
          ],
          backgroundColor: "#4f46e5",
          borderRadius: 6
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { position: "top" } }
    }
  });
}

// Sobrescribe applySessionFilters para búsqueda, contador BD y Comparador Libre A vs. B
function applySessionFilters() {
  const styleFilter = document.getElementById("filter-session-style").value;
  const comparisonMode = document.getElementById("filter-comparison-mode").value;
  const searchQuery = ((document.getElementById("filter-session-search") && document.getElementById("filter-session-search").value) || "").trim().toLowerCase();

  const dbBadge = document.getElementById("db-sessions-count-badge");
  if (dbBadge) {
    dbBadge.textContent = `BD PostgreSQL: ${allSessions.length} entrenamientos totales`;
  }

  const athleteSessions = allSessions
    .filter(s => s.athlete === activeAthlete)
    .sort((a, b) => (a.date || "").localeCompare(b.date || "") || (a.id || "").localeCompare(b.id || ""));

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
  if (searchQuery) {
    filtered = filtered.filter(s =>
      `${s.id} ${s.date} ${s.athlete} ${s.style} ${s.distance}`.toLowerCase().includes(searchQuery)
    );
  }

  if (comparisonMode === "prev") {
    filtered = filtered.slice(-2);
  } else if (comparisonMode === "last5") {
    filtered = filtered.slice(-5);
  }

  refreshFreeComparatorSelectors();
  renderSessionsTable(filtered);

  if (comparisonMode === "custom") {
    const sessA = allSessions.find(s => s.id === freeCompareIdA);
    const sessB = allSessions.find(s => s.id === freeCompareIdB);
    if (sessA && sessB) {
      renderFreeComparisonChart(sessA, sessB);
      renderFreeComparisonSummary(sessA, sessB);
      return;
    }
  }

  renderComparisonChart(filtered);
  if (filtered.length > 0) {
    inspectSessionDetail(filtered[filtered.length - 1].id);
  } else {
    clearBiomechanicsView();
  }
}

// Sobrescribe renderSessionsTable con botones A / B, PDF, Excel y CSV Crudo de PostgreSQL
function renderSessionsTable(sessions) {
  const tbody = document.getElementById("sessions-history-tbody");
  if (!tbody) return;

  if (sessions.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="p-4 text-center text-slate-400">No hay sesiones registradas para ${activeAthlete}.</td></tr>`;
    document.getElementById("comparison-summary-body").innerHTML = "Sin sesiones para comparar.";
    return;
  }

  tbody.innerHTML = sessions.slice().reverse().map(s => {
    const isA = s.id === freeCompareIdA;
    const isB = s.id === freeCompareIdB;
    const rawCount = Number(s.telemetry_count || 0);
    const rawBadge = rawCount > 0
      ? `<span class="block text-[9px] text-emerald-700 font-bold">${rawCount} muestras BD</span>`
      : "";

    return `
      <tr class="hover:bg-sky-50/60 transition cursor-pointer" onclick="inspectSessionDetail('${s.id}')">
        <td class="p-3 font-bold text-slate-900">${s.id} <span class="block text-[10px] text-slate-400 font-normal">${s.date}</span>${rawBadge}</td>
        <td class="p-3 font-bold text-indigo-700">${s.style} <span class="block text-[10px] text-emerald-700">${s.distance}</span></td>
        <td class="p-3 font-mono font-black text-slate-900">${Number(s.time_sec || 0).toFixed(2)} s <span class="block text-[10px] text-sky-700">${Number(s.speed_ms || 0).toFixed(2)} m/s</span></td>
        <td class="p-3 font-mono font-bold text-rose-700">${Number(s.turn_time ?? 0).toFixed(2)} s</td>
        <td class="p-3 font-mono font-bold text-emerald-700">${Number(s.stroke_rate ?? 0).toFixed(1)} spm</td>
        <td class="p-3 font-bold">${(s.elbow_angle && (s.elbow_angle.phase_pull ?? s.elbow_angle.avg)) ?? 0}° / ${(s.shoulder_angle && s.shoulder_angle.avg) ?? 0}°</td>
        <td class="p-3 font-bold">${(s.force_left && s.force_left.avg > 0) ? s.force_left.avg + "N" : "--"} / ${(s.force_right && s.force_right.avg > 0) ? s.force_right.avg + "N" : "--"}</td>
        <td class="p-3 text-right space-x-1 whitespace-nowrap">
          <button onclick="event.stopPropagation(); selectForComparison('A', '${s.id}')" title="Usar como Entrenamiento A" class="${isA ? "bg-sky-600 text-white" : "bg-sky-100 hover:bg-sky-200 text-sky-800"} px-2 py-1 rounded-lg font-black text-[11px]">A</button>
          <button onclick="event.stopPropagation(); selectForComparison('B', '${s.id}')" title="Usar como Entrenamiento B" class="${isB ? "bg-indigo-600 text-white" : "bg-indigo-100 hover:bg-indigo-200 text-indigo-800"} px-2 py-1 rounded-lg font-black text-[11px]">B</button>
          <button onclick="event.stopPropagation(); exportSessionPdf('${s.id}')" class="bg-rose-100 hover:bg-rose-200 text-rose-800 px-2 py-1 rounded-lg font-bold text-[11px]">PDF</button>
          <button onclick="event.stopPropagation(); exportSessionExcelTable('${s.id}')" class="bg-emerald-100 hover:bg-emerald-200 text-emerald-800 px-2 py-1 rounded-lg font-bold text-[11px]">Excel</button>
          <button onclick="event.stopPropagation(); downloadSessionRawCsv('${s.id}')" title="Descargar muestras crudas 10Hz/20Hz de la BD" class="bg-slate-800 hover:bg-slate-900 text-sky-300 px-2 py-1 rounded-lg font-bold text-[11px]">CSV</button>
        </td>
      </tr>
    `;
  }).join("");
}

function downloadAllSessionsCsv() {
  window.location.href = "/api/sessions/export";
}

function downloadSessionRawCsv(sessionId) {
  window.location.href = `/api/sessions/${encodeURIComponent(sessionId)}/export_raw`;
}

function exportComparisonPdf() {
  const sA = allSessions.find(s => s.id === freeCompareIdA);
  const sB = allSessions.find(s => s.id === freeCompareIdB);
  if (!sA || !sB) {
    alert("Selecciona ambos entrenamientos (A y B) para exportar la comparativa.");
    return;
  }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();

  doc.setFillColor(2, 132, 199);
  doc.rect(0, 0, 210, 32, "F");
  doc.setTextColor(255, 255, 255);
  doc.setFontSize(16);
  doc.setFont("helvetica", "bold");
  doc.text("SWiiTroom - Comparativa Libre de Entrenamientos", 14, 15);
  doc.setFontSize(10);
  doc.setFont("helvetica", "normal");
  doc.text(`A: ${sA.id} (${sA.athlete}, ${sA.date})  vs.  B: ${sB.id} (${sB.athlete}, ${sB.date})`, 14, 24);

  const rows = buildComparisonMetricsRows(sA, sB).map(r => {
    const diff = r.b - r.a;
    const sign = diff > 0 ? "+" : "";
    return [
      r.label,
      `${r.a.toFixed(r.decimals)} ${r.unit}`,
      `${r.b.toFixed(r.decimals)} ${r.unit}`,
      `${sign}${diff.toFixed(r.decimals)} ${r.unit}`
    ];
  });

  doc.autoTable({
    startY: 40,
    head: [["Metrica", `A: ${sA.id} (${sA.date})`, `B: ${sB.id} (${sB.date})`, "Diferencia (B - A)"]],
    body: rows,
    theme: "grid",
    headStyles: { fillColor: [3, 105, 161] }
  });

  doc.save(`Comparativa_SWiiTroom_${sA.id}_vs_${sB.id}.pdf`);
}

function exportComparisonExcel() {
  const sA = allSessions.find(s => s.id === freeCompareIdA);
  const sB = allSessions.find(s => s.id === freeCompareIdB);
  if (!sA || !sB) {
    alert("Selecciona ambos entrenamientos (A y B) para exportar la comparativa.");
    return;
  }

  const rows = [
    ["SWiiTroom - Comparativa Libre de Entrenamientos", "", "", ""],
    [`Entrenamiento A: ${sA.id} (${sA.athlete} | ${sA.style} ${sA.distance} | ${sA.date})`, "", `Entrenamiento B: ${sB.id} (${sB.athlete} | ${sB.style} ${sB.distance} | ${sB.date})`, ""],
    ["", "", "", ""],
    ["Métrica", `A: ${sA.id}`, `B: ${sB.id}`, "Diferencia (B - A)"]
  ];

  buildComparisonMetricsRows(sA, sB).forEach(r => {
    const diff = r.b - r.a;
    rows.push([
      `${r.label} (${r.unit})`,
      Number(r.a.toFixed(r.decimals)),
      Number(r.b.toFixed(r.decimals)),
      Number(diff.toFixed(r.decimals))
    ]);
  });

  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws["!cols"] = [{ wch: 30 }, { wch: 18 }, { wch: 18 }, { wch: 20 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Comparativa_A_vs_B");
  XLSX.writeFile(wb, `Comparativa_SWiiTroom_${sA.id}_vs_${sB.id}.xlsx`);
}

function exportAllHistoryExcel() {
  if (!allSessions || allSessions.length === 0) {
    alert("No hay entrenamientos guardados en la base de datos.");
    return;
  }

  const headers = [
    "ID Sesión", "Atleta", "Fecha", "Estilo", "Distancia", "Piscina (m)",
    "Tiempo Total (s)", "Parcial 50m (s)", "Velocidad (m/s)", "T. Vuelta (s)",
    "Frec. Brazada (spm)", "Total Brazadas", "Plat.1 Fuerza Pico (N)",
    "Plat.1 Contacto (s)", "Plat.1 Vel. Salida (m/s)", "Plat.2 Fuerza Pico (N)",
    "Ángulo Brazo (°)", "Ángulo Muñeca (°)", "Fuerza Izq (N)", "Fuerza Der (N)", "Muestras Crudas BD"
  ];

  const rows = [headers];
  allSessions.forEach(s => {
    rows.push([
      s.id,
      s.athlete,
      s.date,
      s.style,
      s.distance,
      Number(s.pool_length_m || 25),
      Number(s.time_sec || 0),
      Number(s.split_50m || 0),
      Number(s.speed_ms || 0),
      Number(s.turn_time || 0),
      Number(s.stroke_rate || 0),
      Number(s.total_strokes || 0),
      Number(s.pad1_peak_n || 0),
      Number(s.pad1_contact_time || 0),
      Number(s.takeoff_speed_ms || 0),
      Number(s.pad2_peak_n || 0),
      Number((s.elbow_angle && (s.elbow_angle.phase_pull ?? s.elbow_angle.avg)) || 0),
      Number((s.shoulder_angle && s.shoulder_angle.avg) || 0),
      Number((s.force_left && s.force_left.avg) || 0),
      Number((s.force_right && s.force_right.avg) || 0),
      Number(s.telemetry_count || 0)
    ]);
  });

  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws["!cols"] = headers.map(() => ({ wch: 18 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Historico_Completo_BD");
  const today = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `SWiiTroom_Historico_Completo_${today}.xlsx`);
}
