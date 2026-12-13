/**
 * nurse.js
 * The nurse's workspace: patient checks before the doctor (check in, vital signs, the baby,
 * danger signs, ready for the doctor), the vital signs chart, pharmacy and lab requests,
 * today's medication round, doctor instructions and caseload counts.
 * Everything is saved through /api/nursing.
 * Records only: nothing here judges a reading, scores a risk or suggests a dose.
 */

'use strict';

const nv = {
  data: null,
  patientId: '',
  user: null,
  selected: new Set(),
  chartObserver: null,
  // The Patient checks page: the day shown, its visits and the step being filtered on.
  checks: { date: '', today: '', items: [], signs: [], filter: 'all' },
};

function nvEl(tag, props, children) {
  const el = Object.assign(document.createElement(tag), props || {});
  (children || []).forEach(child => el.append(child));
  return el;
}

function nvSvg(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs || {}).forEach(([key, value]) => el.setAttribute(key, value));
  return el;
}

// Dates from the server are UTC ("2026-12-09 08:15:00"); show them in local time.
function nvDate(value) {
  if (!value) return null;
  const text = String(value);
  const date = new Date(/[TZ]/.test(text) ? text : text.replace(' ', 'T') + 'Z');
  return Number.isNaN(date.getTime()) ? null : date;
}

function nvTime(value) {
  const date = nvDate(value);
  return date ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
}

function nvDay(value) {
  const date = nvDate(value);
  return date ? date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
}

// "Today" for today's date, otherwise a short date such as "Dec 2".
function nvDayLabel(value) {
  const date = nvDate(value);
  if (!date) return '';
  return new Date().toDateString() === date.toDateString() ? 'Today' : nvDay(value);
}

function nvWhen(value) {
  return nvDate(value) ? nvDayLabel(value) + ', ' + nvTime(value) : '';
}

// Full local date and time for exported files, which are read later ("2026-12-09 13:05").
function nvStamp(value) {
  const date = nvDate(value);
  if (!date) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function nvInitials(name) {
  const parts = String(name || '').replace(/^(Dr|Nurse|Midwife)\.?\s+/i, '').split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

// "Nurse L. Park" -> "Nurse Park"; "Nurse Lena Park" -> "Lena".
function nvGreetingName(name) {
  const parts = String(name || '').replace(/^Nurse\.?\s+/i, '').split(/\s+/).filter(Boolean);
  if (!parts.length) return '';
  if (/^[A-Z]\.?$/i.test(parts[0])) return 'Nurse ' + parts[parts.length - 1];
  return parts[0];
}

function nvToast(message) {
  if (typeof showToast === 'function') showToast(message, 'providerToast');
}

async function nvApi(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Couldn't save. Check that the server is running.");
  return data;
}

// ── Start and load ───────────────────────────────────────────────────────────

function startNurse(user) {
  nv.user = user;
  const name = user.name || 'Nurse';
  document.getElementById('nurseGreeting').textContent = `Hello, ${nvGreetingName(name) || 'there'}`;
  document.getElementById('nvProfileName').textContent = name;
  document.getElementById('nvProfileAvatar').textContent = nvInitials(name);
  document.getElementById('nurseToday').textContent = new Date().toLocaleDateString(undefined,
    { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  loadNurseDashboard();
}

async function loadNurseDashboard() {
  try {
    nv.data = await nvApi('GET', '/api/nursing/overview');
  } catch (error) {
    document.getElementById('nurseHelloSub').textContent = "Couldn't load today's round. Check that the server is running.";
    return;
  }
  const ids = nv.data.patients.map(p => p.id);
  if (!ids.includes(nv.patientId)) {
    // Start on the patient with the most recent reading, or the first in the list.
    const withReadings = ids.filter(id => (nv.data.readings[id] || []).length);
    withReadings.sort((a, b) => {
      const last = id => nv.data.readings[id][nv.data.readings[id].length - 1].recordedAt;
      return last(b).localeCompare(last(a));
    });
    nv.patientId = withReadings[0] || ids[0] || '';
  }
  [...nv.selected].forEach(id => {
    if (!nv.data.medications.some(m => m.id === id)) nv.selected.delete(id);
  });
  renderNurseDashboard();
}

function renderNurseDashboard() {
  const { stats } = nv.data;
  document.getElementById('nurseHelloSub').textContent =
    `Today you have ${nvCount(stats.toCheck, 'patient')} to check and ${stats.readyForDoctor} ready for the doctor. ` +
    `${nvCount(stats.dueToday, 'dose')} due on the round, ` +
    `${nvCount(stats.openRequests, 'pharmacy or lab request', 'pharmacy or lab requests')} open.`;
  document.getElementById('nvStatGiven').textContent = stats.givenToday;
  document.getElementById('nvStatOpen').textContent = stats.openRequests;
  document.getElementById('nvStatPatients').textContent = stats.patients;
  document.getElementById('nvStatRatio').textContent = stats.patientsPerNurse === null ? '–' : stats.patientsPerNurse;
  document.getElementById('nvStatNurses').textContent =
    `patients per nurse · ${stats.nurses} ${stats.nurses === 1 ? 'nurse' : 'nurses'} on staff`;

  const select = document.getElementById('nvPatientSelect');
  select.replaceChildren(...nv.data.patients.map(p => nvEl('option', { value: p.id, textContent: p.name })));
  select.value = nv.patientId;

  renderNurseChecksStrip();
  renderNurseActivity();
  renderNurseRequests();
  renderNurseMedications();
  renderNurseInstructions();
}

function nvCount(n, one, many) {
  return `${n} ${n === 1 ? one : (many || one + 's')}`;
}

function selectNursePatient(id) {
  nv.patientId = id;
  renderNurseActivity();
}

function nvPatient(id) {
  return nv.data.patients.find(p => p.id === id);
}

// ── Patient checks ───────────────────────────────────────────────────────────
// Check in → vital signs, the baby and danger signs → ready for the doctor → seen by the doctor.

const NV_STAGES = [
  { key: 'scheduled', label: 'Scheduled', hint: 'Not checked in yet', icon: 'fa-regular fa-clock' },
  { key: 'checked_in', label: 'Checked in', hint: 'Waiting for the nurse check', icon: 'fa-solid fa-door-open' },
  { key: 'ready', label: 'Ready for doctor', hint: 'Nurse check done', icon: 'fa-solid fa-user-doctor' },
  { key: 'seen', label: 'Seen by doctor', hint: 'Visit finished', icon: 'fa-solid fa-circle-check' },
];

function nvPressed(button, pressed) {
  button.setAttribute('aria-pressed', String(pressed));
  return button;
}

function nvIcon(className) {
  const icon = nvEl('i', { className });
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

// "09:30" → "9:30 AM"
function nvClock(time) {
  const [hours, minutes] = String(time || '').split(':').map(Number);
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return time || '';
  return new Date(2000, 0, 1, hours, minutes).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function nvStage(key) {
  return NV_STAGES.find(stage => stage.key === key) || NV_STAGES[0];
}

function nvStagePill(item) {
  const stage = nvStage(item.stage);
  return nvEl('span', { className: `nv-stage nv-stage-${item.stage}` }, [nvIcon(stage.icon), document.createTextNode(stage.label)]);
}

function nvCheckSummary(check) {
  const parts = [];
  if (check.systolic !== null) parts.push(`BP ${check.systolic}/${check.diastolic}`);
  if (check.pulse !== null) parts.push(`Pulse ${check.pulse}`);
  if (check.respiratoryRate !== null) parts.push(`Breathing ${check.respiratoryRate}/min`);
  if (check.temperature !== null) parts.push(`${check.temperature} °C`);
  if (check.weightKg !== null) parts.push(`${check.weightKg} kg`);
  if (check.fetalHeartRate !== null) parts.push(`Baby ${check.fetalHeartRate} bpm`);
  if (check.fundalHeight !== null) parts.push(`Fundal height ${check.fundalHeight} cm`);
  return parts.join(' · ');
}

// What the mother said when asked about danger signs, as she said it.
function nvSignsText(check) {
  const reported = check.dangerSignLabels.filter((label, index) => check.dangerSigns[index] !== 'none');
  return reported.length ? 'Mother reports: ' + reported.join(', ') : 'No danger signs reported';
}

function nvCheckDetails(item) {
  if (!item.check) {
    const past = nv.checks.today && item.date < nv.checks.today;
    return [nvEl('span', { className: 'nv-muted', textContent: item.stage === 'seen' || past ? 'No nurse check recorded' : 'Not checked yet' })];
  }
  const check = item.check;
  const reported = check.dangerSigns.some(sign => sign !== 'none');
  return [
    nvEl('p', { className: 'nv-check-vitals', textContent: nvCheckSummary(check) }),
    nvEl('p', { className: 'nv-check-signs' + (reported ? ' has-signs' : '') }, [
      nvIcon(reported ? 'fa-solid fa-comment-medical' : 'fa-regular fa-comment'), document.createTextNode(nvSignsText(check)),
    ]),
    ...(check.concerns ? [nvEl('p', { className: 'nv-check-note', textContent: `Concerns: ${check.concerns}` })] : []),
    ...(check.note ? [nvEl('p', { className: 'nv-check-note', textContent: `Nurse note: ${check.note}` })] : []),
  ];
}

function nvStageMeta(item) {
  if (item.check) return `Checked ${nvTime(item.check.checkedAt)} by ${item.check.checkedBy}`;
  if (item.stage === 'checked_in') return `Arrived ${nvTime(item.checkedInAt)} · checked in by ${item.checkedInBy}`;
  return '';
}

function nvCheckAction(item) {
  if (item.stage === 'scheduled') {
    // A mother can only arrive on the day of her visit.
    if (nv.checks.today && item.date !== nv.checks.today) return nvEl('span', { className: 'nv-muted', textContent: '' });
    return nvEl('button', { type: 'button', className: 'nv-btn nv-btn-light', onclick: event => checkInNursePatient(item.visitId, event.currentTarget) },
      [nvIcon('fa-solid fa-door-open'), document.createTextNode('Check in')]);
  }
  if (item.stage === 'checked_in') {
    return nvEl('button', { type: 'button', className: 'nv-btn nv-btn-primary', onclick: () => openNurseCheck(item.visitId) },
      [nvIcon('fa-solid fa-stethoscope'), document.createTextNode('Check patient')]);
  }
  if (item.check) {
    return nvEl('button', { type: 'button', className: 'nv-btn nv-btn-light', onclick: () => openNurseCheck(item.visitId) },
      [nvIcon('fa-solid fa-pen'), document.createTextNode('Edit check')]);
  }
  return nvEl('span', { className: 'nv-muted', textContent: '' });
}

function nvCheckCounts(items) {
  const counts = Object.fromEntries(NV_STAGES.map(stage => [stage.key, 0]));
  items.forEach(item => { counts[item.stage] = (counts[item.stage] || 0) + 1; });
  return counts;
}

// The dashboard card: the next patients still to see today.
function renderNurseChecksStrip() {
  const list = document.getElementById('nvChecksStrip');
  if (!list) return;
  const items = nv.data.checks || [];
  const counts = nvCheckCounts(items);
  const open = items.filter(item => item.stage !== 'seen');
  document.getElementById('nvStripSub').textContent = items.length
    ? `${nvCount(items.length, 'visit')} today · ${counts.scheduled + counts.checked_in} to check · ${counts.ready} ready for the doctor · ${counts.seen} seen`
    : 'Mothers coming in today, before they see the doctor';
  if (!open.length) {
    list.replaceChildren(nvEl('li', { className: 'nv-strip-empty', textContent: items.length
      ? 'Every patient today has been seen by the doctor.'
      : "No visits on today's schedule. Visits scheduled by mothers or the care team show here." }));
    return;
  }
  const shown = open.slice(0, 4);
  list.replaceChildren(...shown.map(item => nvEl('li', { className: `nv-strip-item nv-strip-${item.stage}` }, [
    nvEl('div', { className: 'nv-strip-top' }, [nvEl('strong', { textContent: nvClock(item.time) }), nvStagePill(item)]),
    nvEl('p', { className: 'nv-strip-name', textContent: item.patientName }),
    nvEl('p', { className: 'nv-strip-visit', textContent: item.title + (item.room ? ` · ${item.room}` : '') }),
    nvCheckAction(item),
  ])));
  if (open.length > shown.length) {
    list.append(nvEl('li', { className: 'nv-strip-more' }, [nvEl('button', {
      type: 'button', className: 'nv-text-btn', textContent: `+${open.length - shown.length} more`, onclick: () => showProviderPanel('checks'),
    })]));
  }
}

async function loadNurseChecks(day) {
  const target = day === undefined ? nv.checks.date : day;
  try {
    const data = await nvApi('GET', '/api/nursing/checks' + (target ? '?date=' + encodeURIComponent(target) : ''));
    Object.assign(nv.checks, { date: data.date, today: data.today, items: data.checks, signs: data.dangerSigns });
  } catch (error) {
    document.getElementById('nvChecksBody').replaceChildren(nvEl('tr', {}, [nvEl('td', {
      colSpan: 5, className: 'nv-empty', textContent: "Couldn't load the visits. Check that the server is running.",
    })]));
    return;
  }
  renderNurseChecks();
}

function shiftNurseChecksDay(step) {
  const base = nv.checks.date || nv.checks.today;
  if (!step || !base) {
    loadNurseChecks(nv.checks.today || '');
    return;
  }
  const [year, month, day] = base.split('-').map(Number);
  const next = new Date(year, month - 1, day + step);
  const pad = n => String(n).padStart(2, '0');
  loadNurseChecks(`${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}`);
}

function setNurseChecksFilter(key) {
  nv.checks.filter = nv.checks.filter === key ? 'all' : key;
  renderNurseChecks();
}

function renderNurseChecks() {
  const { items, date, today, filter } = nv.checks;
  const [year, month, day] = date.split('-').map(Number);
  const label = new Date(year, month - 1, day).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  document.getElementById('nvChecksDay').textContent = date === today ? `Today · ${label}` : label;
  document.getElementById('nvChecksTodayBtn').hidden = date === today;

  const counts = nvCheckCounts(items);
  document.getElementById('nvCheckSteps').replaceChildren(...NV_STAGES.map((stage, index) => nvEl('li', {}, [
    nvPressed(nvEl('button', {
      type: 'button',
      className: `nv-step nv-step-${stage.key}` + (filter === stage.key ? ' is-active' : ''),
      onclick: () => setNurseChecksFilter(stage.key),
    }, [
      nvEl('span', { className: 'nv-step-num', textContent: index + 1 }),
      nvEl('span', { className: 'nv-step-copy' }, [
        nvEl('span', { className: 'nv-step-label', textContent: stage.label }),
        nvEl('small', { textContent: stage.hint }),
      ]),
      nvEl('strong', { className: 'nv-step-count', textContent: counts[stage.key] }),
    ]), filter === stage.key),
  ])));

  document.getElementById('nvChecksListSub').textContent = filter === 'all'
    ? 'Every visit on this day, in time order'
    : `Showing ${nvStage(filter).label.toLowerCase()} only. Select the step again to show every visit.`;

  const rows = filter === 'all' ? items : items.filter(item => item.stage === filter);
  const body = document.getElementById('nvChecksBody');
  if (!rows.length) {
    body.replaceChildren(nvEl('tr', {}, [nvEl('td', {
      colSpan: 5, className: 'nv-empty',
      textContent: items.length ? 'No patients at this step.' : 'No visits on this day. Visits scheduled by mothers or the care team show here.',
    })]));
    return;
  }
  body.replaceChildren(...rows.map(item => nvEl('tr', { className: `nv-check-row nv-check-${item.stage}` }, [
    nvEl('td', { className: 'nv-check-time' }, [
      nvEl('strong', { textContent: nvClock(item.time) }),
      ...(item.room ? [nvEl('small', { textContent: item.room })] : []),
    ]),
    nvEl('td', { className: 'nv-check-patient' }, [
      nvEl('strong', { textContent: item.patientName }),
      nvEl('small', { textContent: [item.displayId, item.title].filter(Boolean).join(' · ') }),
    ]),
    nvEl('td', { className: 'nv-check-status' }, [
      nvStagePill(item),
      ...(nvStageMeta(item) ? [nvEl('small', { textContent: nvStageMeta(item) })] : []),
    ]),
    nvEl('td', { className: 'nv-check-details' }, nvCheckDetails(item)),
    nvEl('td', { className: 'nv-check-action' }, [nvCheckAction(item)]),
  ])));
}

function nvFindCheck(visitId) {
  return nv.checks.items.find(item => item.visitId === visitId)
    || ((nv.data && nv.data.checks) || []).find(item => item.visitId === visitId);
}

async function nvRefreshChecks() {
  const jobs = [loadNurseDashboard()];
  if (nv.checks.date) jobs.push(loadNurseChecks(nv.checks.date));
  await Promise.all(jobs);
}

async function checkInNursePatient(visitId, button) {
  if (button) button.disabled = true;
  const item = nvFindCheck(visitId);
  try {
    await nvApi('POST', `/api/nursing/checks/${visitId}/check-in`);
    nvToast(`${item ? item.patientName : 'The patient'} is checked in.`);
  } catch (error) {
    nvToast(error.message);
  }
  await nvRefreshChecks();
}

function openNurseCheck(visitId) {
  const item = nvFindCheck(visitId);
  if (!item) return;
  const check = item.check || {};
  const signs = nv.checks.signs.length ? nv.checks.signs : (nv.data && nv.data.dangerSigns) || [];
  const number = (name, label, min, max, extra) => ({ name, label, type: 'number', min, max, value: check[name], ...extra });
  naFormDialog({
    eyebrow: 'NURSE · PATIENT CHECK',
    title: `Check ${item.patientName}`,
    intro: `${item.title} at ${nvClock(item.time)}${item.room ? ` · ${item.room}` : ''}. Record what you measure and what the mother tells you. `
      + 'Leave a measurement blank if you did not take it.'
      + (item.patientId ? '' : ' This visit is not linked to a caseload record, so the readings stay with this visit.'),
    className: 'nv-check-dialog',
    fields: [
      { type: 'heading', label: 'Vital signs' },
      number('systolic', 'Systolic (mmHg)', 50, 260, { required: true }),
      number('diastolic', 'Diastolic (mmHg)', 30, 160, { required: true }),
      number('pulse', 'Pulse (beats per minute)', 30, 220),
      number('respiratoryRate', 'Breathing rate (per minute)', 6, 60),
      number('temperature', 'Temperature (°C)', 33, 43, { step: 0.1 }),
      number('weightKg', 'Weight (kg)', 25, 250, { step: 0.1 }),
      { type: 'heading', label: 'Baby', hint: 'During pregnancy. Leave blank after the birth.' },
      number('fetalHeartRate', "Baby's heartbeat (beats per minute)", 50, 240),
      number('fundalHeight', 'Fundal height (cm)', 5, 50, { step: 0.5 }),
      {
        type: 'checkboxes', name: 'dangerSigns', label: 'Ask the mother: does she have any of these now?',
        hint: 'Tick each one she says yes to, or None of these.',
        options: signs.map(sign => ({ value: sign.key, label: sign.label })), value: check.dangerSigns || [], exclusive: 'none',
      },
      { name: 'concerns', label: "Mother's concerns or questions", type: 'textarea', rows: 2, full: true, value: check.concerns || '' },
      { name: 'note', label: 'Nurse note for the doctor', type: 'textarea', rows: 2, full: true, value: check.note || '' },
    ],
    submitLabel: 'Save · ready for doctor',
    onSubmit: async values => {
      if (!values.dangerSigns.length) return 'Ask about danger signs: tick each one the mother has now, or None of these.';
      try {
        await nvApi('POST', `/api/nursing/checks/${visitId}`, values);
      } catch (error) {
        return error.message;
      }
      nvToast(`${item.patientName} is ready for the doctor.`);
      nvRefreshChecks();
      return '';
    },
  });
}

// ── Patient health activity ──────────────────────────────────────────────────

function renderNurseActivity() {
  const patient = nvPatient(nv.patientId);
  const readings = (nv.data.readings[nv.patientId] || []);
  renderNurseChart(patient, readings.filter(r => r.systolic !== null && r.diastolic !== null));

  const body = document.getElementById('nvReadingsBody');
  body.replaceChildren(...readings.slice().reverse().map(r => nvEl('tr', {}, [
    nvEl('td', { textContent: nvWhen(r.recordedAt) }),
    nvEl('td', { textContent: r.systolic !== null ? `${r.systolic}/${r.diastolic}` : '—' }),
    nvEl('td', { textContent: r.pulse !== null ? `${r.pulse} bpm` : '—' }),
    nvEl('td', { textContent: r.temperature !== null ? `${r.temperature} °C` : '—' }),
    nvEl('td', { textContent: r.weightKg !== null ? `${r.weightKg} kg` : '—' }),
    nvEl('td', { textContent: r.recordedBy }),
  ])));
  if (!readings.length) {
    body.append(nvEl('tr', {}, [nvEl('td', { colSpan: 6, className: 'nv-empty', textContent: 'No readings yet.' })]));
  }

  const card = document.getElementById('nvPatientCard');
  if (!patient) {
    card.replaceChildren(nvEl('p', { className: 'nv-empty', textContent: 'No patients in the caseload yet.' }));
    return;
  }
  const latest = readings[readings.length - 1];
  card.replaceChildren(
    nvEl('div', { className: 'nv-patient-main' }, [
      nvEl('span', { className: 'nv-patient-avatar', textContent: nvInitials(patient.name) }),
      nvEl('div', {}, [
        nvEl('strong', { textContent: patient.name }),
        nvEl('span', { textContent: patient.stage || 'Caseload' }),
        nvEl('small', { textContent: [patient.gestation, patient.appointment ? 'Next: ' + patient.appointment : ''].filter(Boolean).join(' · ') }),
      ]),
      nvEl('span', { className: 'nv-patient-id', textContent: '#' + (patient.displayId || patient.id) }),
    ]),
    nvEl('dl', { className: 'nv-patient-facts' }, [
      nvEl('div', {}, [nvEl('dt', { textContent: 'Latest BP' }), nvEl('dd', { textContent: patient.bloodPressure || '—' })]),
      nvEl('div', {}, [nvEl('dt', { textContent: 'Pulse' }), nvEl('dd', { textContent: latest && latest.pulse !== null ? latest.pulse + ' bpm' : '—' })]),
      nvEl('div', {}, [nvEl('dt', { textContent: 'Weight' }), nvEl('dd', { textContent: patient.weight || '—' })]),
    ]),
    nvEl('button', {
      type: 'button', className: 'nv-btn nv-btn-light nv-btn-block',
      innerHTML: '<i class="fa-solid fa-heart-pulse"></i> Record vital signs',
      onclick: () => openNurseVitals(patient.id),
    }),
  );
}

// Two series of the same unit (mmHg) on one axis. Line 2px, markers 8px with a surface ring,
// hairline grid, legend above plus direct end labels, crosshair tooltip, and a table view.
function renderNurseChart(patient, points) {
  const box = document.getElementById('nvChart');
  box.replaceChildren();
  box.onpointermove = box.onpointerleave = box.onkeydown = null;
  if (!points.length) {
    box.setAttribute('aria-label', 'No blood pressure readings yet');
    box.append(nvEl('div', { className: 'nv-chart-empty' }, [
      nvEl('i', { className: 'fa-solid fa-chart-line', ariaHidden: 'true' }),
      nvEl('p', { textContent: patient ? `No blood pressure readings for ${patient.name} yet.` : 'Choose a patient.' }),
    ]));
    return;
  }
  const width = Math.max(box.clientWidth, 260);
  const height = 190;
  const pad = { top: 14, right: 62, bottom: 26, left: 34 };
  const values = points.flatMap(p => [p.systolic, p.diastolic]);
  const low = Math.floor((Math.min(...values) - 10) / 20) * 20;
  const high = Math.ceil((Math.max(...values) + 10) / 20) * 20;
  const x = i => pad.left + (points.length === 1 ? (width - pad.left - pad.right) / 2
    : i * (width - pad.left - pad.right) / (points.length - 1));
  const y = v => pad.top + (high - v) * (height - pad.top - pad.bottom) / (high - low);

  const svg = nvSvg('svg', { width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' });
  for (let v = low; v <= high; v += 20) {
    svg.append(nvSvg('line', { x1: pad.left, x2: width - pad.right, y1: y(v), y2: y(v), class: 'nv-grid' }));
    const label = nvSvg('text', { x: pad.left - 6, y: y(v) + 3.5, class: 'nv-axis', 'text-anchor': 'end' });
    label.textContent = v;
    svg.append(label);
  }
  const step = Math.ceil(points.length / 6);
  points.forEach((p, i) => {
    if (i % step && i !== points.length - 1) return;
    const label = nvSvg('text', { x: x(i), y: height - 6, class: 'nv-axis', 'text-anchor': 'middle' });
    label.textContent = nvDay(p.recordedAt);
    svg.append(label);
  });

  const cross = nvSvg('line', { y1: pad.top, y2: height - pad.bottom, class: 'nv-cross', visibility: 'hidden' });
  svg.append(cross);
  [['systolic', 'nv-line-sys', 'Sys'], ['diastolic', 'nv-line-dia', 'Dia']].forEach(([key, cls, short]) => {
    svg.append(nvSvg('polyline', { points: points.map((p, i) => `${x(i)},${y(p[key])}`).join(' '), class: 'nv-line ' + cls }));
    points.forEach((p, i) => svg.append(nvSvg('circle', { cx: x(i), cy: y(p[key]), r: 4, class: 'nv-dot ' + cls })));
    const last = points[points.length - 1];
    const label = nvSvg('text', { x: x(points.length - 1) + 9, y: y(last[key]) + 4, class: 'nv-end-label' });
    label.textContent = `${short} ${last[key]}`;
    svg.append(label);
  });
  box.append(svg);

  const tip = nvEl('div', { className: 'nv-tip', hidden: true });
  box.append(tip);
  const latest = points[points.length - 1];
  box.setAttribute('aria-label', `Blood pressure for ${patient ? patient.name : 'this patient'}, ` +
    `${points.length} readings. Latest ${latest.systolic}/${latest.diastolic} mmHg on ${nvDay(latest.recordedAt)}. ` +
    'Use the left and right arrow keys to read each one, or open the table below.');

  let active = -1;
  const show = index => {
    active = index;
    const p = points[index];
    cross.setAttribute('x1', x(index));
    cross.setAttribute('x2', x(index));
    cross.setAttribute('visibility', 'visible');
    tip.replaceChildren(
      nvEl('p', { className: 'nv-tip-when', textContent: `${nvWhen(p.recordedAt)} · ${p.recordedBy}` }),
      nvEl('p', {}, [nvEl('i', { className: 'nv-key nv-key-sys' }), nvEl('strong', { textContent: p.systolic }), document.createTextNode(' Systolic')]),
      nvEl('p', {}, [nvEl('i', { className: 'nv-key nv-key-dia' }), nvEl('strong', { textContent: p.diastolic }), document.createTextNode(' Diastolic')]),
    );
    tip.hidden = false;
    const left = Math.min(Math.max(x(index) - tip.offsetWidth / 2, 0), width - tip.offsetWidth);
    tip.style.left = left + 'px';
  };
  const hide = () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; active = -1; };
  box.onpointermove = event => {
    const rect = box.getBoundingClientRect();
    const px = event.clientX - rect.left;
    let best = 0;
    points.forEach((p, i) => { if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i; });
    show(best);
  };
  box.onpointerleave = hide;
  box.onblur = hide;
  box.onkeydown = event => {
    if (event.key === 'ArrowRight') show(Math.min(active + 1, points.length - 1));
    else if (event.key === 'ArrowLeft') show(Math.max(active < 0 ? points.length - 1 : active - 1, 0));
    else if (event.key === 'Escape') hide();
    else return;
    event.preventDefault();
  };

  if (!nv.chartObserver && 'ResizeObserver' in window) {
    let lastWidth = box.clientWidth;
    nv.chartObserver = new ResizeObserver(() => {
      if (Math.abs(box.clientWidth - lastWidth) > 4 && nv.data) {
        lastWidth = box.clientWidth;
        renderNurseActivity();
      }
    });
    nv.chartObserver.observe(box);
  }
}

// ── Requests ─────────────────────────────────────────────────────────────────

function nvFilteredRequests() {
  const dept = document.getElementById('nvRequestDept').value;
  const status = document.getElementById('nvRequestStatus').value;
  return nv.data.requests.filter(r => (!dept || r.department === dept)
    && (!status || (status === 'open' ? ['Pending', 'In progress'].includes(r.status) : r.status === status)));
}

function nvStatusSelect(value, options, label, onChange) {
  const select = nvEl('select', { className: 'nv-status nv-status-' + value.toLowerCase().replace(/\s+/g, '-'), ariaLabel: label },
    options.map(option => nvEl('option', { value: option, textContent: option })));
  select.value = value;
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

function renderNurseRequests() {
  if (!nv.data) return;
  const body = document.getElementById('nvRequestsBody');
  const rows = nvFilteredRequests();
  body.replaceChildren(...rows.map(r => nvEl('tr', {}, [
    nvEl('td', { className: 'nv-code', textContent: '#' + r.code }),
    nvEl('td', { textContent: r.patientName }),
    nvEl('td', { textContent: r.item }),
    nvEl('td', {}, [nvEl('span', { className: 'nv-dept nv-dept-' + r.department.toLowerCase(), textContent: r.department })]),
    nvEl('td', { className: 'nv-muted nv-when' }, [
      document.createTextNode(nvDayLabel(r.requestedAt)),
      nvEl('br'),
      document.createTextNode(nvTime(r.requestedAt)),
    ]),
    nvEl('td', {}, [nvStatusSelect(r.status, ['Pending', 'In progress', 'Completed', 'Cancelled'],
      `Status of ${r.code}`, status => setNurseRequestStatus(r.id, status))]),
  ])));
  if (!rows.length) {
    const all = nv.data.requests.length;
    body.append(nvEl('tr', {}, [nvEl('td', {
      colSpan: 6, className: 'nv-empty',
      textContent: all ? 'No requests match these filters.' : 'No pharmacy or lab requests yet. Use Create to add one.',
    })]));
  }
}

async function setNurseRequestStatus(id, status) {
  try {
    await nvApi('PATCH', `/api/nursing/requests/${id}`, { status });
    nvToast(`Request marked ${status.toLowerCase()}.`);
  } catch (error) {
    nvToast(error.message);
  }
  loadNurseDashboard();
}

// ── Medication round ─────────────────────────────────────────────────────────

function nvFilteredMedications() {
  const status = document.getElementById('nvMedStatus').value;
  return nv.data.medications.filter(m => !status || m.status === status);
}

function renderNurseMedications() {
  if (!nv.data) return;
  const body = document.getElementById('nvMedsBody');
  const rows = nvFilteredMedications();
  body.replaceChildren(...rows.map(m => {
    const check = nvEl('input', { type: 'checkbox', checked: nv.selected.has(m.id), ariaLabel: `Select ${m.medication} for ${m.patientName}` });
    check.addEventListener('change', () => {
      if (check.checked) nv.selected.add(m.id); else nv.selected.delete(m.id);
      nvUpdateSelection();
    });
    const by = m.status === 'Pending' ? '' : `${m.statusBy}${m.statusAt ? ' · ' + nvTime(m.statusAt) : ''}`;
    return nvEl('tr', { className: m.status === 'Pending' ? '' : 'is-done' }, [
      nvEl('td', { className: 'nv-check-col' }, [check]),
      nvEl('td', { textContent: m.patientName }),
      nvEl('td', { textContent: m.medication }),
      nvEl('td', { textContent: m.dose }),
      nvEl('td', { className: 'nv-code', textContent: m.dueAt }),
      nvEl('td', {}, [nvStatusSelect(m.status, ['Pending', 'Given', 'Missed', 'Held'],
        `Status of ${m.medication} for ${m.patientName}`, status => setNurseMedicationStatus(m.id, status))]),
      nvEl('td', { className: 'nv-muted', textContent: by }),
    ]);
  }));
  if (!rows.length) {
    body.append(nvEl('tr', {}, [nvEl('td', {
      colSpan: 7, className: 'nv-empty',
      textContent: nv.data.medications.length ? 'No doses match this filter.' : "No doses on today's round yet. Use Add dose to add one from a patient's chart.",
    })]));
  }
  nvUpdateSelection();
}

function nvUpdateSelection() {
  const shown = nvFilteredMedications().map(m => m.id);
  const all = document.getElementById('nvMedsAll');
  const picked = shown.filter(id => nv.selected.has(id)).length;
  all.checked = shown.length > 0 && picked === shown.length;
  all.indeterminate = picked > 0 && picked < shown.length;
  const button = document.getElementById('nvDeleteMeds');
  button.disabled = nv.selected.size === 0;
  button.lastChild.textContent = nv.selected.size ? ` Delete (${nv.selected.size})` : ' Delete';
}

function selectAllMedications(checked) {
  nvFilteredMedications().forEach(m => { if (checked) nv.selected.add(m.id); else nv.selected.delete(m.id); });
  renderNurseMedications();
}

async function setNurseMedicationStatus(id, status) {
  try {
    await nvApi('PATCH', `/api/nursing/medications/${id}`, { status });
    nvToast(status === 'Pending' ? 'Dose set back to pending.' : `Dose marked ${status.toLowerCase()}.`);
  } catch (error) {
    nvToast(error.message);
  }
  loadNurseDashboard();
}

async function deleteSelectedMedications() {
  const ids = [...nv.selected];
  if (!ids.length) return;
  const words = ids.length === 1 ? 'this dose' : `these ${ids.length} doses`;
  if (!window.confirm(`Delete ${words} from today's round? Use this only for doses added by mistake.`)) return;
  let failed = 0;
  for (const id of ids) {
    try {
      await nvApi('DELETE', `/api/nursing/medications/${id}`);
      nv.selected.delete(id);
    } catch (error) {
      failed += 1;
    }
  }
  nvToast(failed ? `${failed} could not be deleted.` : `Deleted ${ids.length === 1 ? '1 dose' : ids.length + ' doses'}.`);
  loadNurseDashboard();
}

// ── Doctor instructions ──────────────────────────────────────────────────────

function renderNurseInstructions() {
  const list = document.getElementById('nvInstructions');
  const items = nv.data.instructions;
  const icons = ['fa-droplet', 'fa-syringe', 'fa-file-medical', 'fa-stethoscope', 'fa-notes-medical'];
  list.replaceChildren(...items.map((note, i) => nvEl('li', {}, [
    nvEl('span', { className: 'nv-instruction-icon', innerHTML: `<i class="fa-solid ${icons[i % icons.length]}" aria-hidden="true"></i>` }),
    nvEl('div', {}, [
      nvEl('p', { className: 'nv-instruction-text', textContent: note.body }),
      nvEl('p', { className: 'nv-instruction-meta', textContent: `${note.author} · ${nvWhen(note.created_at)}` }),
    ]),
  ])));
  if (!items.length) {
    list.append(nvEl('li', { className: 'nv-empty', textContent: 'No instructions from a doctor yet. Notes a doctor adds to the caseload show here.' }));
  }
}

// ── Dialogs ──────────────────────────────────────────────────────────────────

function nvPatientOptions() {
  const labels = new Map();
  nv.data.patients.forEach(p => labels.set(`${p.name} (${p.displayId || p.id})`, p.id));
  return labels;
}

function nvPatientField(labels, selectedId) {
  const options = [...labels.keys()];
  const current = options.find(label => labels.get(label) === selectedId);
  return { name: 'patient', label: 'Patient', type: 'select', options, value: current, full: true };
}

function nvNeedsData() {
  if (nv.data && nv.data.patients.length) return false;
  nvToast(nv.data ? 'Add a patient to the caseload first.' : 'Still loading. Try again in a moment.');
  return true;
}

function openNurseVitals(patientId) {
  if (nvNeedsData()) return;
  const labels = nvPatientOptions();
  naFormDialog({
    eyebrow: 'NURSE · UPDATE RECORD',
    title: 'Record vital signs',
    intro: 'Fill in what you measured; leave the rest blank. The latest blood pressure and weight update the caseload.',
    fields: [
      nvPatientField(labels, patientId || nv.patientId),
      { name: 'systolic', label: 'Systolic (mmHg)', type: 'number', min: 50, max: 260, step: 1, placeholder: '120' },
      { name: 'diastolic', label: 'Diastolic (mmHg)', type: 'number', min: 30, max: 160, step: 1, placeholder: '80' },
      { name: 'pulse', label: 'Pulse (bpm)', type: 'number', min: 30, max: 220, step: 1, placeholder: '76' },
      { name: 'temperature', label: 'Temperature (°C)', type: 'number', min: 33, max: 43, step: 0.1, placeholder: '36.8' },
      { name: 'weightKg', label: 'Weight (kg)', type: 'number', min: 25, max: 250, step: 0.1, placeholder: '64.5' },
      { name: 'note', label: 'Note (optional)', type: 'textarea', rows: 2, full: true },
    ],
    submitLabel: 'Save vital signs',
    onSubmit: async values => {
      const id = labels.get(values.patient);
      await nvApi('POST', '/api/nursing/vitals', { ...values, patientId: id });
      nv.patientId = id;
      nvToast('Vital signs saved.');
      loadNurseDashboard();
    },
  });
}

function openNurseRequest() {
  if (nvNeedsData()) return;
  const labels = nvPatientOptions();
  naFormDialog({
    eyebrow: 'NURSE',
    title: 'New pharmacy or lab request',
    intro: 'Record a request a doctor has ordered, so you can follow it until it is done.',
    fields: [
      nvPatientField(labels, nv.patientId),
      { name: 'department', label: 'Department', type: 'select', options: ['Laboratory', 'Pharmacy'], full: true },
      { name: 'item', label: 'Test or medicine', placeholder: 'For example: Complete blood count', required: true, full: true },
    ],
    submitLabel: 'Create request',
    onSubmit: async values => {
      await nvApi('POST', '/api/nursing/requests', { ...values, patientId: labels.get(values.patient) });
      nvToast('Request created.');
      loadNurseDashboard();
    },
  });
}

function openNurseMedication() {
  if (nvNeedsData()) return;
  const labels = nvPatientOptions();
  naFormDialog({
    eyebrow: "NURSE · TODAY'S ROUND",
    title: 'Add a dose',
    intro: "Copy it exactly as written on the patient's chart.",
    fields: [
      nvPatientField(labels, nv.patientId),
      { name: 'medication', label: 'Medication', placeholder: 'As on the chart', required: true, full: true },
      { name: 'dose', label: 'Dose', placeholder: 'For example: 500 mg', required: true },
      { name: 'dueAt', label: 'Due at', type: 'time', required: true },
    ],
    submitLabel: 'Add to round',
    onSubmit: async values => {
      await nvApi('POST', '/api/nursing/medications', { ...values, patientId: labels.get(values.patient) });
      nvToast("Dose added to today's round.");
      loadNurseDashboard();
    },
  });
}

// ── Export ───────────────────────────────────────────────────────────────────

function nvDownloadCsv(filename, header, rows) {
  const cell = value => {
    const text = String(value === null || value === undefined ? '' : value);
    return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  };
  const csv = [header, ...rows].map(row => row.map(cell).join(',')).join('\r\n');
  const link = nvEl('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: filename });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function exportNurseRequests() {
  if (!nv.data) return;
  const rows = nvFilteredRequests();
  if (!rows.length) { nvToast('No requests to export.'); return; }
  nvDownloadCsv(`requests-${nv.data.today}.csv`,
    ['Request ID', 'Patient', 'Test or medicine', 'Department', 'Status', 'Requested by', 'Requested at'],
    rows.map(r => [r.code, r.patientName, r.item, r.department, r.status, r.requestedBy, nvStamp(r.requestedAt)]));
}

function exportNurseMedications() {
  if (!nv.data) return;
  const rows = nvFilteredMedications();
  if (!rows.length) { nvToast('No doses to export.'); return; }
  nvDownloadCsv(`medication-round-${nv.data.today}.csv`,
    ['Patient', 'Medication', 'Dose', 'Due', 'Status', 'Recorded by', 'Recorded at'],
    rows.map(m => [m.patientName, m.medication, m.dose, m.dueAt, m.status, m.statusBy, nvStamp(m.statusAt)]));
}

Object.assign(window, {
  startNurse, loadNurseDashboard, selectNursePatient, renderNurseRequests, renderNurseMedications,
  selectAllMedications, deleteSelectedMedications, openNurseVitals, openNurseRequest, openNurseMedication,
  exportNurseRequests, exportNurseMedications,
  loadNurseChecks, shiftNurseChecksDay, setNurseChecksFilter, checkInNursePatient, openNurseCheck,
});
