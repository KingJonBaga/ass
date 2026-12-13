/**
 * care-team.js
 * Care team (doctor, midwife and nurse) extras:
 * - Check-up requests from mothers: a check-up a mother asks for waits on the dashboard until a doctor, nurse or
 *   midwife approves or declines it; she is notified either way (js/care-module.js sends the decision).
 * - The signed-in staff member's own name on the page.
 * - The midwife's own overview, with a different design from the doctor's.
 * - The doctor's clinic list: today's visits with the nurse's checks (js/nurse.js makes them).
 */

'use strict';

const CT_POLL_MS = 30000;
let ctRole = null;
let ctPollTimer = null;
let ctLastUnseen = -1;

function ctEl(tag, props, children) {
  const el = Object.assign(document.createElement(tag), props || {});
  (children || []).forEach(child => el.append(child));
  return el;
}

function ctInitials(name) {
  const parts = String(name || '').replace(/^(Dr|Nurse|Midwife)\.?\s+/i, '').split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}

function ctVisitWhen(booking) {
  const [y, m, d] = booking.starts_on.split('-').map(Number);
  const [h, min] = booking.starts_at.split(':').map(Number);
  const when = new Date(y, m - 1, d, h, min);
  return when.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })
    + ' · ' + when.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function ctBookedAgo(value) {
  if (!value) return '';
  const booked = new Date(value.replace(' ', 'T') + 'Z');
  const minutes = Math.round((Date.now() - booked) / 60000);
  if (Number.isNaN(minutes)) return '';
  if (minutes < 1) return 'scheduled just now';
  if (minutes < 60) return `scheduled ${minutes} min ago`;
  if (minutes < 60 * 24) return `scheduled ${Math.round(minutes / 60)} h ago`;
  return 'scheduled ' + booked.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

// ── Visits scheduled by mothers ─────────────────────────────────────────────────────────

let ctBookings = [];

async function loadNewBookings() {
  try {
    const response = await fetch('/api/bookings/recent', { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    ctBookings = data.bookings;
    renderNewBookings();
    if (ctLastUnseen >= 0 && data.unseen > ctLastUnseen && typeof showToast === 'function') {
      showToast('A mother asked for a prenatal check-up.', 'providerToast');
    }
    ctLastUnseen = data.unseen;
  } catch (error) {
    // Server unreachable: keep what is shown.
  }
}

function renderNewBookings() {
  const unseen = ctBookings.filter(b => !b.seen).length;
  document.querySelectorAll('.new-bookings-list').forEach(list => {
    if (!ctBookings.length) {
      list.replaceChildren(ctEl('p', { className: 'new-bookings-empty', textContent: 'No check-up requests from mothers.' }));
      return;
    }
    // Requests still waiting for a decision come first.
    const ordered = ctBookings.slice().sort((a, b) => (a.approval === 'pending' ? 0 : 1) - (b.approval === 'pending' ? 0 : 1));
    list.replaceChildren(...ordered.slice(0, 6).map(booking => {
      const pending = booking.approval === 'pending';
      const actions = ctEl('div', { className: 'new-booking-actions' });
      if (pending && typeof cmDecide === 'function') {
        actions.append(
          ctEl('button', { type: 'button', className: 'new-booking-btn is-primary', textContent: 'Approve', onclick: event => cmDecide(booking.id, 'approve', event.currentTarget) }),
          ctEl('button', { type: 'button', className: 'new-booking-btn', textContent: 'Decline', onclick: event => cmDecide(booking.id, 'decline', event.currentTarget) }),
        );
      } else {
        if (!booking.seen) {
          actions.append(ctEl('button', { type: 'button', className: 'new-booking-btn is-primary', textContent: 'Mark seen', onclick: () => markBookingSeen(booking.id) }));
        }
        actions.append(ctEl('button', { type: 'button', className: 'new-booking-btn', textContent: 'View in schedule', onclick: () => showBookingInSchedule(booking) }));
      }
      const tag = pending ? 'WAITING' : booking.approval === 'declined' ? 'DECLINED' : booking.seen ? '' : 'CONFIRMED';
      return ctEl('div', { className: 'new-booking-row' + (pending ? ' is-new' : '') + (booking.approval === 'declined' ? ' is-declined' : '') }, [
        ctEl('span', { className: 'new-booking-avatar', textContent: ctInitials(booking.patient_name) }),
        ctEl('div', { className: 'new-booking-info' }, [
          ctEl('strong', {}, [
            document.createTextNode(booking.patient_name),
            ...(tag ? [ctEl('span', { className: 'new-booking-tag' + (pending ? '' : ' is-done'), textContent: tag })] : []),
          ]),
          ctEl('span', { textContent: `${booking.title} · ${ctVisitWhen(booking)}` }),
          ctEl('small', { textContent: ctBookedAgo(booking.booked_at) }),
        ]),
        actions,
      ]);
    }));
  });
  const stat = document.getElementById('mwStatBookings');
  if (stat) stat.textContent = ctBookings.filter(b => b.approval === 'pending').length;
}

// The bell now lists saved notifications from the server (js/care-module.js); this older,
// booking-only version is kept for pages that load without it.
function renderBookingNotifications() {
  if (typeof cmLoadNotifications === 'function') return;
  const list = document.getElementById('providerNotificationList');
  if (!list) return;
  list.querySelectorAll('[data-booking-id]').forEach(item => item.remove());
  ctBookings.filter(b => !b.seen).slice().reverse().forEach(booking => {
    const item = ctEl('button', { type: 'button', className: 'provider-notification-item unread' }, [
      ctEl('span', { className: 'provider-notification-icon booking', innerHTML: '<i class="fa-regular fa-calendar-plus"></i>' }),
      ctEl('span', { className: 'provider-notification-copy' }, [
        ctEl('strong', { textContent: `${booking.patient_name} · new prenatal visit` }),
        ctEl('span', { textContent: `${booking.title} on ${ctVisitWhen(booking)}.` }),
        ctEl('time', { textContent: ctBookedAgo(booking.booked_at).toUpperCase() }),
      ]),
      ctEl('span', { className: 'provider-notification-unread-dot', ariaLabel: 'Unread' }),
    ]);
    item.dataset.unread = 'true';
    item.dataset.bookingId = booking.id;
    item.addEventListener('click', () => markProviderNotificationRead(item));
    list.prepend(item);
  });
  if (typeof updateProviderNotificationCount === 'function') updateProviderNotificationCount();
}

async function markBookingSeen(id) {
  try {
    const response = await fetch(`/api/bookings/${id}/seen`, { method: 'PATCH' });
    if (!response.ok) throw new Error();
    const booking = ctBookings.find(b => b.id === Number(id));
    if (booking) booking.seen = true;
    ctLastUnseen = ctBookings.filter(b => !b.seen).length;
    renderNewBookings();
  } catch (error) {
    showToast("Couldn't save. Check that the server is running.", 'providerToast');
  }
}

async function markAllBookingsSeen(button) {
  if (!ctBookings.some(b => !b.seen)) {
    showToast('No new visits to mark.', 'providerToast');
    return;
  }
  if (button) button.disabled = true;
  try {
    const response = await fetch('/api/bookings/seen', { method: 'POST' });
    if (!response.ok) throw new Error();
    ctBookings.forEach(b => { b.seen = true; });
    ctLastUnseen = 0;
    renderNewBookings();
    showToast('All new visits marked as seen.', 'providerToast');
  } catch (error) {
    showToast("Couldn't save. Check that the server is running.", 'providerToast');
  } finally {
    if (button) button.disabled = false;
  }
}

function showBookingInSchedule(booking) {
  if (!booking.seen) markBookingSeen(booking.id);
  const [y, m, d] = booking.starts_on.split('-').map(Number);
  BOARD_WEEK_START = mondayOf(new Date(y, m - 1, d));
  setBoardWeekDates();
  showProviderPanel('appointments', document.querySelector('[data-provider-panel=appointments]'));
  loadProviderSchedule();
}

// Opening a booking notification in the bell also marks it seen in the database.
if (typeof markProviderNotificationRead === 'function') {
  const originalMarkRead = markProviderNotificationRead;
  window.markProviderNotificationRead = function (notification) {
    originalMarkRead(notification);
    if (notification.dataset.bookingId) markBookingSeen(notification.dataset.bookingId);
  };
  // Function declarations elsewhere call the global name, so replace it there too.
  markProviderNotificationRead = window.markProviderNotificationRead; // eslint-disable-line no-func-assign
}

// ── Caseload: mothers who registered online ──────────────────────────────────

async function addRegisteredMothersToCaseload() {
  const grid = document.getElementById('providerCaseloadGrid');
  if (!grid) return;
  let patients = [];
  try {
    const response = await fetch('/api/patients', { cache: 'no-store' });
    if (!response.ok) return;
    patients = (await response.json()).patients;
  } catch (error) {
    return;
  }
  patients.forEach(patient => {
    if (typeof providerPatientSummaries !== 'undefined') {
      const { id, updatedAt, ...summary } = patient;
      providerPatientSummaries[id] = { ...providerPatientSummaries[id], ...summary };
    }
    if (grid.querySelector(`[data-patient-id="${CSS.escape(patient.id)}"]`)) return;
    const card = ctEl('article', { className: 'cl2-card cl2-card--new' });
    card.dataset.patientId = patient.id;
    card.dataset.risk = 'low';
    card.dataset.reviewStatus = 'needs-review';
    card.append(
      ctEl('div', { className: 'cl2-card-top' }, [
        ctEl('div', { className: 'cl2-identity' }, [
          ctEl('span', { className: 'cl2-avatar', textContent: ctInitials(patient.name) }),
          ctEl('div', {}, [
            ctEl('h2', { className: 'cl2-name', textContent: patient.name }),
            ctEl('p', { className: 'cl2-id', textContent: patient.displayId }),
          ]),
        ]),
        ctEl('span', { className: 'cl2-risk cl2-risk--new', textContent: patient.flag || 'New registration' }),
      ]),
      ctEl('div', { className: 'cl2-metrics' }, [
        ctEl('div', {}, [ctEl('span', { textContent: 'Gestation' }), ctEl('strong', { textContent: patient.gestation || '—' })]),
        ctEl('div', {}, [ctEl('span', { textContent: 'Latest BP' }), ctEl('strong', { textContent: patient.bloodPressure || '—' })]),
        ctEl('div', {}, [ctEl('span', { textContent: 'Weight' }), ctEl('strong', { textContent: patient.weight || '—' })]),
        ctEl('div', {}, [ctEl('span', { textContent: 'Next visit' }), ctEl('strong', { textContent: patient.appointment || 'Not scheduled' })]),
      ]),
      ctEl('div', { className: 'cl2-tags' }, [ctEl('span', { textContent: patient.update || 'Registered online' })]),
      ctEl('div', { className: 'cl2-card-footer' }, [
        ctEl('button', { type: 'button', className: 'cl2-open-btn', textContent: 'Open summary', onclick: event => openProviderSummary(event.currentTarget) }),
      ]),
    );
    grid.prepend(card);
  });
}

// ── Doctor: today's clinic list, with the nurse's checks ─────────────────────

const CT_STAGE_BADGES = {
  scheduled: ['pov-appt-badge--scheduled', 'Scheduled'],
  checked_in: ['pov-appt-badge--checked', 'Checked in'],
  ready: ['pov-appt-badge--ready', 'Ready for you'],
  seen: ['pov-appt-badge--seen', 'Seen'],
};

function ctClock(time) {
  const [hours, minutes] = String(time || '').split(':').map(Number);
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return time || '';
  return new Date(2000, 0, 1, hours, minutes).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

async function loadClinicList() {
  const list = document.getElementById('povClinicList');
  if (!list || !document.getElementById('page-provider').classList.contains('is-doctor')) return;
  try {
    const response = await fetch('/api/nursing/checks', { cache: 'no-store' });
    if (!response.ok) throw new Error('not loaded');
    renderClinicList((await response.json()).checks);
  } catch (error) {
    if (!list.querySelector('.pov-clinic-row')) {
      list.replaceChildren(ctEl('p', { className: 'pov-clinic-empty', textContent: "Couldn't load today's visits." }));
    }
  }
}

function ctCheckLines(check) {
  const vitals = [];
  if (check.systolic !== null) vitals.push(`BP ${check.systolic}/${check.diastolic}`);
  if (check.pulse !== null) vitals.push(`Pulse ${check.pulse}`);
  if (check.respiratoryRate !== null) vitals.push(`Breathing ${check.respiratoryRate}/min`);
  if (check.temperature !== null) vitals.push(`${check.temperature} °C`);
  if (check.weightKg !== null) vitals.push(`${check.weightKg} kg`);
  if (check.fetalHeartRate !== null) vitals.push(`Baby ${check.fetalHeartRate} bpm`);
  if (check.fundalHeight !== null) vitals.push(`Fundal height ${check.fundalHeight} cm`);
  const reported = check.dangerSignLabels.filter((label, index) => check.dangerSigns[index] !== 'none');
  return [
    ctEl('small', { className: 'pov-check-line', textContent: vitals.join(' · ') }),
    ctEl('small', {
      className: 'pov-check-line pov-check-signs' + (reported.length ? ' has-signs' : ''),
      textContent: reported.length ? 'Mother reports: ' + reported.join(', ') : 'No danger signs reported',
    }),
    ...(check.concerns ? [ctEl('small', { className: 'pov-check-line', textContent: `Concerns: ${check.concerns}` })] : []),
    ...(check.note ? [ctEl('small', { className: 'pov-check-line', textContent: `Nurse: ${check.note} (${check.checkedBy})` })] : []),
  ];
}

function renderClinicList(items) {
  const list = document.getElementById('povClinicList');
  const ready = items.filter(item => item.stage === 'ready').length;
  const remaining = items.filter(item => item.stage !== 'seen').length;
  document.getElementById('povClinicSub').textContent = items.length
    ? `${items.length} ${items.length === 1 ? 'visit' : 'visits'} today · ${ready} ready for you after the nurse's check`
    : 'No visits today';
  const total = document.getElementById('povVisitsToday');
  if (total) total.textContent = items.length;
  const left = document.getElementById('povVisitsRemaining');
  if (left) left.textContent = `${remaining} remaining`;
  if (!items.length) {
    list.replaceChildren(ctEl('p', { className: 'pov-clinic-empty', textContent: "No visits on today's schedule." }));
    return;
  }
  const summaries = typeof providerPatientSummaries !== 'undefined' ? providerPatientSummaries : {};
  list.replaceChildren(...items.map(item => {
    const [badgeClass, badgeText] = CT_STAGE_BADGES[item.stage] || CT_STAGE_BADGES.scheduled;
    const visit = item.patientId && summaries[item.patientId]
      ? ctEl('a', { href: '#', className: 'pov-clinic-link', textContent: item.title,
        onclick: event => { event.preventDefault(); openProviderSummaryById(item.patientId); } })
      : ctEl('span', { textContent: item.title });
    const side = ctEl('div', { className: 'pov-clinic-side' }, [
      ctEl('span', { className: `pov-appt-badge ${badgeClass}`, textContent: badgeText }),
    ]);
    if (item.stage === 'ready') {
      side.append(ctEl('button', {
        type: 'button', className: 'pov-seen-btn', textContent: 'Mark seen',
        onclick: event => markClinicVisitSeen(item, event.currentTarget),
      }));
    }
    return ctEl('div', { className: 'pov-clinic-row' + (item.stage === 'seen' ? ' is-seen' : '') }, [
      ctEl('span', { className: 'pov-clinic-time' }, [
        document.createTextNode(ctClock(item.time)), ctEl('br'), ctEl('small', { textContent: (item.room || '').toUpperCase() }),
      ]),
      ctEl('span', { className: 'pov-clinic-avatar', textContent: ctInitials(item.patientName) }),
      ctEl('div', { className: 'pov-clinic-info' }, [
        ctEl('strong', { textContent: item.patientName }),
        visit,
        ...(item.check ? ctCheckLines(item.check) : []),
      ]),
      side,
    ]);
  }));
}

async function markClinicVisitSeen(item, button) {
  button.disabled = true;
  try {
    const response = await fetch(`/api/visits/${item.visitId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'completed' }),
    });
    if (!response.ok) throw new Error('not saved');
    if (typeof showToast === 'function') showToast(`${item.patientName}: visit marked seen.`, 'providerToast');
  } catch (error) {
    button.disabled = false;
    if (typeof showToast === 'function') showToast("Couldn't update the visit. Check that the server is running.", 'providerToast');
    return;
  }
  loadClinicList();
}

// ── Signed-in staff member ───────────────────────────────────────────────────

function startCareTeam(user) {
  ctRole = user.role;
  const name = user.name || '';
  const avatar = document.getElementById('providerAvatar');
  const nameEl = document.getElementById('providerName');
  const greetingName = name.replace(/^(Dr|Nurse|Midwife)\.?\s+/i, '').split(/\s+/)[0] || '';
  if (avatar) avatar.textContent = ctInitials(name);
  if (nameEl && name) nameEl.textContent = name;
  const hour = new Date().getHours();
  const hello = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const doctorGreeting = document.getElementById('providerGreeting');
  if (doctorGreeting) doctorGreeting.textContent = `${hello}${name ? ', ' + name.replace(/^Dr\.?\s+/i, 'Dr. ') : ''}.`;
  const midwifeGreeting = document.getElementById('midwifeGreeting');
  if (midwifeGreeting) midwifeGreeting.textContent = `${hello}${greetingName ? ', ' + greetingName : ''}.`;

  const page = document.getElementById('page-provider');
  const isMidwife = user.role === 'midwife';
  const isNurse = user.role === 'nurse';
  page.classList.toggle('is-midwife', isMidwife);
  page.classList.toggle('is-nurse', isNurse);
  page.classList.toggle('is-doctor', !isMidwife && !isNurse);
  showProviderPanel('overview', document.querySelector('[data-provider-panel=overview]'));
  restoreRound();
  if (isNurse && typeof startNurse === 'function') startNurse(user);

  loadNewBookings();
  loadClinicList();
  addRegisteredMothersToCaseload();
  window.clearInterval(ctPollTimer);
  ctPollTimer = window.setInterval(() => {
    if (!document.getElementById('page-provider').classList.contains('active')) return;
    loadNewBookings();
    loadClinicList();
  }, CT_POLL_MS);
}

// The Overview tab opens the midwife's or the nurse's own overview when one of them is signed in.
if (typeof showProviderPanel === 'function') {
  const originalShowPanel = showProviderPanel;
  window.showProviderPanel = function (name, btn) {
    const page = document.getElementById('page-provider');
    const own = page.classList.contains('is-midwife') ? 'midwife-overview'
      : page.classList.contains('is-nurse') ? 'nurse-overview' : null;
    if (name === 'overview' && own) {
      originalShowPanel(own, btn || document.querySelector('[data-provider-panel=overview]'));
      // Coming back to the nurse's dashboard shows anything changed since it was last opened.
      if (own === 'nurse-overview' && typeof nv !== 'undefined' && nv.user) loadNurseDashboard();
      return;
    }
    originalShowPanel(name, btn);
    if (name === 'checks' && typeof loadNurseChecks === 'function') loadNurseChecks();
    if (name === 'overview') loadClinicList();
  };
  showProviderPanel = window.showProviderPanel; // eslint-disable-line no-func-assign
}

// ── Midwife: today's round and visit notes ───────────────────────────────────

function ctRoundKey() {
  return 'nurtura.midwifeRound.' + new Date().toISOString().slice(0, 10);
}

function restoreRound() {
  let done = [];
  try { done = JSON.parse(localStorage.getItem(ctRoundKey())) || []; } catch (error) { done = []; }
  document.querySelectorAll('.mw-timeline li').forEach(stop => {
    setRoundStop(stop, done.includes(stop.dataset.roundId));
  });
  updateRoundCount();
}

function setRoundStop(stop, done) {
  stop.classList.toggle('is-done', done);
  const button = stop.querySelector('.mw-done-btn');
  button.setAttribute('aria-pressed', String(done));
  button.replaceChildren(ctEl('i', { className: done ? 'fa-solid fa-rotate-left' : 'fa-solid fa-check' }),
    document.createTextNode(done ? ' Undo' : ' Done'));
}

function updateRoundCount() {
  const count = document.getElementById('mwRoundDone');
  if (count) count.textContent = document.querySelectorAll('.mw-timeline li.is-done').length;
}

function toggleRoundStop(button) {
  const stop = button.closest('li');
  setRoundStop(stop, !stop.classList.contains('is-done'));
  const done = [...document.querySelectorAll('.mw-timeline li.is-done')].map(li => li.dataset.roundId);
  try { localStorage.setItem(ctRoundKey(), JSON.stringify(done)); } catch (error) { /* storage blocked */ }
  updateRoundCount();
}

function openMidwifeVisitNote(subject) {
  const summaries = typeof providerPatientSummaries !== 'undefined' ? providerPatientSummaries : {};
  const mothers = [...new Set(Object.values(summaries).map(p => p.name).filter(Boolean))].sort();
  naFormDialog({
    eyebrow: 'MIDWIFE',
    title: subject ? 'Class notes' : 'Record a visit',
    intro: 'Saved to the care team notes, so the doctor sees it too.',
    fields: [
      subject
        ? { name: 'mother', label: 'Session', value: subject, readOnly: true, full: true }
        : { name: 'mother', label: 'Mother', type: 'select', options: mothers.length ? mothers : ['Maria Santos'], full: true },
      { name: 'kind', label: 'Visit', type: 'select', options: ['Prenatal check', 'Home visit', 'Postpartum check', 'Antenatal class', 'Phone call'] },
      { name: 'bp', label: 'Blood pressure (optional)', placeholder: '120/80' },
      { name: 'note', label: 'Notes', type: 'textarea', rows: 4, full: true, required: true },
    ],
    submitLabel: 'Save note',
    onSubmit: async values => {
      const text = `${values.mother} · ${values.kind}${values.bp ? ' · BP ' + values.bp : ''}: ${values.note}`.slice(0, 1000);
      const response = await fetch('/api/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: text }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Could not save the note.');
      showToast('Visit note saved for the care team.', 'providerToast');
      if (typeof loadCaseloadNotes === 'function') loadCaseloadNotes();
    },
  });
}

Object.assign(window, {
  loadNewBookings, markBookingSeen, markAllBookingsSeen, startCareTeam,
  toggleRoundStop, openMidwifeVisitNote,
});

// ── Jump links (BHW and caretaker headers) ───────────────────────────────────

// Scrolls to a card and briefly highlights it, so the click shows even when
// the card is already on screen.
function jumpToCard(id) {
  const card = document.getElementById(id);
  if (!card) return;
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  card.classList.remove('card-flash');
  void card.offsetWidth; // restart the animation
  card.classList.add('card-flash');
  setTimeout(() => card.classList.remove('card-flash'), 1300);
}
