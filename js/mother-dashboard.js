/**
 * mother-dashboard.js
 * The pregnant woman's dashboard, live from /api/my-dashboard: her pregnancy week by week, due date,
 * check-ups (prenatal, postnatal, home visits), clinic days, health records her care team shared,
 * reminders and advice from her health workers, announcements, nutrition tips, warning signs, and how
 * to reach the health facility. Replaces the sample figures on the dashboard, appointments and profile pages.
 *
 * Loads after patient-actions.js and care-module.js: it runs once her record (loadPatientRecord) is in.
 */

'use strict';

const md = { user: null, data: null, loadedAt: 0, loading: false, refreshTimer: null };

const MD_TRIMESTERS = { 1: 'First trimester', 2: 'Second trimester', 3: 'Third trimester' };
const MD_KIND_LABELS = { prenatal: 'Prenatal check-up', postnatal: 'Postnatal check-up', home: 'Home visit' };

// ── Small helpers ─────────────────────────────────────────────────────────────

function mdEl(tag, props, children) {
  const el = Object.assign(document.createElement(tag), props || {});
  (children || []).forEach(child => { if (child !== null && child !== undefined && child !== false) el.append(child); });
  return el;
}

// append / replaceChildren with optional parts: leave out the ones that are not there.
function mdKids(...nodes) {
  return nodes.filter(node => node !== null && node !== undefined && node !== false);
}

function mdIcon(name) {
  return mdEl('i', { className: name, ariaHidden: 'true' });
}

async function mdApi(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || "Couldn't reach the server. Check your connection.");
    error.status = response.status;
    throw error;
  }
  return data;
}

function mdToast(message) {
  if (typeof showToast === 'function') showToast(message, 'patientToast');
}

function mdLocalIso(date) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function mdParse(value) {
  if (!value) return null;
  const textValue = String(value);
  // Dates alone are calendar days; database times are UTC.
  const date = /^\d{4}-\d{2}-\d{2}$/.test(textValue) ? new Date(textValue + 'T00:00') : new Date(textValue.replace(' ', 'T') + 'Z');
  return Number.isNaN(date.getTime()) ? null : date;
}

function mdDate(value, style = 'long') {
  const date = mdParse(value);
  if (!date) return value || '';
  const options = style === 'short' ? { day: 'numeric', month: 'short' }
    : style === 'weekday' ? { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }
      : { day: '2-digit', month: 'short', year: 'numeric' };
  return date.toLocaleDateString('en-GB', options);
}

function mdClock(time) {
  if (!time) return '';
  const [h, m] = String(time).split(':').map(Number);
  if (Number.isNaN(h)) return time;
  return `${(h % 12) || 12}:${String(m || 0).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

function mdWhen(value) {
  const date = mdParse(value);
  if (!date) return value || '';
  const today = mdLocalIso(new Date());
  const yesterday = mdLocalIso(new Date(Date.now() - 86400000));
  const day = mdLocalIso(date);
  const hasTime = !/^\d{4}-\d{2}-\d{2}$/.test(String(value));
  const time = hasTime ? ', ' + date.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }) : '';
  if (day === today) return 'Today' + time;
  if (day === yesterday) return 'Yesterday' + time;
  return mdDate(value) + time;
}

function mdInitials(name) {
  return String(name || '').split(/\s+/).filter(Boolean).map(word => word[0].toUpperCase()).slice(0, 2).join('') || '?';
}

function mdFirstName(name) {
  return String(name || '').trim().split(/\s+/)[0] || '';
}

function mdSplitUnit(value) {
  const match = String(value || '').match(/^([\d.,]+)\s*(.*)$/);
  return match ? [match[1], match[2]] : [value || '—', ''];
}

function mdEmpty(text) {
  return mdEl('p', { className: 'md-empty', textContent: text });
}

function mdPanel(id, title, sub, extraClass) {
  let panel = document.getElementById(id);
  if (!panel) panel = mdEl('section', { id, className: 'patient-panel md-panel' + (extraClass ? ' ' + extraClass : '') });
  const heading = mdEl('header', { className: 'patient-panel-heading' }, [
    mdEl('div', {}, [mdEl('h2', { textContent: title }), sub ? mdEl('p', { textContent: sub }) : null]),
  ]);
  panel.replaceChildren(heading);
  panel.hidden = false;
  return panel;
}

function mdPlace(panel, anchorSelector, where) {
  if (panel.isConnected) return panel;
  const anchor = document.querySelector(anchorSelector);
  if (anchor) anchor.insertAdjacentElement(where || 'afterend', panel);
  return panel;
}

// ── Loading ───────────────────────────────────────────────────────────────────

async function mdLoad() {
  let data;
  try {
    data = await mdApi('GET', '/api/my-dashboard');
  } catch (error) {
    // 404 here means the server does not know this address: it was started before the dashboard was added.
    mdToast(error.status === 404
      ? 'Your dashboard needs the newer server. Close the server window, start it again, then reload this page.'
      : "Couldn't load your dashboard: " + error.message);
    return;
  }
  md.data = data;
  md.loadedAt = Date.now();
  const steps = [
    mdRenderIdentity, mdRenderHero, mdRenderStats, mdRenderProgress, mdRenderVitals, mdRenderNextVisit,
    mdRenderAnnouncements, mdRenderWeek, mdRenderRecords, mdRenderClinicDays, mdRenderTips,
    mdRenderFacility, mdRenderActivity, mdRenderCareUpdates, mdRenderAppointments, mdRenderProfile,
    mdRenderRecordsPage, mdRenderPostpartumPage,
  ];
  steps.forEach(step => {
    try {
      step(data);
    } catch (error) {
      console.error('Dashboard section failed:', step.name, error); // eslint-disable-line no-console
    }
  });
}

// Her record loads first (profile, readings, checklists, documents); the dashboard follows.
if (typeof loadPatientRecord === 'function') {
  const mdLoadRecord = loadPatientRecord;
  window.loadPatientRecord = async function (user) {
    // Another mother may have used this browser before: never show her figures while this one loads.
    if (!md.user || !user || md.user.id !== user.id) md.data = null;
    md.user = user;
    md.loading = true;
    try {
      await mdLoadRecord(user);
    } finally {
      md.loading = false;
    }
    await mdLoad();
  };
  loadPatientRecord = window.loadPatientRecord; // eslint-disable-line no-func-assign
}

// A reading she logs updates the cards at once (patient-actions.js); the weight trend and activity follow.
if (typeof naApplyReading === 'function') {
  const mdApplyReading = naApplyReading;
  window.naApplyReading = function (reading) {
    mdApplyReading(reading);
    if (!md.user || md.loading) return;
    window.clearTimeout(md.refreshTimer);
    md.refreshTimer = window.setTimeout(mdLoad, 300);
  };
  naApplyReading = window.naApplyReading; // eslint-disable-line no-func-assign
}

// The care module's "next appointment" card would show only clinic bookings: show her whole schedule instead.
if (typeof cmLoadMotherNextVisit === 'function') {
  window.cmLoadMotherNextVisit = async function () { if (md.data) mdRenderNextVisit(md.data); };
  cmLoadMotherNextVisit = window.cmLoadMotherNextVisit; // eslint-disable-line no-func-assign
}

// Coming back to the app after a while: fetch the latest.
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !md.user || Date.now() - md.loadedAt < 5 * 60 * 1000) return;
  if (document.querySelector('#page-dashboard.active, #page-appointments.active, #page-profile.active')) mdLoad();
});

// ── Header, greeting, hero ────────────────────────────────────────────────────

function mdRenderIdentity(d) {
  const first = mdFirstName(d.name);
  document.querySelectorAll('.patient-user-chip').forEach(chip => {
    const avatar = chip.querySelector('.patient-user-avatar');
    if (avatar) avatar.textContent = mdInitials(d.name);
    const strong = chip.querySelector('.patient-user-info strong');
    if (strong) strong.textContent = first;
    const small = chip.querySelector('.patient-user-info small');
    if (small) small.textContent = d.patientId ? `Patient · ${d.patientId}` : 'Patient';
  });
  const hour = new Date().getHours();
  const hello = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const welcome = document.querySelector('#page-dashboard .patient-welcome');
  if (!welcome) return;
  welcome.querySelector('h1').textContent = `${hello}, ${first}.`;
  const p = d.pregnancy;
  welcome.querySelector('.patient-welcome > div > p:not(.patient-eyebrow)').textContent =
    p.stage === 'postpartum' ? 'Here is your care after the birth, and what is coming up next.'
      : p.stage === 'unknown' ? 'Add your due date, or the first day of your last period, to follow your pregnancy week by week.'
        : 'Here is how you and your baby are doing this week, and what is coming up next.';
  welcome.querySelector('.patient-eyebrow').textContent = 'MY DASHBOARD';
}

function mdRenderHero(d) {
  const chips = document.querySelector('#page-dashboard .dash-week-chips');
  if (!chips) return;
  const p = d.pregnancy;
  const done = chips.querySelector('.dash-week-chip--done');
  const left = chips.querySelector('.dash-week-chip--left');
  const chip = (el, number, label) => el.replaceChildren(mdEl('strong', { textContent: number }), document.createTextNode(' ' + label));
  chips.hidden = !(p.stage === 'pregnant' || p.stage === 'overdue');
  if (chips.hidden) return;
  chip(done, p.weeks, p.weeks === 1 ? 'week completed' : 'weeks completed');
  if (p.stage === 'overdue') chip(left, p.daysPastDue, p.daysPastDue === 1 ? 'day past due' : 'days past due');
  else chip(left, p.weeksToGo, p.weeksToGo === 1 ? 'week to go' : 'weeks to go');
}

// ── Summary cards and pregnancy progress ──────────────────────────────────────

function mdStatCard(label, value, note) {
  return mdEl('article', { className: 'patient-stat-card' }, [
    mdEl('span', { textContent: label }), mdEl('strong', { textContent: value }), mdEl('small', { textContent: note }),
  ]);
}

function mdNextItem(d) {
  return (d.schedule.upcoming || [])[0] || null;
}

function mdRenderStats(d) {
  const grid = document.querySelector('#page-dashboard .patient-stat-grid');
  if (!grid) return;
  const p = d.pregnancy;
  const w = d.weekly;
  const next = mdNextItem(d);
  const nextText = next ? `Next: ${mdDate(next.date, 'short')}` : 'None booked yet';
  const team = d.careTeam.team[0];
  if (p.stage === 'postpartum') {
    grid.replaceChildren(
      mdStatCard('STAGE', 'After birth', 'Postnatal care'),
      mdStatCard('POSTNATAL CHECK-UPS', String(d.schedule.completedCheckups - d.schedule.completedPrenatal), 'Completed'),
      mdStatCard('NEXT VISIT', next ? mdDate(next.date, 'short') : '—', next ? next.title : 'None booked yet'),
      mdStatCard('YOUR HEALTH WORKER', team ? mdFirstName(team.name) : '—', team ? team.role : 'Not assigned yet'),
    );
    return;
  }
  const known = p.stage === 'pregnant' || p.stage === 'overdue';
  grid.replaceChildren(
    mdStatCard('WEEKS PREGNANT', known ? `${p.weeks}w ${p.days}d` : '—',
      known ? (p.stage === 'overdue' ? 'Past your due date' : MD_TRIMESTERS[p.trimester]) : 'Add your due date'),
    mdStatCard('BABY SIZE', w ? w.length : '—', w ? `About the size of ${w.size}` : known ? 'Shown from week 4' : 'Shown once your due date is known'),
    mdStatCard('ESTIMATED WEIGHT', w ? w.weight : '—', w ? 'Average for this week' : '—'),
    mdStatCard('CHECK-UPS DONE', `${d.schedule.completedPrenatal} of 8`, nextText),
  );
}

function mdEnsureEddNote() {
  let note = document.getElementById('mdEddNote');
  if (note) return note;
  note = mdEl('div', { id: 'mdEddNote', className: 'md-edd-note' });
  document.querySelector('#page-dashboard .due-date-row')?.insertAdjacentElement('afterend', note);
  return note;
}

function mdRenderProgress(d) {
  const panel = document.querySelector('#page-dashboard .pregnancy-progress');
  if (!panel) return;
  const p = d.pregnancy;
  const w = d.weekly;
  const known = p.stage === 'pregnant' || p.stage === 'overdue';
  const heading = panel.querySelector('.patient-panel-heading p');
  const badge = panel.querySelector('.progress-badge');
  if (p.stage === 'postpartum') {
    heading.textContent = 'Your baby is here';
    badge.textContent = 'After birth';
  } else if (known) {
    heading.textContent = `${p.stage === 'overdue' ? 'Past your due date' : MD_TRIMESTERS[p.trimester]} · ${p.weeks} weeks`;
    badge.textContent = `${p.percent}% of the way`;
  } else {
    heading.textContent = 'Due date not set yet';
    badge.textContent = '—';
  }
  const [eddBox, daysBox] = panel.querySelectorAll('.due-date-row > div');
  if (eddBox) eddBox.querySelector('strong').textContent = p.edd ? mdDate(p.edd) : 'Not set yet';
  if (daysBox) {
    daysBox.querySelector('span').textContent = p.stage === 'overdue' ? 'Days past due' : 'Days to go';
    daysBox.querySelector('strong').textContent = known ? String(p.stage === 'overdue' ? p.daysPastDue : p.daysToGo) : '—';
  }
  const sources = {
    'care team': 'Your due date was set by your care team.',
    you: 'This is the due date you entered.',
    'last period': 'Worked out from the first day of your last period (280 days).',
  };
  const note = mdEnsureEddNote();
  note.replaceChildren(
    mdEl('span', { textContent: sources[p.eddSource] || 'Tell us the first day of your last period, or your due date.' }),
    mdEl('button', { type: 'button', className: 'patient-button patient-button-outline', onclick: mdEditPregnancy }, [
      mdIcon('fa-solid fa-pen'), document.createTextNode(' Pregnancy details')]),
  );
  const track = panel.querySelector('.pregnancy-photo-track');
  if (track) {
    const share = p.stage === 'postpartum' ? 1 : known ? Math.min(1, p.percent / 100) : 0;
    track.style.setProperty('--week-progress', share.toFixed(3));
    const thumb = track.querySelector('.pregnancy-progress-thumb');
    if (thumb) thumb.textContent = p.stage === 'postpartum' ? '40' : known ? String(Math.min(p.weeks, 42)) : '?';
  }
  const cards = panel.querySelectorAll('.pregnancy-detail-card');
  const card = (el, label, value, unit, text) => {
    if (!el) return;
    el.querySelector('span').textContent = label;
    el.querySelector('strong').replaceChildren(document.createTextNode(value + ' '), mdEl('small', { textContent: unit }));
    el.querySelector('p').textContent = text;
  };
  const [length, lengthUnit] = w ? mdSplitUnit(w.length) : ['—', ''];
  const [weight, weightUnit] = w ? mdSplitUnit(w.weight) : ['—', ''];
  card(cards[0], 'BABY LENGTH', length, lengthUnit, w ? 'Average, crown to heel' : 'Shown during pregnancy');
  card(cards[1], 'ESTIMATED WEIGHT', weight, weightUnit, w ? `About ${w.size}` : 'Shown during pregnancy');
  const next = mdNextItem(d);
  card(cards[2], 'PRENATAL CHECK-UPS', String(d.schedule.completedPrenatal), '/ 8',
    next ? `Next: ${mdDate(next.date, 'short')}` : 'WHO advises at least 8');
}

function mdEditPregnancy() {
  const p = md.data && md.data.pregnancy;
  if (!p || typeof naFormDialog !== 'function') return;
  const today = mdLocalIso(new Date());
  const earliest = mdLocalIso(new Date(Date.now() - 308 * 86400000));
  // A due date worked out from her last period is not one she typed: leave the field empty, so a
  // corrected last period gives a new due date.
  const lmp = mdParse(p.lmp);
  const workedOut = lmp ? mdLocalIso(new Date(lmp.getFullYear(), lmp.getMonth(), lmp.getDate() + 280)) : '';
  const ownEdd = p.ownEdd && p.ownEdd !== workedOut ? p.ownEdd : '';
  naFormDialog({
    eyebrow: 'MY PREGNANCY',
    title: 'Pregnancy details',
    intro: p.eddSource === 'care team'
      ? `Your care team set your due date to ${mdDate(p.edd)}. It stays the date on your dashboard; what you enter here is kept for them to see.`
      : 'Enter the first day of your last period and we work out your due date, or enter the due date your health worker gave you.',
    fields: [
      { name: 'lmp', label: 'First day of your last period', type: 'date', value: p.lmp, min: earliest, max: today },
      { name: 'edd', label: 'Due date (if you know it)', type: 'date', value: ownEdd, hint: 'Leave empty to work it out from your last period.' },
      { name: 'gravida', label: 'Times pregnant, including now', type: 'number', min: 0, max: 20, value: p.gravida },
      { name: 'para', label: 'Births so far', type: 'number', min: 0, max: 20, value: p.para },
    ],
    submitLabel: 'Save',
    onSubmit: async values => {
      if (values.gravida !== '' && values.para !== '' && Number(values.para) > Number(values.gravida)) {
        return 'Births cannot be more than the times you have been pregnant.';
      }
      await mdApi('PATCH', '/api/my-pregnancy', values);
      mdToast('Your pregnancy details are saved.');
      await mdLoad();
      return undefined;
    },
  });
}

// ── Vital signs and weight trend ──────────────────────────────────────────────

function mdMeasurements(d) {
  const events = [];
  (d.health.readings || []).forEach(r => events.push({ when: r.recordedAt, at: mdParse(r.recordedAt), source: 'home', ...r }));
  (d.health.checkups || []).forEach(c => events.push({ when: c.date, at: mdParse(c.date), source: 'clinic', ...(c.vitals || {}) }));
  (d.health.vitals || []).forEach(v => events.push({ when: v.recordedAt, at: mdParse(v.recordedAt), source: 'clinic', ...v }));
  return events.filter(e => e.at).sort((a, b) => b.at - a.at);
}

function mdBpNote(sys, dia) {
  return typeof naBpStatus === 'function' ? naBpStatus(+sys, +dia) : '';
}

function mdRenderVitals(d) {
  const cards = document.querySelectorAll('#page-dashboard .vital-card');
  if (!cards.length) return;
  const events = mdMeasurements(d);
  const latest = test => events.find(test);
  const where = e => (e.source === 'clinic' ? 'At the clinic · ' : 'Logged · ') + mdWhen(e.when);
  const set = (card, value, unit, note) => {
    card.querySelector('strong').replaceChildren(document.createTextNode(value + ' '), mdEl('small', { textContent: unit }));
    card.querySelector('p').textContent = note;
  };
  const bp = latest(e => e.systolic && e.diastolic);
  const weight = latest(e => e.weightKg);
  const heart = latest(e => e.fetalHeartRate);
  const glucose = latest(e => e.glucose);
  set(cards[0], bp ? `${bp.systolic}/${bp.diastolic}` : '—', 'mmHg', bp ? `${mdBpNote(bp.systolic, bp.diastolic)} · ${mdWhen(bp.when)}` : 'Not recorded yet');
  set(cards[1], weight ? weight.weightKg : '—', 'kg', weight ? where(weight) : 'Not recorded yet');
  if (cards[2]) set(cards[2], heart ? heart.fetalHeartRate : '—', 'bpm', heart ? where(heart) : 'Not recorded yet');
  if (cards[3]) set(cards[3], glucose ? glucose.glucose : '—', 'mmol/L', glucose ? where(glucose) : 'Not recorded yet');
  const sub = document.querySelector('#page-dashboard .vitals-panel .patient-panel-heading p');
  if (sub) sub.textContent = 'Your own readings and those taken at your check-ups';
  mdRenderWeightTrend(events);
}

function mdRenderWeightTrend(events) {
  const heading = document.querySelector('#page-dashboard .weight-trend-heading span');
  const chart = document.querySelector('#page-dashboard .weight-chart');
  if (!heading || !chart) return;
  const seen = new Set();
  const points = events.filter(e => e.weightKg).slice(0, 12).reverse()
    .filter(e => { const key = mdLocalIso(e.at) + e.weightKg; if (seen.has(key)) return false; seen.add(key); return true; });
  const svg = chart.querySelector('svg');
  const labels = chart.querySelector('div');
  if (points.length < 2) {
    heading.textContent = points.length ? 'Log your weight again to see the trend' : 'Log your weight to see the trend';
    chart.classList.add('md-chart-empty');
    svg.querySelectorAll('path').forEach(path => path.setAttribute('d', ''));
    labels.replaceChildren();
    chart.setAttribute('aria-label', 'No weight trend yet');
    return;
  }
  chart.classList.remove('md-chart-empty');
  const weights = points.map(p => Number(p.weightKg));
  const low = Math.min(...weights) - 1;
  const high = Math.max(...weights) + 1;
  const x = i => (i / (points.length - 1)) * 600;
  const y = kg => 82 - ((kg - low) / (high - low)) * 70;
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(Number(p.weightKg)).toFixed(1)}`).join(' ');
  svg.querySelector('.weight-chart-line')?.setAttribute('d', line);
  svg.querySelector('.weight-chart-area')?.setAttribute('d', `${line} L600 92 L0 92 Z`);
  const change = weights[weights.length - 1] - weights[0];
  heading.textContent = `${change >= 0 ? '+' : ''}${change.toFixed(1)} kg since ${mdDate(mdLocalIso(points[0].at), 'short')}`;
  const step = Math.max(1, Math.ceil(points.length / 7));
  labels.replaceChildren(...points.filter((_, i) => i % step === 0 || i === points.length - 1)
    .map(p => mdEl('span', { textContent: mdDate(mdLocalIso(p.at), 'short') })));
  chart.setAttribute('aria-label', `Your weight from ${mdDate(mdLocalIso(points[0].at))} to ${mdDate(mdLocalIso(points[points.length - 1].at))}: `
    + points.map(p => `${p.weightKg} kg`).join(', '));
}

// ── Next appointment ──────────────────────────────────────────────────────────

function mdRenderNextVisit(d) {
  const card = document.getElementById('patientAppointments');
  if (!card) return;
  const next = mdNextItem(d);
  const [title, when, where] = ['h2', 'p:nth-of-type(1)', 'p:nth-of-type(2)'].map(q => card.querySelector(q));
  const who = card.querySelector('.appointment-provider');
  if (!next) {
    title.textContent = 'No check-up scheduled';
    when.replaceChildren(mdIcon('fa-regular fa-clock'), ' Request one with “Schedule a check-up”');
    where.hidden = true;
    who.hidden = true;
    return;
  }
  title.textContent = next.title + (next.approval === 'pending' ? ' (waiting for confirmation)' : '');
  when.replaceChildren(mdIcon('fa-regular fa-clock'), ` ${mdDate(next.date, 'weekday')}${next.time ? ' · ' + mdClock(next.time) : ''}`);
  where.hidden = false;
  where.replaceChildren(mdIcon('fa-solid fa-location-dot'), ' ' + (next.location || d.facility.facility_name || 'Health center'));
  who.hidden = !next.with;
  if (next.with) who.replaceChildren(mdEl('span', { textContent: mdInitials(next.with) }), document.createTextNode(' ' + next.with));
}

// ── Announcements, weekly update, records ─────────────────────────────────────

function mdRenderAnnouncements(d) {
  let box = document.getElementById('mdAnnouncements');
  if (!box) {
    box = mdEl('section', { id: 'mdAnnouncements', className: 'md-announcements', ariaLabel: 'Health announcements' });
    mdPlace(box, '#page-dashboard .patient-stat-grid', 'beforebegin');
  }
  box.hidden = !d.announcements.length;
  box.replaceChildren(...d.announcements.slice(0, 3).map(a => mdEl('article', { className: 'md-announcement md-priority-' + a.priority }, [
    mdIcon(a.priority === 'urgent' ? 'fa-solid fa-triangle-exclamation' : 'fa-solid fa-bullhorn'),
    mdEl('div', {}, [
      mdEl('strong', { textContent: a.title }),
      mdEl('p', { textContent: a.body }),
      mdEl('small', { textContent: `${d.facility.facility_name || 'Health center'} · ${mdDate(a.startsOn)}` }),
    ]),
  ])));
}

function mdRenderWeek(d) {
  const p = d.pregnancy;
  if (p.stage === 'postpartum') {
    document.getElementById('mdWeek')?.setAttribute('hidden', '');
    return;
  }
  const w = d.weekly;
  if (!w) {
    const panel = mdPanel('mdWeek', 'Week by week', 'Your weekly pregnancy update', 'md-week-panel');
    panel.append(mdEl('div', { className: 'md-panel-body' }, [
      mdEmpty(p.stage === 'unknown'
        ? 'Add the first day of your last period, or your due date, and you will see how your baby grows each week.'
        : 'Your weekly update starts at week 4.'),
      p.stage === 'unknown' ? mdEl('button', { type: 'button', className: 'patient-button patient-button-primary', onclick: mdEditPregnancy, textContent: 'Add pregnancy details' }) : null,
    ]));
    mdPlace(panel, '#page-dashboard .pregnancy-progress');
    return;
  }
  const panel = mdPanel('mdWeek', `Week ${w.week}`, 'This week for your baby and you', 'md-week-panel');
  panel.append(mdEl('div', { className: 'md-panel-body md-week' }, [
    mdEl('div', { className: 'md-week-size' }, [
      mdEl('span', { className: 'md-week-badge', textContent: w.week }),
      mdEl('div', {}, [
        mdEl('strong', { textContent: `About the size of ${w.size}` }),
        mdEl('small', { textContent: `${w.length} · ${w.weight}` }),
      ]),
    ]),
    mdEl('div', { className: 'md-week-cols' }, [
      mdEl('div', {}, [mdEl('h3', {}, [mdIcon('fa-solid fa-baby'), document.createTextNode(' Your baby')]), mdEl('p', { textContent: w.baby })]),
      mdEl('div', {}, [mdEl('h3', {}, [mdIcon('fa-regular fa-heart'), document.createTextNode(' You')]), mdEl('p', { textContent: w.you })]),
    ]),
  ]));
  mdPlace(panel, '#page-dashboard .pregnancy-progress');
}

function mdVitalsText(v) {
  const parts = [];
  if (v.systolic && v.diastolic) parts.push(`BP ${v.systolic}/${v.diastolic}`);
  if (v.weightKg) parts.push(`${v.weightKg} kg`);
  if (v.fetalHeartRate) parts.push(`baby's heart ${v.fetalHeartRate} bpm`);
  if (v.fundalHeight) parts.push(`fundal height ${v.fundalHeight} cm`);
  if (v.temperature) parts.push(`${v.temperature} °C`);
  return parts.join(' · ');
}

function mdListItem(icon, title, meta, text) {
  return mdEl('li', {}, [
    mdIcon(icon),
    mdEl('div', {}, [
      mdEl('strong', { textContent: title }),
      meta ? mdEl('small', { textContent: meta }) : null,
      text ? mdEl('p', { textContent: text }) : null,
    ]),
  ]);
}

function mdRenderRecords(d) {
  const h = d.health;
  const panel = mdPanel('mdRecords', 'My health records', 'Check-ups and results your care team shared with you', 'md-records-panel');
  const section = (title, items, emptyText) => mdEl('div', { className: 'md-record-block' }, [
    mdEl('h3', { textContent: title }),
    items.length ? mdEl('ul', { className: 'md-list' }, items) : mdEmpty(emptyText),
  ]);
  panel.append(mdEl('div', { className: 'md-panel-body md-records' }, [
    section('Advice from your doctor', h.advice.map(a => mdListItem('fa-solid fa-user-doctor', a.text, `${a.fromName} · ${mdWhen(a.at)}`)),
      'No advice shared yet.'),
    section('Check-ups', h.checkups.map(c => mdListItem('fa-solid fa-stethoscope', MD_KIND_LABELS[c.kind] || 'Check-up',
      `${mdDate(c.date)}${c.recordedBy ? ' · ' + c.recordedBy : ''}`, mdVitalsText(c.vitals || {}))), 'No check-ups recorded yet.'),
    section('Laboratory results', h.labs.map(l => mdListItem('fa-solid fa-vial', `${l.testName}: ${l.result}`,
      `${mdDate(l.takenOn)}${l.reviewedBy ? ' · reviewed by ' + l.reviewedBy : ''}`, l.reviewNote)), 'No results shared with you yet.'),
  ]), mdEl('p', { className: 'md-footnote', textContent: 'Your care team decides which results to share here. Ask them about anything you are unsure of.' }));
  mdPlace(panel, '#page-dashboard .vitals-panel');
}

// ── Side column: clinic days, warning signs, tips, facility ───────────────────

function mdRenderClinicDays(d) {
  const panel = mdPanel('mdClinicDays', 'Clinic days', 'Services at the health center in the next 3 weeks', 'md-side-panel');
  panel.append(d.clinicSessions.length ? mdEl('ul', { className: 'md-list md-sessions' }, d.clinicSessions.slice(0, 6).map(s => mdEl('li', {}, [
    mdEl('span', { className: 'md-date-badge' }, [
      mdEl('strong', { textContent: mdParse(s.date)?.getDate() ?? '' }),
      mdEl('small', { textContent: mdParse(s.date)?.toLocaleDateString('en-GB', { month: 'short' }) ?? '' }),
    ]),
    mdEl('div', {}, [
      mdEl('strong', { textContent: s.title }),
      mdEl('small', { textContent: [`${mdClock(s.start)} – ${mdClock(s.end)}`, s.facility].filter(Boolean).join(' · ') }),
    ]),
  ]))) : mdEl('div', { className: 'md-panel-body' }, [mdEmpty('No clinic days are posted yet.')]));
  mdPlace(panel, '#patientAppointments');
}

function mdRenderWarnings(d) {
  const panel = mdPanel('mdWarnings', 'Danger signs', 'Go to the health facility right away if you have any of these', 'md-side-panel md-warning-panel');
  const hotline = d.facility.emergency_hotline;
  panel.append(...mdKids(mdEl('ul', { className: 'md-warning-list' }, d.warningSigns.map(sign => mdEl('li', {}, [
    mdIcon('fa-solid fa-circle-exclamation'), mdEl('span', { textContent: sign }),
  ]))), hotline ? mdEl('a', { className: 'md-hotline', href: 'tel:' + hotline.replace(/[^\d+]/g, '') }, [
    mdIcon('fa-solid fa-phone'), document.createTextNode(` Emergency: ${hotline}`),
  ]) : null));
  mdPlace(panel, '#mdClinicDays');
}

function mdRenderTips(d) {
  const p = d.pregnancy;
  const sub = p.stage === 'postpartum' ? 'Caring for yourself after the birth'
    : p.trimester ? `Food and care for your ${MD_TRIMESTERS[p.trimester].toLowerCase()}` : 'Food and care during pregnancy';
  const panel = mdPanel('mdTips', 'Health and nutrition tips', sub, 'md-side-panel');
  panel.append(...mdKids(mdEl('ul', { className: 'md-tip-list' }, d.tips.slice(0, 7).map(tip => mdEl('li', {}, [
    mdIcon('fa-solid fa-leaf'), mdEl('span', { textContent: tip }),
  ]))), p.stage !== 'postpartum' ? mdEl('p', { className: 'md-footnote', textContent: d.checkupAdvice }) : null));
  mdPlace(panel, '#mdClinicDays');
}

function mdRenderFacility(d) {
  const f = d.facility;
  const panel = mdPanel('mdFacility', f.facility_name || 'Your health center', 'How to reach the health center', 'md-side-panel');
  const rows = [
    f.facility_contact ? mdEl('a', { href: 'tel:' + f.facility_contact.replace(/[^\d+]/g, '') }, [mdIcon('fa-solid fa-phone'), document.createTextNode(' ' + f.facility_contact)]) : null,
    f.clinic_hours ? mdEl('span', {}, [mdIcon('fa-regular fa-clock'), document.createTextNode(' ' + f.clinic_hours)]) : null,
    ...d.careTeam.team.map(person => mdEl('span', {}, [
      mdIcon('fa-solid fa-user-nurse'),
      document.createTextNode(` ${person.role}: ${person.name}`),
      person.phone ? mdEl('a', { href: 'tel:' + person.phone.replace(/[^\d+]/g, ''), textContent: ' · ' + person.phone }) : null,
    ])),
  ].filter(Boolean);
  panel.append(mdEl('div', { className: 'md-panel-body md-contact' }, rows.length ? rows : [mdEmpty('Contact details are not set yet.')]));
  mdPlace(panel, '#mdTips');
}

// ── Recent activity and updates from the care team ────────────────────────────

function mdRenderActivity(d) {
  const list = document.querySelector('#page-dashboard .patient-activity-list');
  if (!list) return;
  const events = [];
  (d.health.readings || []).forEach(r => events.push({
    at: mdParse(r.recordedAt), when: r.recordedAt, title: 'Reading logged',
    text: [r.systolic && `${r.systolic}/${r.diastolic} mmHg · ${mdBpNote(r.systolic, r.diastolic)}`, r.weightKg && `${r.weightKg} kg`].filter(Boolean).join(' · '),
  }));
  (d.health.checkups || []).forEach(c => events.push({
    at: mdParse(c.date), when: c.date, title: `${MD_KIND_LABELS[c.kind] || 'Check-up'} done`, text: c.recordedBy ? `With ${c.recordedBy}` : '',
  }));
  (d.health.labs || []).forEach(l => events.push({ at: mdParse(l.takenOn), when: l.takenOn, title: 'Lab result shared', text: l.testName }));
  (d.careTeam.messages || []).forEach(m => events.push({ at: mdParse(m.createdAt), when: m.createdAt, title: m.title, text: m.body }));
  const recent = events.filter(e => e.at).sort((a, b) => b.at - a.at).slice(0, 6);
  list.replaceChildren(...(recent.length ? recent.map(e => mdEl('li', {}, [
    mdEl('strong', { textContent: e.title }), e.text ? mdEl('p', { textContent: e.text }) : null,
    mdEl('small', { textContent: mdWhen(e.when) }),
  ])) : [mdEl('li', {}, [mdEl('strong', { textContent: 'Nothing yet' }), mdEl('p', { textContent: 'Your readings, check-ups and messages show here.' })])]));
  const sub = list.closest('.patient-panel')?.querySelector('.patient-panel-heading p');
  if (sub) sub.textContent = 'Latest first';
}

const MD_MESSAGE_ICONS = {
  recommendation: 'fa-solid fa-user-doctor', checkup: 'fa-solid fa-stethoscope', education: 'fa-solid fa-book-open',
  instruction: 'fa-regular fa-note-sticky', lab: 'fa-solid fa-vial', appointment: 'fa-regular fa-calendar-check',
  reminder: 'fa-regular fa-bell',
};

function mdRenderCareUpdates(d) {
  const list = document.querySelector('#page-dashboard .patient-care-update-list');
  if (!list) return;
  const items = (d.careTeam.messages || []).slice(0, 8).map(m => mdEl('li', { className: m.read ? '' : 'md-unread' }, [
    mdIcon(MD_MESSAGE_ICONS[m.kind] || 'fa-regular fa-note-sticky'),
    mdEl('span', {}, [
      mdEl('strong', { textContent: m.title }),
      m.body ? document.createTextNode(' ' + m.body) : null,
      mdEl('small', { textContent: mdWhen(m.createdAt) }),
    ]),
  ]));
  list.replaceChildren(...(items.length ? items : [mdEl('li', {}, [
    mdIcon('fa-regular fa-heart'), mdEl('span', { textContent: 'Nothing new from your care team. Reminders and recommendations from your health workers show here.' }),
  ])]));
  const sub = list.closest('.patient-panel')?.querySelector('.patient-panel-heading p');
  if (sub) sub.textContent = 'Reminders and recommendations from your health workers';
}

// ── Appointments page ─────────────────────────────────────────────────────────

const MD_PAST_STATUS = {
  completed: ['Completed', 'appointment-status-completed'],
  missed: ['Missed', 'appointment-status-cancelled'],
  cancelled: ['Cancelled', 'appointment-status-cancelled'],
};

function mdAppointmentCard(item, d, past) {
  const key = `${item.title} · ${item.date}${item.time ? ' ' + item.time : ''}`;
  let status = ['Pending', 'appointment-status-pending'];
  if (item.approval === 'pending' && past) status = ['Not confirmed', 'appointment-status-cancelled'];
  else if (item.approval === 'pending') status = ['Waiting for confirmation', 'appointment-status-pending'];
  else if (item.approval === 'declined') status = ['Declined', 'appointment-status-cancelled'];
  else if (past) status = MD_PAST_STATUS[item.status] || ['Past', 'appointment-status-completed'];
  const place = item.location || (item.kind === 'home' ? 'At home' : d.facility.facility_name || 'Health center');
  const checkup = /check-?up/i.test(item.title || '');
  const description = item.note ? `Note from the clinic: ${item.note}`
    : item.kind === 'home' ? 'Your Barangay Health Worker visits you at home.'
      : item.kind === 'postnatal' && checkup ? 'Check-up for you and your baby after the birth.'
        : checkup ? 'Prenatal check-up with your care team.'
          : `${item.title} at ${place}.`;
  const card = mdEl('article', { className: 'appointment-card' + (past ? ' past-appointment-card' : '') }, [
    mdEl('div', { className: 'appointment-card-heading' }, [
      mdEl('h2', { textContent: item.title }),
      mdEl('span', { className: 'appointment-status ' + status[1], textContent: status[0] }),
    ]),
    mdEl('p', { className: 'appointment-datetime' }, [
      mdEl('span', {}, [mdIcon('fa-regular fa-calendar'), document.createTextNode(' ' + mdDate(item.date))]),
      mdEl('span', {}, [mdIcon('fa-regular fa-clock'), document.createTextNode(' ' + (item.time ? mdClock(item.time) : 'Time to be set'))]),
      mdEl('span', {}, [mdIcon(item.kind === 'home' ? 'fa-solid fa-house' : 'fa-solid fa-location-dot'), document.createTextNode(' ' + place)]),
    ]),
    mdEl('p', { className: 'appointment-description', textContent: description }),
    mdEl('div', { className: 'appointment-card-footer' }, [
      mdEl('span', { textContent: [item.with, item.source === 'clinic' ? '' : MD_KIND_LABELS[item.kind]].filter(Boolean).join(' · ') }),
      !past && item.source === 'clinic' && item.approval !== 'declined' ? mdEl('div', {}, [
        mdEl('button', { type: 'button', className: 'appointment-action appointment-reschedule', textContent: 'Reschedule', onclick() { rescheduleAppointment(this); } }),
        mdEl('button', { type: 'button', className: 'appointment-action appointment-cancel', textContent: 'Cancel', onclick() { cancelAppointment(this); } }),
      ]) : null,
    ]),
  ]);
  card.dataset.appointmentKey = key;
  return card;
}

function mdRenderAppointments(d) {
  const upcomingList = document.querySelector('#appointments-upcoming .appointments-list');
  const pastList = document.querySelector('#appointments-past .appointments-list');
  if (!upcomingList || !pastList) return;
  const upcoming = d.schedule.upcoming || [];
  upcomingList.replaceChildren(...(upcoming.length ? upcoming.map(item => mdAppointmentCard(item, d, false))
    : [mdEl('div', { className: 'md-appointments-empty' }, [
      mdEl('strong', { textContent: 'No upcoming appointments' }),
      mdEl('p', { textContent: 'Request a check-up and the clinic confirms a time. Visits your health workers book for you show here too.' }),
    ])]));
  const past = d.schedule.past || [];
  pastList.replaceChildren(...(past.length ? past.map(item => mdAppointmentCard(item, d, true))
    : [mdEl('div', { className: 'md-appointments-empty' }, [mdEl('strong', { textContent: 'No past appointments yet' })])]));
  // Change requests she already sent: the latest for each visit shows on its card.
  const cards = typeof naAppointmentCards === 'function' ? naAppointmentCards() : [];
  const requests = (typeof naPatientUser !== 'undefined' && naPatientUser && naPatientUser.appointmentRequests) || [];
  requests.forEach(request => {
    const card = cards.find(c => c.dataset.appointmentKey === request.appointment);
    if (card && typeof naApplyAppointment === 'function') {
      naApplyAppointment(card, request.request === 'cancel' ? { cancelled: true } : { date: request.new_date, time: request.new_time });
    }
  });
  const next = upcoming[0];
  const prep = document.querySelector('#page-appointments .appointment-side-card header p');
  if (prep) prep.textContent = next ? `For your ${next.title.toLowerCase()} on ${mdDate(next.date, 'short')}` : 'For your next visit';
  const contact = document.querySelector('#page-appointments .clinic-contact-card > div');
  const f = d.facility;
  if (contact) {
    contact.replaceChildren(...mdKids(
      mdEl('strong', { textContent: f.facility_name || 'Health center' }),
      f.facility_contact ? mdEl('a', { href: 'tel:' + f.facility_contact.replace(/[^\d+]/g, ''), textContent: f.facility_contact }) : null,
      mdEl('p', { textContent: (f.clinic_hours ? f.clinic_hours + '. ' : '') + 'Call for urgent concerns, changes within 24 hours, or if you feel unwell.' }),
    ));
  }
}

// ── Profile page: pregnancy facts and care team ───────────────────────────────

function mdRenderProfile(d) {
  const p = d.pregnancy;
  const identity = document.querySelector('.patient-profile-identity');
  if (identity) {
    identity.querySelector('.patient-profile-avatar').textContent = mdInitials(d.name);
    identity.querySelector('strong').textContent = d.name;
  }
  const blood = typeof naProfileFields === 'function'
    ? (naProfileFields().find(f => f.label === 'Blood type')?.valueEl.textContent || '').trim() : '';
  const stageText = p.stage === 'postpartum' ? 'After birth' : p.stage === 'unknown' ? 'Due date not set' : `${p.weeks} weeks`;
  const badges = document.querySelector('.patient-profile-badges');
  if (badges) {
    badges.replaceChildren(...[stageText, p.riskNoted ? 'Closer follow-up' : '', blood && blood !== '—' && !/^not /i.test(blood) ? blood : '']
      .filter(Boolean).map(text => mdEl('span', { textContent: text })));
  }
  const facts = document.querySelectorAll('.patient-profile-facts > div');
  const team = d.careTeam.team;
  const values = {
    'Care provider': team[0] ? `${team[0].name} (${team[0].role})` : 'Not assigned yet',
    Clinic: d.facility.facility_name || '—',
    'Due date': p.edd ? mdDate(p.edd) : 'Not set yet',
    Trimester: p.stage === 'postpartum' ? 'After birth' : p.trimester ? MD_TRIMESTERS[p.trimester] : '—',
  };
  facts.forEach(fact => {
    const label = fact.querySelector('dt')?.textContent.trim();
    if (label in values) fact.querySelector('dd').textContent = values[label];
  });
  const teamList = document.querySelector('.care-team-card ul');
  if (teamList) {
    teamList.replaceChildren(...(team.length ? team.map(person => mdEl('li', {}, [
      mdEl('span', { textContent: mdInitials(person.name) }),
      mdEl('div', {}, [mdEl('strong', { textContent: person.name }), mdEl('small', { textContent: person.role + (person.phone ? ' · ' + person.phone : '') })]),
    ])) : [mdEl('li', {}, [mdEl('div', {}, [
      mdEl('strong', { textContent: 'Not assigned yet' }),
      mdEl('small', { textContent: 'A midwife and a Barangay Health Worker are assigned when you register at the health center.' }),
    ])])]));
  }
}

Object.assign(window, { mdLoad, mdEditPregnancy });

// ── Records, profile prenatal table and postpartum page: her own data only ───

function mdRenderRecordsPage(d) {
  const checkups = d.health.checkups;
  const count = document.getElementById('recordsVisitCount');
  if (count) count.textContent = `${checkups.length} recorded visit${checkups.length === 1 ? '' : 's'}`;
  const list = document.getElementById('recordsVisitList');
  if (list) {
    list.replaceChildren(...(checkups.length ? checkups.map(c => mdEl('li', {}, [
      mdEl('span', { className: 'timeline-dot' }),
      mdEl('div', { className: 'timeline-entry' }, [
        mdEl('h3', { textContent: MD_KIND_LABELS[c.kind] || 'Check-up' }),
        mdEl('p', { className: 'timeline-meta', textContent: mdDate(c.date) + (c.recordedBy ? ' · ' + c.recordedBy : '') }),
        mdVitalsText(c.vitals || {}) ? mdEl('p', { className: 'timeline-note', textContent: mdVitalsText(c.vitals || {}) }) : null,
      ]),
    ])) : [mdEl('li', { className: 'records-empty', textContent: 'No visits recorded yet. Your check-ups show here once your care team records them.' })]));
  }
  const labs = document.getElementById('recordsLabRows');
  if (labs) {
    labs.replaceChildren(...(d.health.labs.length ? d.health.labs.map(l => mdEl('tr', {}, [
      mdEl('th', { scope: 'row', textContent: l.testName }),
      mdEl('td', { textContent: mdDate(l.takenOn) }),
      mdEl('td', { textContent: l.result }),
      mdEl('td', { textContent: l.reviewedBy || '—' }),
      mdEl('td', { textContent: l.reviewNote || '—' }),
    ])) : [mdEl('tr', {}, [mdEl('td', { colSpan: 5, textContent: 'No results shared with you yet.' })])]));
  }
  const rows = document.getElementById('profilePrenatalRows');
  if (rows) {
    rows.replaceChildren(...(checkups.length ? checkups.map(c => mdEl('tr', {}, [
      mdEl('td', { textContent: mdDate(c.date) }),
      mdEl('td', { textContent: MD_KIND_LABELS[c.kind] || 'Check-up' }),
      mdEl('td', { textContent: c.recordedBy || '—' }),
      mdEl('td', {}, [mdEl('span', { className: 'status-badge status-confirmed', textContent: 'Recorded' })]),
    ])) : [mdEl('tr', {}, [mdEl('td', { colSpan: 4, textContent: 'No prenatal records yet. Your check-ups show here once your care team records them.' })])]));
  }
}

function mdRenderPostpartumPage(d) {
  const arrival = document.getElementById('postpartumArrival');
  if (arrival) arrival.textContent = d.pregnancy.edd ? 'Expected ' + mdDate(d.pregnancy.edd) : 'Not set yet';
  const contacts = document.getElementById('postpartumContacts');
  if (!contacts) return;
  const f = d.facility;
  const tel = number => 'tel:' + number.replace(/[^\d+]/g, '');
  const items = [
    ...d.careTeam.team.filter(person => person.phone).map(person => mdEl('li', {}, [
      mdEl('div', {}, [mdEl('strong', { textContent: person.name }), mdEl('small', { textContent: person.role })]),
      mdEl('a', { href: tel(person.phone), textContent: person.phone }),
    ])),
    f.facility_contact ? mdEl('li', {}, [
      mdEl('div', {}, [mdEl('strong', { textContent: f.facility_name || 'Health center' }), mdEl('small', { textContent: 'Health center' })]),
      mdEl('a', { href: tel(f.facility_contact), textContent: f.facility_contact }),
    ]) : null,
    f.emergency_hotline ? mdEl('li', {}, [
      mdEl('div', {}, [mdEl('strong', { textContent: 'Emergency' }), mdEl('small', { textContent: 'Urgent concerns' })]),
      mdEl('a', { href: tel(f.emergency_hotline), textContent: f.emergency_hotline }),
    ]) : null,
  ].filter(Boolean);
  contacts.replaceChildren(...(items.length ? items
    : [mdEl('li', { className: 'records-empty', textContent: 'Your midwife and health center contacts show here once they are assigned.' })]));
}
