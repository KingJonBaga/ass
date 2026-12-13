/**
 * care-module.js
 * Healthcare professional module, shared by the doctor, nurse, midwife and BHW (server: server/care.py).
 * - The patient record: one window with everything recorded about a mother, and the actions the
 *   signed-in role may take (check-up, assessment, lab result, home visit, referral, reminder…).
 * - Each role's dashboard cards: high-risk pregnancies, patients needing attention, labs to review,
 *   check-up requests to approve, upcoming and missed appointments, referrals, the BHW's mothers.
 * - Registering a pregnant woman (BHW, midwife, doctor).
 * - Saved notifications in the bell, for staff and mothers.
 * - The BHW's community monitoring report.
 */

'use strict';

const CM_POLL_MS = 30000;
const cm = { user: null, dashboard: null, record: null, staff: null, pollTimer: null, lastUnread: -1 };

const CM_ROLE_LABEL = { physician: 'Doctor', provider: 'Doctor', nurse: 'Nurse', midwife: 'Midwife', bhw: 'BHW' };
const CM_ACTIONS = {
  registered: 'Registered', details_updated: 'Details updated', checkup: 'Check-up recorded', assessment: 'Assessment',
  assessment_updated: 'Assessment updated', risk: 'Risk level', lab: 'Lab result', lab_reviewed: 'Lab reviewed',
  home_visit: 'Home visit', observation: 'Observation', referral: 'Referral', referral_status: 'Referral update',
  reminder: 'Message to mother', visit_scheduled: 'Visit scheduled', request: 'Check-up request',
  request_approved: 'Request approved', request_declined: 'Request declined',
};

// ── Small helpers ────────────────────────────────────────────────────────────

function cmEl(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of [].concat(children)) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

async function cmApi(method, path, body) {
  const response = await fetch(path, {
    method, cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
  return data;
}

function cmToast(message) {
  const id = document.getElementById('page-bhw')?.classList.contains('active') ? 'bhwToast'
    : document.getElementById('page-provider')?.classList.contains('active') ? 'providerToast' : 'appToast';
  if (typeof showToast === 'function' && document.getElementById(id)) showToast(message, id);
}

function cmInitials(name) {
  return String(name || '?').replace(/^(Dr|Nurse|Midwife)\.?\s+/i, '').split(/\s+/).filter(Boolean)
    .slice(0, 2).map(part => part[0].toUpperCase()).join('') || '?';
}

function cmDate(iso, withYear) {
  if (!iso) return '—';
  const day = new Date(String(iso).slice(0, 10) + 'T00:00');
  if (Number.isNaN(day.getTime())) return iso;
  return day.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}) });
}

function cmClock(time) {
  if (!time) return '';
  const [h, m] = String(time).split(':').map(Number);
  return new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function cmWhen(stamp) {
  if (!stamp) return '';
  const moment = new Date(String(stamp).replace(' ', 'T') + (String(stamp).includes('T') ? '' : 'Z'));
  if (Number.isNaN(moment.getTime())) return stamp;
  const minutes = Math.round((Date.now() - moment.getTime()) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return moment.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function cmToday() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function cmCan(permission) {
  return Boolean(cm.record && cm.record.permissions.includes(permission));
}

function cmRiskChip(patient) {
  if (patient.riskLevel === 'high') return cmEl('span', { className: 'cm-chip is-danger', textContent: 'High risk' });
  if (patient.flag && patient.flag !== 'New registration') return cmEl('span', { className: 'cm-chip is-warn', textContent: patient.flag });
  if (patient.flag === 'New registration') return cmEl('span', { className: 'cm-chip is-info', textContent: 'New' });
  return cmEl('span', { className: 'cm-chip', textContent: patient.postpartum ? 'Postpartum' : 'Low risk' });
}

function cmPregnancyText(patient) {
  if (patient.postpartum) return patient.stage || 'Postpartum';
  if (patient.gestationWeeks != null) {
    const due = patient.daysToDue;
    return `${patient.gestationWeeks} weeks` + (due != null ? (due >= 0 ? ` · due in ${due} day${due === 1 ? '' : 's'}` : ' · past due date') : '');
  }
  return patient.gestation || patient.stage || 'Pregnancy details not recorded';
}

// ── Notifications (staff bell, BHW bell, mother's bell) ─────────────────────

async function cmLoadNotifications() {
  let data;
  try {
    data = await cmApi('GET', '/api/notifications');
  } catch (error) {
    return;
  }
  if (cm.user && ['mother', 'patient'].includes(cm.user.role)) {
    cmMotherNotifications(data);
    cmLoadMotherNextVisit();
    if (typeof loadMyBookings === 'function') loadMyBookings();
    return;
  }
  const prefix = document.getElementById('page-bhw')?.classList.contains('active') ? 'bhw' : 'provider';
  const list = document.getElementById(`${prefix}NotificationList`);
  if (!list) return;
  if (!data.notifications.length) {
    list.replaceChildren(cmEl('p', { className: 'cm-empty', textContent: 'No notifications yet.' }));
  } else {
    list.replaceChildren(...data.notifications.map(item => {
      const button = cmEl('button', { type: 'button', className: 'provider-notification-item' + (item.read ? '' : ' unread') }, [
        cmEl('span', { className: `provider-notification-icon cm-kind-${item.kind}`, innerHTML: cmKindIcon(item.kind) }),
        cmEl('span', { className: 'provider-notification-copy' }, [
          cmEl('strong', { textContent: item.title }),
          cmEl('span', { textContent: item.body }),
          cmEl('time', { textContent: cmWhen(item.createdAt).toUpperCase() }),
        ]),
        cmEl('span', { className: 'provider-notification-unread-dot', ariaLabel: item.read ? '' : 'Unread' }),
      ]);
      button.dataset.unread = item.read ? 'false' : 'true';
      button.addEventListener('click', async () => {
        if (!item.read) {
          item.read = true;
          await cmApi('POST', '/api/notifications/read', { id: item.id }).catch(() => {});
          cmLoadNotifications();
        }
        if (item.patientId) openPatientRecord(item.patientId);
      });
      return button;
    }));
  }
  const count = document.getElementById(`${prefix}NotificationCount`);
  if (count) { count.textContent = data.unread; count.hidden = data.unread === 0; }
  const unread = document.getElementById(`${prefix}NotificationUnread`);
  if (unread) unread.textContent = data.unread ? `${data.unread} unread` : 'All caught up';
  const trigger = document.getElementById(`${prefix}NotificationTrigger`);
  if (trigger) trigger.setAttribute('aria-label', `Notifications, ${data.unread} unread`);
  const footer = list.parentElement.querySelector('.provider-notification-footer');
  if (footer) footer.textContent = 'Saved in the system. Select one to open the mother’s record.';
  if (cm.lastUnread >= 0 && data.unread > cm.lastUnread && data.notifications[0]) cmToast(data.notifications[0].title);
  cm.lastUnread = data.unread;
}

function cmKindIcon(kind) {
  const icons = {
    request: 'fa-regular fa-calendar-plus', appointment: 'fa-regular fa-calendar-check', attention: 'fa-solid fa-triangle-exclamation',
    referral: 'fa-solid fa-people-arrows-left-right', lab: 'fa-solid fa-flask', risk: 'fa-solid fa-heart-pulse',
    registration: 'fa-solid fa-user-plus', assignment: 'fa-solid fa-user-check', missed: 'fa-regular fa-calendar-xmark',
    reminder: 'fa-regular fa-bell', education: 'fa-solid fa-book-open', instruction: 'fa-solid fa-notes-medical',
    checkup: 'fa-regular fa-bell', recommendation: 'fa-solid fa-user-doctor',
  };
  return `<i class="${icons[kind] || 'fa-regular fa-bell'}"></i>`;
}

async function cmMarkAllRead() {
  await cmApi('POST', '/api/notifications/read', {}).catch(() => {});
  cmLoadNotifications();
}

function toggleBhwNotifications() {
  const panel = document.getElementById('bhwNotifications');
  const trigger = document.getElementById('bhwNotificationTrigger');
  panel.hidden = !panel.hidden;
  trigger.setAttribute('aria-expanded', String(!panel.hidden));
}

// The mother's bell: her saved notifications (check-up confirmed or declined, advice, reminders)
// come first; the sample messages are only shown when nobody is signed in.
let cmMotherItems = [];
function cmMotherNotifications(data) {
  cmMotherItems = data.notifications.map(item => ({
    id: 's' + item.id, serverId: item.id, title: item.title, text: item.body, when: cmWhen(item.createdAt), serverRead: item.read,
  }));
  if (typeof naLoad === 'function' && typeof naSave === 'function') {
    const read = new Set(naLoad().readNotifications || []);
    cmMotherItems.forEach(item => { if (item.serverRead) read.add(item.id); });
    naSave({ readNotifications: [...read] });
  }
  if (typeof naRenderBadges === 'function') naRenderBadges();
}

if (typeof naNotifications === 'function') {
  const originalNotifications = naNotifications;
  window.naNotifications = function () {
    const signedIn = typeof naPatientUser !== 'undefined' && naPatientUser;
    const local = signedIn ? (naLoad().notifications || []) : originalNotifications();
    return cmMotherItems.concat(local);
  };
  naNotifications = window.naNotifications; // eslint-disable-line no-func-assign
}
if (typeof toggleNotifications === 'function') {
  const originalToggle = toggleNotifications;
  window.toggleNotifications = function (button) {
    originalToggle(button);
    if (cmMotherItems.some(item => !item.serverRead)) {
      cmMotherItems.forEach(item => { item.serverRead = true; });
      cmApi('POST', '/api/notifications/read', {}).catch(() => {});
    }
  };
  toggleNotifications = window.toggleNotifications; // eslint-disable-line no-func-assign
}
if (typeof markAllProviderNotificationsRead === 'function') {
  window.markAllProviderNotificationsRead = cmMarkAllRead;
  markAllProviderNotificationsRead = cmMarkAllRead; // eslint-disable-line no-func-assign
}

// The mother's "Next appointment" card shows her real next visit: confirmed first, else one waiting for approval.
async function cmLoadMotherNextVisit() {
  const card = document.getElementById('patientAppointments');
  if (!card) return;
  let bookings = [];
  try {
    bookings = (await cmApi('GET', '/api/bookings/mine')).bookings.filter(b => b.approval !== 'declined');
  } catch (error) {
    return;
  }
  const next = bookings.find(b => b.approval === 'approved') || bookings[0];
  const [title, when, where, who] = ['h2', 'p:nth-of-type(1)', 'p:nth-of-type(2)', '.appointment-provider'].map(q => card.querySelector(q));
  if (!next) {
    title.textContent = 'No check-up scheduled';
    when.replaceChildren(cmEl('i', { className: 'fa-regular fa-clock' }), ' Schedule one from your dashboard');
    where.hidden = true;
    who.hidden = true;
    return;
  }
  title.textContent = next.title + (next.approval === 'pending' ? ' (waiting for confirmation)' : '');
  when.replaceChildren(cmEl('i', { className: 'fa-regular fa-clock' }), ` ${cmDate(next.starts_on, true)} · ${cmClock(next.starts_at)}`);
  where.hidden = false;
  where.replaceChildren(cmEl('i', { className: 'fa-solid fa-location-dot' }), ` ${next.location || 'Health centre'}`);
  who.hidden = !next.decided_by;
  if (next.decided_by) who.replaceChildren(cmEl('span', { textContent: cmInitials(next.decided_by) }), ` Confirmed by ${next.decided_by}`);
}

// ── Check-up requests: approve or decline ────────────────────────────────────

async function cmDecide(visitId, decision, button) {
  let note = '';
  if (decision === 'decline') {
    note = window.prompt('Tell the mother why (optional). She will be asked to choose another time.', '') ;
    if (note === null) return;
  }
  if (button) button.disabled = true;
  try {
    await cmApi('POST', `/api/care/appointments/${visitId}/decision`, { decision, note });
    cmToast(decision === 'approve' ? 'Check-up confirmed. The mother has been notified.' : 'Request declined. The mother has been notified.');
  } catch (error) {
    cmToast(error.message);
  }
  if (typeof loadNewBookings === 'function') loadNewBookings();
  cmLoadDashboard();
  cmLoadNotifications();
}

// ── The patient record ───────────────────────────────────────────────────────

function cmDialog() {
  let dialog = document.getElementById('cmRecordDialog');
  if (!dialog) {
    dialog = cmEl('dialog', { id: 'cmRecordDialog', className: 'cm-dialog' });
    dialog.setAttribute('aria-labelledby', 'cmRecordName');
    dialog.addEventListener('close', () => { cm.record = null; });
    document.body.append(dialog);
  }
  return dialog;
}

async function openPatientRecord(patientId, tab) {
  const dialog = cmDialog();
  dialog.replaceChildren(cmEl('p', { className: 'cm-loading', textContent: 'Opening the record…' }));
  if (!dialog.open) dialog.showModal();
  try {
    cm.record = await cmApi('GET', `/api/care/patients/${encodeURIComponent(patientId)}`);
  } catch (error) {
    dialog.replaceChildren(cmEl('div', { className: 'cm-record-error' }, [
      cmEl('p', { textContent: error.message }),
      cmEl('button', { type: 'button', className: 'cm-btn', textContent: 'Close', onclick: () => dialog.close() }),
    ]));
    return;
  }
  cmRenderRecord(tab || 'overview');
}

function cmRenderRecord(tab) {
  const dialog = cmDialog();
  const { patient } = cm.record;
  const tabs = [
    ['overview', 'Overview'],
    ['checkups', 'Check-ups & vitals'],
    ...(cm.record.assessments ? [['assessments', 'Doctor’s notes']] : []),
    ...(cm.record.labs ? [['labs', 'Lab results']] : []),
    ['referrals', 'Referrals'],
    ['visits', 'Appointments & home visits'],
    ['history', 'History'],
  ];
  const actions = [
    ['checkup', 'fa-solid fa-stethoscope', 'Check-up & vitals', cmFormCheckup],
    ['assessment', 'fa-solid fa-user-doctor', 'Assessment', () => cmFormAssessment()],
    ['lab', 'fa-solid fa-flask', 'Lab result', cmFormLab],
    ['home_visit', 'fa-solid fa-house-medical', 'Home visit', cmFormHomeVisit],
    ['observation', 'fa-solid fa-eye', 'Observation', cmFormObservation],
    ['schedule', 'fa-regular fa-calendar-plus', 'Schedule check-up', cmFormSchedule],
    ['refer', 'fa-solid fa-people-arrows-left-right', 'Refer', cmFormRefer],
    ['remind', 'fa-regular fa-bell', 'Reminder / advice', cmFormRemind],
    ['edit', 'fa-solid fa-pen', 'Edit details', cmFormDetails],
  ].filter(([permission]) => cmCan(permission));

  const body = cmEl('div', { className: 'cm-record-body', id: 'cmRecordBody' });
  dialog.replaceChildren(
    cmEl('header', { className: 'cm-record-head' }, [
      cmEl('span', { className: 'cm-avatar', textContent: cmInitials(patient.name) }),
      cmEl('div', { className: 'cm-record-title' }, [
        cmEl('h2', { id: 'cmRecordName', textContent: patient.name }),
        cmEl('p', {}, [patient.displayId, patient.barangay ? ` · ${patient.barangay}` : '', ' · ', cmPregnancyText(patient)]),
      ]),
      cmRiskChip(patient),
      cmEl('button', { type: 'button', className: 'cm-icon-btn', ariaLabel: 'Close record', innerHTML: '<i class="fa-solid fa-xmark"></i>', onclick: () => dialog.close() }),
    ]),
    actions.length ? cmEl('div', { className: 'cm-record-actions' }, actions.map(([, icon, label, open]) =>
      cmEl('button', { type: 'button', className: 'cm-action', onclick: open, innerHTML: `<i class="${icon}"></i> ` }, [label]))) : null,
    cmEl('nav', { className: 'cm-tabs', role: 'tablist' }, tabs.map(([id, label]) => {
      const button = cmEl('button', { type: 'button', className: 'cm-tab' + (id === tab ? ' active' : ''), role: 'tab', textContent: label });
      button.setAttribute('aria-selected', String(id === tab));
      button.addEventListener('click', () => cmRenderRecord(id));
      return button;
    })),
    body,
  );
  body.append(...[].concat(CM_TABS[tab] ? CM_TABS[tab]() : CM_TABS.overview()).filter(Boolean));
}

function cmFacts(pairs) {
  return cmEl('dl', { className: 'cm-facts' }, pairs.filter(Boolean).map(([label, value]) =>
    cmEl('div', {}, [cmEl('dt', { textContent: label }), cmEl('dd', { textContent: value || '—' })])));
}

function cmSection(title, children, empty) {
  const items = [].concat(children).filter(Boolean);
  return cmEl('section', { className: 'cm-section' }, [
    cmEl('h3', { textContent: title }),
    ...(items.length ? items : [cmEl('p', { className: 'cm-empty', textContent: empty || 'Nothing recorded yet.' })]),
  ]);
}

function cmItem(title, meta, text, chip) {
  return cmEl('article', { className: 'cm-item' }, [
    cmEl('div', { className: 'cm-item-top' }, [cmEl('strong', { textContent: title }), chip || null]),
    meta ? cmEl('p', { className: 'cm-item-meta', textContent: meta }) : null,
    text ? cmEl('p', { className: 'cm-item-text', textContent: text }) : null,
  ]);
}

function cmVitalsText(v) {
  const parts = [];
  if (v.systolic != null) parts.push(`BP ${v.systolic}/${v.diastolic}`);
  if (v.pulse != null) parts.push(`pulse ${v.pulse}`);
  if (v.temperature != null) parts.push(`${v.temperature} °C`);
  if (v.weightKg != null) parts.push(`${v.weightKg} kg`);
  if (v.fetalHeartRate != null) parts.push(`FHR ${v.fetalHeartRate}`);
  if (v.fundalHeight != null) parts.push(`fundal height ${v.fundalHeight} cm`);
  return parts.join(' · ');
}

function cmStatusChip(status) {
  const map = { pending: 'is-warn', acknowledged: 'is-info', attended: 'is-good', closed: '', approved: 'is-good', declined: 'is-danger', completed: 'is-good', missed: 'is-danger', scheduled: 'is-info' };
  return cmEl('span', { className: `cm-chip ${map[status] || ''}`, textContent: status === 'pending' ? 'waiting' : status });
}

const CM_TABS = {
  overview() {
    const { patient } = cm.record;
    const latest = (cm.record.checkups || [])[0];
    const upcoming = cm.record.visits.filter(v => v.date >= cmToday() && v.status === 'scheduled' && v.approval !== 'declined')
      .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))[0];
    const assessment = (cm.record.assessments || [])[0];
    return [
      cmSection('Pregnancy', cmFacts([
        ['Stage', cmPregnancyText(patient)],
        ['Expected delivery', patient.edd ? cmDate(patient.edd, true) : 'Not recorded'],
        ['Pregnancy history', patient.history],
        ['Latest blood pressure', patient.bloodPressure],
        ['Weight', patient.weight],
        ['Last check-up', latest ? `${cmDate(latest.date)} · ${latest.kind}` : 'None recorded'],
        ['Next appointment', upcoming ? `${cmDate(upcoming.date)} ${cmClock(upcoming.time)} · ${upcoming.title}${upcoming.approval === 'pending' ? ' (waiting for approval)' : ''}` : 'None scheduled'],
      ])),
      cmSection('Contact & care team', cmFacts([
        ['Contact number', patient.contact],
        ['Address', patient.address],
        ['Barangay', patient.barangay],
        ['Midwife', patient.assignedMidwife || 'Not assigned'],
        ['BHW', patient.assignedBhw || 'Not assigned'],
        ['App account', patient.hasAccount ? 'Yes: she receives reminders in the app' : 'No: give reminders in person'],
      ])),
      assessment ? cmSection('Latest doctor’s assessment', cmItem(assessment.diagnosis || 'Assessment',
        `${assessment.doctor} · ${cmWhen(assessment.updatedAt)}`, assessment.recommendations || assessment.assessment)) : null,
      cm.record.flags && cm.record.flags.length ? cmSection('Warning signs and observations',
        cm.record.flags.map(flag => cmItem(flag.observation, cmWhen(flag.raisedAt), '', cmStatusChip(flag.status === 'open' ? 'pending' : flag.status)))) : null,
    ];
  },
  checkups() {
    const items = (cm.record.checkups || []).map(c => cmItem(
      `${c.kind === 'prenatal' ? 'Prenatal' : 'Postnatal'} check-up · ${cmDate(c.date, true)}`,
      [c.recordedBy, cmVitalsText(c.vitals)].filter(Boolean).join(' · '), c.observations, cmStatusChip(c.status)));
    const vitals = (cm.record.vitals || []).map(v => cmItem(cmVitalsText(v) || 'Vital signs', `${v.recordedBy} · ${cmWhen(v.recordedAt)}`, v.note));
    return [
      cmSection('Prenatal and postnatal check-ups', items, 'No check-ups recorded yet.'),
      cm.record.vitals ? cmSection('Vital signs', vitals, 'No vital signs recorded yet.') : null,
    ];
  },
  assessments() {
    return cmSection('Assessments, diagnoses and treatment plans', cm.record.assessments.map(a => {
      const item = cmItem(a.diagnosis || 'Assessment', `${a.doctor} · ${cmDate(a.createdAt.slice(0, 10), true)}${a.updatedAt !== a.createdAt ? ' · updated' : ''}`,
        '', a.riskLevel ? cmEl('span', { className: `cm-chip ${a.riskLevel === 'high' ? 'is-danger' : 'is-good'}`, textContent: `${a.riskLevel} risk` }) : null);
      item.append(cmFacts([['Assessment', a.assessment], ['Treatment plan', a.treatmentPlan], ['Recommendations', a.recommendations]]));
      if (cmCan('assessment')) item.append(cmEl('button', { type: 'button', className: 'cm-link', textContent: 'Update', onclick: () => cmFormAssessment(a) }));
      return item;
    }), 'No assessments yet.');
  },
  labs() {
    return cmSection('Laboratory results', cm.record.labs.map(lab => {
      const item = cmItem(`${lab.testName}: ${lab.result}`, `Taken ${cmDate(lab.takenOn, true)} · recorded by ${lab.recordedBy}`, lab.note,
        cmEl('span', { className: `cm-chip ${lab.abnormal ? 'is-danger' : 'is-good'}`, textContent: lab.abnormal ? 'abnormal' : 'normal' }));
      item.append(lab.reviewedAt
        ? cmEl('p', { className: 'cm-item-meta', textContent: `Reviewed by ${lab.reviewedBy}${lab.reviewNote ? ': ' + lab.reviewNote : ''}` })
        : cmCan('lab_review') ? cmEl('button', { type: 'button', className: 'cm-link', textContent: 'Review', onclick: () => cmReviewLab(lab) })
          : cmEl('p', { className: 'cm-item-meta', textContent: 'Waiting for a doctor’s review' }));
      return item;
    }), 'No lab results yet.');
  },
  referrals() {
    return cmSection('Referrals', cm.record.referrals.map(r => {
      const item = cmItem(`To ${r.targetLabel}`, `By ${r.referredBy || 'care team'} · ${cmWhen(r.createdAt)}`, r.reason, cmStatusChip(r.status));
      const next = { pending: 'acknowledged', acknowledged: 'attended', attended: 'closed' }[r.status];
      if (next && cmMayUpdateReferral(r.target)) {
        item.append(cmEl('button', { type: 'button', className: 'cm-link', textContent: `Mark ${next}`, onclick: () => cmAdvanceReferral(r.id, next) }));
      }
      return item;
    }), 'No referrals.');
  },
  visits() {
    return [
      cmSection('Clinic appointments', cm.record.visits.map(v => cmItem(`${v.title}`, `${cmDate(v.date, true)} · ${cmClock(v.time)}`,
        v.note, cmStatusChip(v.approval !== 'approved' ? v.approval : v.date < cmToday() && v.status === 'scheduled' ? 'missed' : v.status))),
      'No appointments.'),
      cmSection('Home and community visits', cm.record.homeVisits.map(h => cmItem(`Home visit · ${cmDate(h.date, true)}`,
        [h.bhw, h.warningSigns.length ? `Warning signs: ${h.warningSigns.join(', ')}` : ''].filter(Boolean).join(' · '), h.notes,
        h.warningSigns.length ? cmEl('span', { className: 'cm-chip is-danger', textContent: 'warning signs' }) : cmStatusChip(h.status))),
      'No home visits recorded.'),
    ];
  },
  history() {
    return cmSection('Record history', cm.record.history.map(h => cmEl('div', { className: 'cm-history-row' }, [
      cmEl('time', { textContent: cmWhen(h.at) }),
      cmEl('div', {}, [cmEl('strong', { textContent: CM_ACTIONS[h.action] || h.action }), cmEl('span', { textContent: h.detail })]),
      cmEl('small', { textContent: h.actor ? `${h.actor}${CM_ROLE_LABEL[h.role] ? ' · ' + CM_ROLE_LABEL[h.role] : ''}` : '' }),
    ])), 'No updates yet.');
  },
};

// Same rule as the server: the person a referral was sent to moves it on.
function cmMayUpdateReferral(target) {
  if (!cm.user) return false;
  const role = cm.user.role === 'provider' ? 'physician' : cm.user.role;
  if (String(target).startsWith('role:')) return target === `role:${role}`;
  return ['physician', 'midwife'].includes(role);
}

async function cmAdvanceReferral(referralId, status) {
  let note = '';
  if (status === 'closed') {
    note = window.prompt('Outcome of the referral (needed to close it):', '');
    if (!note) return;
  }
  try {
    await cmApi('PATCH', `/api/referrals/${referralId}/status`, { status, note });
    cmToast(`Referral marked ${status}.`);
    openPatientRecord(cm.record.patient.id, 'referrals');
    cmLoadDashboard();
  } catch (error) {
    cmToast(error.message);
  }
}

async function cmReviewLab(lab) {
  const note = window.prompt(`Review of ${lab.testName} (${lab.result}). Your note:`, '');
  if (note === null) return;
  const share = window.confirm('Tell the mother this result was reviewed?');
  try {
    await cmApi('PATCH', `/api/care/labs/${lab.id}/review`, { note, shareWithMother: share });
    cmToast('Lab result reviewed.');
    if (cm.record) openPatientRecord(cm.record.patient.id, 'labs');
    cmLoadDashboard();
  } catch (error) {
    cmToast(error.message);
  }
}

// ── Forms inside the record ──────────────────────────────────────────────────

function cmField(field) {
  const id = `cmf-${field.name}`;
  let input;
  if (field.type === 'select') {
    input = cmEl('select', { id, name: field.name }, field.options.map(([value, label]) => cmEl('option', { value, textContent: label })));
    if (field.value != null) input.value = field.value;
  } else if (field.type === 'textarea') {
    input = cmEl('textarea', { id, name: field.name, rows: field.rows || 3, value: field.value || '', placeholder: field.placeholder || '' });
  } else if (field.type === 'checkbox') {
    input = cmEl('input', { id, name: field.name, type: 'checkbox', checked: Boolean(field.value) });
    return cmEl('label', { className: 'cm-check' + (field.full ? ' is-full' : '') }, [input, cmEl('span', { textContent: field.label })]);
  } else if (field.type === 'signs') {
    return cmEl('fieldset', { className: 'cm-signs is-full' }, [
      cmEl('legend', { textContent: field.label }),
      ...cm.record.warningSigns.map(sign => cmEl('label', { className: 'cm-check' }, [
        cmEl('input', { type: 'checkbox', name: 'warningSigns', value: sign }), cmEl('span', { textContent: sign })])),
    ]);
  } else {
    input = cmEl('input', { id, name: field.name, type: field.type || 'text', value: field.value ?? '', placeholder: field.placeholder || '' });
    ['min', 'max', 'step', 'maxLength'].forEach(key => { if (field[key] != null) input[key] = field[key]; });
  }
  if (field.required) input.required = true;
  return cmEl('label', { className: 'cm-field' + (field.full ? ' is-full' : '') }, [cmEl('span', { textContent: field.label }), input]);
}

function cmForm({ title, intro, fields, submit, onSubmit, tab, dialog: standalone }) {
  const error = cmEl('p', { className: 'cm-form-error', role: 'alert' });
  const form = cmEl('form', { className: 'cm-form' }, [
    cmEl('h3', { textContent: title }),
    intro ? cmEl('p', { className: 'cm-form-intro', textContent: intro }) : null,
    cmEl('div', { className: 'cm-form-grid' }, fields.map(cmField)),
    error,
    cmEl('div', { className: 'cm-form-buttons' }, [
      cmEl('button', { type: 'button', className: 'cm-btn', textContent: 'Cancel', onclick: () => (standalone ? standalone.close() : cmRenderRecord(tab || 'overview')) }),
      cmEl('button', { type: 'submit', className: 'cm-btn is-primary', textContent: submit }),
    ]),
  ]);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const values = {};
    fields.forEach(field => {
      if (field.type === 'signs') values.warningSigns = [...form.querySelectorAll('input[name=warningSigns]:checked')].map(box => box.value);
      else if (field.type === 'checkbox') values[field.name] = form.elements[field.name].checked;
      else values[field.name] = form.elements[field.name].value.trim();
    });
    const button = form.querySelector('[type=submit]');
    button.disabled = true;
    error.textContent = '';
    try {
      await onSubmit(values);
    } catch (problem) {
      error.textContent = problem.message;
      button.disabled = false;
    }
  });
  if (!standalone) {
    const body = document.getElementById('cmRecordBody');
    document.querySelectorAll('#cmRecordDialog .cm-tab').forEach(t => t.classList.remove('active'));
    body.replaceChildren(form);
    body.scrollTop = 0;
  }
  setTimeout(() => form.querySelector('input:not([type=checkbox]), select, textarea')?.focus(), 30);
  return form;
}

function cmNumbers(values, keys) {
  keys.forEach(key => { values[key] = values[key] === '' ? null : Number(values[key]); });
  return values;
}

async function cmSaved(message, tab) {
  cmToast(message);
  await openPatientRecord(cm.record.patient.id, tab);
  cmLoadDashboard();
  if (typeof addRegisteredMothersToCaseload === 'function') addRegisteredMothersToCaseload();
}

function cmPath(suffix) {
  return `/api/care/patients/${encodeURIComponent(cm.record.patient.id)}${suffix}`;
}

function cmFormCheckup() {
  const postpartum = cm.record.patient.postpartum;
  cmForm({
    title: 'Record a check-up and vital signs', tab: 'checkups',
    intro: 'Blood pressure of 140/90 or higher alerts the doctors straight away.',
    fields: [
      { name: 'kind', label: 'Check-up', type: 'select', value: postpartum ? 'postnatal' : 'prenatal', options: [['prenatal', 'Prenatal'], ['postnatal', 'Postnatal']] },
      { name: 'date', label: 'Date', type: 'date', value: cmToday(), max: cmToday() },
      { name: 'systolic', label: 'BP systolic (mmHg)', type: 'number', min: 60, max: 260 },
      { name: 'diastolic', label: 'BP diastolic (mmHg)', type: 'number', min: 30, max: 160 },
      { name: 'pulse', label: 'Pulse (per min)', type: 'number', min: 30, max: 220 },
      { name: 'temperature', label: 'Temperature (°C)', type: 'number', min: 33, max: 43, step: 0.1 },
      { name: 'weightKg', label: 'Weight (kg)', type: 'number', min: 25, max: 250, step: 0.1 },
      { name: 'fetalHeartRate', label: 'Fetal heart rate', type: 'number', min: 60, max: 220 },
      { name: 'fundalHeight', label: 'Fundal height (cm)', type: 'number', min: 5, max: 50, step: 0.5 },
      { name: 'notes', label: 'Findings and progress notes', type: 'textarea', full: true },
      { name: 'nextVisitDate', label: 'Next visit (optional)', type: 'date', min: cmToday() },
      { name: 'nextVisitTime', label: 'Next visit time', type: 'time', value: '09:00' },
    ],
    submit: 'Save check-up',
    onSubmit: async values => {
      await cmApi('POST', cmPath('/checkups'), cmNumbers(values, ['systolic', 'diastolic', 'pulse', 'temperature', 'weightKg', 'fetalHeartRate', 'fundalHeight']));
      await cmSaved('Check-up saved to her record.', 'checkups');
    },
  });
}

function cmFormAssessment(existing) {
  cmForm({
    title: existing ? 'Update the assessment' : 'Medical assessment', tab: 'assessments',
    intro: 'Marking her high risk tells the midwives and nurses.',
    fields: [
      { name: 'assessment', label: 'Assessment', type: 'textarea', full: true, required: true, value: existing?.assessment },
      { name: 'diagnosis', label: 'Diagnosis', full: true, value: existing?.diagnosis },
      { name: 'treatmentPlan', label: 'Treatment plan', type: 'textarea', full: true, value: existing?.treatmentPlan },
      { name: 'recommendations', label: 'Recommendations', type: 'textarea', full: true, value: existing?.recommendations },
      { name: 'riskLevel', label: 'Pregnancy risk', type: 'select', value: existing?.riskLevel || cm.record.patient.riskLevel || '', options: [['', 'Not assessed'], ['low', 'Low risk'], ['high', 'High risk']] },
      { name: 'shareWithMother', label: 'Send the recommendations to the mother', type: 'checkbox', value: !existing },
    ],
    submit: existing ? 'Save changes' : 'Save assessment',
    onSubmit: async values => {
      await cmApi(existing ? 'PATCH' : 'POST', cmPath(existing ? `/assessments/${existing.id}` : '/assessments'), values);
      await cmSaved('Assessment saved.', 'assessments');
    },
  });
}

function cmFormLab() {
  cmForm({
    title: 'Add a lab result', tab: 'labs',
    intro: 'An abnormal result goes to the doctors for review.',
    fields: [
      { name: 'testName', label: 'Test', required: true, placeholder: 'e.g. Haemoglobin, urinalysis, OGTT' },
      { name: 'result', label: 'Result', required: true, placeholder: 'e.g. 10.5 g/dL' },
      { name: 'takenOn', label: 'Date taken', type: 'date', value: cmToday(), max: cmToday() },
      { name: 'abnormal', label: 'Result is abnormal', type: 'checkbox' },
      { name: 'note', label: 'Note', type: 'textarea', full: true, rows: 2 },
    ],
    submit: 'Save result',
    onSubmit: async values => {
      await cmApi('POST', cmPath('/labs'), values);
      await cmSaved('Lab result saved.', 'labs');
    },
  });
}

function cmFormHomeVisit() {
  cmForm({
    title: 'Record a home visit', tab: 'visits',
    intro: 'Any warning sign alerts the midwife and the doctors, and flags her record.',
    fields: [
      { name: 'date', label: 'Visit date', type: 'date', value: cmToday(), max: cmToday() },
      { name: 'warningSigns', label: 'Warning signs seen or reported', type: 'signs' },
      { name: 'notes', label: 'What you found and advised', type: 'textarea', full: true },
    ],
    submit: 'Save visit',
    onSubmit: async values => {
      const result = await cmApi('POST', cmPath('/home-visits'), values);
      await cmSaved(result.homeVisit.warningSigns.length ? 'Visit saved. The midwife and doctors were alerted.' : 'Home visit saved.', 'visits');
    },
  });
}

function cmFormObservation() {
  cmForm({
    title: 'Record an observation', tab: 'overview',
    fields: [
      { name: 'note', label: 'Observation', type: 'textarea', full: true },
      { name: 'warningSigns', label: 'Possible complications', type: 'signs' },
    ],
    submit: 'Save observation',
    onSubmit: async values => {
      await cmApi('POST', cmPath('/observations'), values);
      await cmSaved(values.warningSigns.length ? 'Observation saved. The doctors were alerted.' : 'Observation saved.', 'overview');
    },
  });
}

function cmFormRefer() {
  cmForm({
    title: 'Refer her', tab: 'referrals',
    intro: 'The person you refer to is notified, and you can follow the referral’s status.',
    fields: [
      { name: 'to', label: 'Refer to', type: 'select', value: cm.user?.role === 'bhw' ? 'midwife' : 'physician',
        options: [['physician', 'Doctor'], ['midwife', 'Midwife'], ['nurse', 'Nurse'], ['facility', 'Another health facility']] },
      { name: 'urgency', label: 'Urgency', type: 'select', options: [['routine', 'Routine (within 3 days)'], ['urgent', 'Urgent (within 24 hours)']] },
      { name: 'facility', label: 'Facility name (if another facility)', full: true },
      { name: 'reason', label: 'Reason and findings', type: 'textarea', full: true, required: true },
    ],
    submit: 'Send referral',
    onSubmit: async values => {
      const result = await cmApi('POST', cmPath('/referrals'), values);
      await cmSaved(`Referred to ${result.referral.targetLabel}.`, 'referrals');
    },
  });
}

function cmFormRemind() {
  const account = cm.record.patient.hasAccount;
  cmForm({
    title: 'Send a reminder or advice', tab: 'history',
    intro: account ? 'She gets it as a notification in the app.' : 'She has no app account: it is saved in her history so you can tell her in person.',
    fields: [
      { name: 'kind', label: 'Message', type: 'select', options: [['checkup', 'Check-up reminder'], ['education', 'Health education'], ['instruction', 'Care instructions']] },
      { name: 'message', label: 'Text (leave empty for an automatic check-up reminder)', type: 'textarea', full: true, rows: 4 },
    ],
    submit: 'Send',
    onSubmit: async values => {
      const result = await cmApi('POST', cmPath('/reminders'), values);
      await cmSaved(result.delivered ? 'Sent to her app.' : 'Saved. Tell her in person.', 'history');
    },
  });
}

function cmFormSchedule() {
  cmForm({
    title: 'Schedule a check-up', tab: 'visits',
    intro: 'The visit is confirmed straight away and she is notified.',
    fields: [
      { name: 'title', label: 'Visit', type: 'select', options: [['Prenatal check-up', 'Prenatal check-up'], ['Postnatal check-up', 'Postnatal check-up'], ['Blood pressure check', 'Blood pressure check'], ['Laboratory tests', 'Laboratory tests'], ['Antenatal class', 'Antenatal class']] },
      { name: 'date', label: 'Date', type: 'date', min: cmToday(), required: true },
      { name: 'time', label: 'Time', type: 'time', value: '09:00', required: true },
    ],
    submit: 'Schedule',
    onSubmit: async values => {
      await cmApi('POST', cmPath('/visits'), values);
      await cmSaved('Check-up scheduled. She has been notified.', 'visits');
    },
  });
}

async function cmStaff() {
  if (!cm.staff) cm.staff = (await cmApi('GET', '/api/care/staff').catch(() => ({ staff: [] }))).staff;
  return cm.staff;
}

async function cmFormDetails() {
  const { patient } = cm.record;
  const fields = [
    { name: 'contact', label: 'Contact number', value: patient.contact, maxLength: 40 },
    { name: 'barangay', label: 'Barangay', value: patient.barangay, maxLength: 80 },
    { name: 'address', label: 'Address', value: patient.address, full: true, maxLength: 200 },
    { name: 'edd', label: 'Expected delivery date', type: 'date', value: patient.edd },
  ];
  if (cmCan('assign')) {
    const staff = await cmStaff();
    const options = role => [['', 'Not assigned'], ...staff.filter(s => s.role === role).map(s => [String(s.id), s.name])];
    fields.push({ name: 'assignedMidwifeId', label: 'Midwife', type: 'select', value: String(patient.assignedMidwifeId || ''), options: options('midwife') });
    fields.push({ name: 'assignedBhwId', label: 'BHW', type: 'select', value: String(patient.assignedBhwId || ''), options: options('bhw') });
  }
  if (cmCan('risk')) {
    fields.push({ name: 'riskLevel', label: 'Pregnancy risk', type: 'select', value: patient.riskLevel || '', options: [['', 'Not assessed'], ['low', 'Low risk'], ['high', 'High risk']] });
  }
  cmForm({
    title: 'Edit her details', tab: 'overview', fields, submit: 'Save details',
    onSubmit: async values => {
      await cmApi('PATCH', cmPath(''), values);
      await cmSaved('Details saved.', 'overview');
    },
  });
}

// ── Registering a pregnant woman ─────────────────────────────────────────────

async function openRegisterMother() {
  const dialog = cmEl('dialog', { className: 'cm-dialog cm-dialog--small' });
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  const fields = [
    { name: 'name', label: 'Full name', required: true, full: true, maxLength: 150 },
    { name: 'dateOfBirth', label: 'Date of birth', type: 'date', max: cmToday() },
    { name: 'contact', label: 'Contact number', maxLength: 40 },
    { name: 'barangay', label: 'Barangay', required: true, maxLength: 80, value: localStorage.getItem('cmLastBarangay') || '' },
    { name: 'address', label: 'Address / purok', maxLength: 200 },
    { name: 'edd', label: 'Expected delivery date', type: 'date' },
    { name: 'gravida', label: 'Pregnancies, this one included (G)', type: 'number', min: 1, max: 20 },
    { name: 'para', label: 'Previous births (P)', type: 'number', min: 0, max: 20 },
    { name: 'complications', label: 'Previous complications', type: 'textarea', full: true, rows: 2 },
  ];
  if (cm.user && cm.user.role !== 'bhw') {
    const staff = await cmStaff();
    fields.push({ name: 'assignedBhwId', label: 'BHW', type: 'select', options: [['', 'Not assigned'], ...staff.filter(s => s.role === 'bhw').map(s => [String(s.id), s.name])] });
  }
  fields.push({ name: 'consent', label: 'She agreed to have her details recorded and shared with the care team', type: 'checkbox', full: true });
  const form = cmForm({
    title: 'Register a pregnant woman', dialog,
    intro: cm.user?.role === 'bhw' ? 'She is added to your list and to the clinic’s caseload.' : 'She is added to the caseload and the community registry.',
    fields, submit: 'Register',
    onSubmit: async values => {
      ['gravida', 'para'].forEach(key => { values[key] = values[key] === '' ? null : Number(values[key]); });
      const result = await cmApi('POST', '/api/care/patients', values);
      localStorage.setItem('cmLastBarangay', values.barangay);
      dialog.close();
      cmToast(`${result.patient.name} is registered.`);
      cmLoadDashboard();
      if (typeof loadBhwWorkspace === 'function' && cm.user?.role === 'bhw') loadBhwWorkspace();
      if (typeof addRegisteredMothersToCaseload === 'function') addRegisteredMothersToCaseload();
      openPatientRecord(result.patient.id);
    },
  });
  dialog.append(form);
  dialog.showModal();
}

// ── Dashboards ───────────────────────────────────────────────────────────────

function cmRow(item, { meta, chip, actions = [] } = {}) {
  const row = cmEl('div', { className: 'cm-row' }, [
    cmEl('span', { className: 'cm-avatar is-small', textContent: cmInitials(item.name) }),
    cmEl('button', { type: 'button', className: 'cm-row-main', onclick: () => openPatientRecord(item.patientId || item.id) }, [
      cmEl('strong', { textContent: item.name }),
      cmEl('span', { textContent: meta }),
    ]),
    chip || null,
    actions.length ? cmEl('div', { className: 'cm-row-actions' }, actions) : null,
  ]);
  return row;
}

function cmCard(id, icon, title, sub, rows, empty, extra) {
  return cmEl('section', { className: 'cm-card', id }, [
    cmEl('div', { className: 'cm-card-head' }, [
      cmEl('div', {}, [
        cmEl('h2', { innerHTML: `<i class="${icon}"></i> ` }, [title]),
        sub ? cmEl('p', { textContent: sub }) : null,
      ]),
      extra || null,
      cmEl('span', { className: 'cm-count', textContent: rows.length }),
    ]),
    cmEl('div', { className: 'cm-card-list' }, rows.length ? rows : [cmEl('p', { className: 'cm-empty', textContent: empty })]),
  ]);
}

function cmBtn(label, onclick, primary) {
  return cmEl('button', { type: 'button', className: 'cm-btn is-small' + (primary ? ' is-primary' : ''), textContent: label, onclick });
}

function cmRemindButton(patientId) {
  return cmBtn('Remind', async event => {
    event.currentTarget.disabled = true;
    try {
      const result = await cmApi('POST', `/api/care/patients/${encodeURIComponent(patientId)}/reminders`, { kind: 'checkup' });
      cmToast(result.delivered ? 'Reminder sent to her app.' : 'Saved. She has no app account: remind her in person.');
    } catch (error) {
      cmToast(error.message);
    }
  });
}

const CM_CARDS = {
  pending: d => cmCard('cmPendingCard', 'fa-regular fa-calendar-plus', 'Check-up requests to approve',
    'Mothers’ requests wait here until you approve or decline them.',
    (d.pending || []).map(r => cmRow(r, {
      meta: `${r.title} · ${cmDate(r.date)} ${cmClock(r.time)}`,
      actions: [cmBtn('Approve', e => cmDecide(r.id, 'approve', e.currentTarget), true), cmBtn('Decline', e => cmDecide(r.id, 'decline', e.currentTarget))],
    })), 'No requests waiting.'),
  attention: d => cmCard('cmAttentionCard', 'fa-solid fa-triangle-exclamation', 'Needs medical attention',
    'Referrals to doctors, abnormal labs, high blood pressure and warning signs.',
    (d.attention || []).map(a => cmRow(a, { meta: a.reason, chip: cmEl('span', { className: 'cm-chip is-danger', textContent: a.kind }) })),
    'No one needs attention right now.'),
  highRisk: d => cmCard('cmHighRiskCard', 'fa-solid fa-heart-pulse', 'High-risk pregnancies', 'Monitor closely.',
    d.highRisk.map(p => cmRow(p, { meta: `${cmPregnancyText(p)}${p.bloodPressure ? ' · BP ' + p.bloodPressure : ''}`, chip: cmRiskChip(p) })),
    'No high-risk pregnancies.'),
  labs: d => cmCard('cmLabsCard', 'fa-solid fa-flask', 'Lab results to review', 'Abnormal results first.',
    (d.labsToReview || []).map(lab => cmRow({ ...lab, patientId: lab.patientId }, {
      meta: `${lab.testName}: ${lab.result} · ${cmDate(lab.takenOn)}`,
      chip: cmEl('span', { className: `cm-chip ${lab.abnormal ? 'is-danger' : 'is-good'}`, textContent: lab.abnormal ? 'abnormal' : 'normal' }),
      actions: [cmBtn('Review', () => cmReviewLab(lab), true)],
    })), 'All results reviewed.'),
  upcoming: d => cmCard('cmUpcomingCard', 'fa-regular fa-calendar-check', 'Upcoming appointments', 'The next 7 days.',
    d.upcoming.map(v => cmRow(v, { meta: `${v.title} · ${cmDate(v.date)} ${cmClock(v.time)}`, chip: v.approval === 'pending' ? cmStatusChip('pending') : null })),
    'No appointments in the next 7 days.'),
  referrals: d => cmCard('cmReferralsCard', 'fa-solid fa-people-arrows-left-right',
    cm.user.role === 'bhw' ? 'My referrals' : 'Referrals to you', cm.user.role === 'bhw' ? 'Their status, updated by the clinic.' : 'Open referrals waiting for you.',
    d.referrals.map(r => cmRow(r, { meta: `${cm.user.role === 'bhw' ? 'To ' + r.targetLabel + ' · ' : 'From ' + (r.referredBy || 'care team') + ' · '}${r.reason}`, chip: cmStatusChip(r.status) })),
    'No open referrals.'),
  missed: d => cmCard('cmMissedCard', 'fa-regular fa-calendar-xmark', 'Missed check-ups', 'Follow these mothers up.',
    d.missed.map(m => cmRow(m, { meta: `${m.title} · ${cmDate(m.date)}`, actions: [cmRemindButton(m.patientId)] })),
    'No missed check-ups.'),
  dueSoon: d => cmCard('cmDueCard', 'fa-solid fa-baby', 'Due in the next 30 days', 'Prepare for these births.',
    d.dueSoon.map(p => cmRow(p, { meta: `${cmPregnancyText(p)} · ${p.barangay || 'barangay not recorded'}`, chip: cmRiskChip(p) })),
    'No births due in the next 30 days.'),
  myMothers: d => cmCard('cmMyMothersCard', 'fa-solid fa-person-pregnant', 'My assigned mothers', 'Mothers assigned to you.',
    (d.myMothers || []).map(p => cmRow(p, { meta: cmPregnancyText(p), chip: cmRiskChip(p), actions: [cmRemindButton(p.id)] })),
    'No mothers assigned to you yet. Assign mothers from their record.',
    cmBtn('Register', openRegisterMother, true)),
};

const CM_BOARDS = {
  physician: { anchor: '#provider-overview .pov-body-cols', cards: ['attention', 'highRisk', 'labs', 'pending', 'upcoming'] },
  provider: { anchor: '#provider-overview .pov-body-cols', cards: ['attention', 'highRisk', 'labs', 'pending', 'upcoming'] },
  midwife: { anchor: '#provider-midwife-overview .mw-grid', cards: ['pending', 'myMothers', 'highRisk', 'referrals', 'upcoming', 'missed'] },
  nurse: { anchor: '#provider-nurse-overview .nv-checks-strip', cards: ['pending', 'upcoming', 'referrals', 'highRisk'] },
  bhw: { anchor: '#page-bhw .pov-body-cols', cards: ['missed', 'upcoming', 'dueSoon', 'highRisk'] },
};

async function cmLoadDashboard() {
  if (!cm.user || !CM_BOARDS[cm.user.role]) return;
  try {
    cm.dashboard = await cmApi('GET', '/api/care/dashboard');
  } catch (error) {
    return;
  }
  const config = CM_BOARDS[cm.user.role];
  const anchor = document.querySelector(config.anchor);
  if (!anchor) return;
  let board = document.getElementById('cmBoard');
  if (!board || board.dataset.role !== cm.user.role) {
    board?.remove();
    board = cmEl('div', { id: 'cmBoard', className: 'cm-board' });
    board.dataset.role = cm.user.role;
    anchor.after(board);
  }
  board.replaceChildren(...config.cards.map(name => CM_CARDS[name](cm.dashboard)));
  cmUpdateStats(cm.dashboard);
  if (cm.user.role === 'bhw') {
    cmRenderBhwMothers();
    cmLoadBhwReferrals();
  }
}

function cmUpdateStats(d) {
  const set = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
  if (cm.user.role === 'midwife') {
    set('mwStatMothers', d.stats.mothers);
    set('mwStatDue', d.stats.dueSoon);
    set('mwStatBookings', d.stats.pendingRequests ?? 0);
  }
  if (cm.user.role === 'bhw') set('bhwVisitsMissed', d.stats.missed);
}

// ── BHW: my mothers, referral status and community report ───────────────────

let cmBhwFilter = '';
function cmRenderBhwMothers() {
  const list = document.getElementById('bhwMothersList');
  if (!list || !cm.dashboard) return;
  const query = cmBhwFilter.toLowerCase();
  const mothers = (cm.dashboard.mothers || []).filter(p => !query || `${p.name} ${p.barangay} ${p.displayId}`.toLowerCase().includes(query));
  list.replaceChildren(...(mothers.length ? mothers.map(p => cmRow(p, {
    meta: `${p.barangay || 'Barangay not recorded'} · ${cmPregnancyText(p)}${p.contact ? ' · ' + p.contact : ''}`,
    chip: cmRiskChip(p),
    actions: [cmRemindButton(p.id), cmBtn('Record', () => openPatientRecord(p.id), true)],
  })) : [cmEl('p', { className: 'cm-empty', textContent: cm.dashboard.mothers?.length ? 'No mother matches your search.' : 'No mothers yet. Register the pregnant women in your barangay.' })]));
  const count = document.getElementById('bhwMothersCount');
  if (count) count.textContent = (cm.dashboard.mothers || []).length;
}

function filterBhwMothers(value) {
  cmBhwFilter = value;
  cmRenderBhwMothers();
}

// The referrals card on the BHW page shows the mother's name and the clinic's latest status.
function cmLoadBhwReferrals() {
  const list = document.getElementById('bhwReferralsList');
  if (!list) return;
  const referrals = cm.dashboard?.referrals || [];
  list.replaceChildren(...(referrals.length ? referrals.map(r => cmRow(r, { meta: `To ${r.targetLabel} · ${r.reason}`, chip: cmStatusChip(r.status) }))
    : [cmEl('p', { className: 'cm-empty', textContent: 'No open referrals.' })]));
  const count = document.getElementById('bhwReferralCount');
  if (count) count.textContent = referrals.length;
}

async function loadCommunityReport() {
  const out = document.getElementById('bhwReportOut');
  const month = document.getElementById('bhwReportMonth')?.value;
  if (!out) return;
  out.replaceChildren(cmEl('p', { className: 'cm-empty', textContent: 'Preparing the report…' }));
  let report;
  try {
    report = await cmApi('GET', `/api/care/reports/community${month ? '?month=' + month : ''}`);
  } catch (error) {
    out.replaceChildren(cmEl('p', { className: 'cm-form-error', textContent: error.message }));
    return;
  }
  const t = report.totals;
  const rows = [
    ['Mothers monitored', t.mothers], ['Newly registered this month', t.registered], ['Pregnant', t.pregnant],
    ['Postpartum', t.postpartum], ['High-risk pregnancies', t.highRisk], ['Due in the next 30 days', t.dueNext30Days],
    ['Home visits completed', t.homeVisits], ['Check-ups recorded', t.checkups], ['Missed check-ups', t.missedAppointments],
    ['Warning signs reported', t.warningSigns], ['Referrals made', t.referralsMade], ['Referrals still open', t.referralsOpen],
    ['Reminders and advice given', t.remindersSent],
  ];
  const label = new Date(report.month + '-01T00:00').toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  out.replaceChildren(
    cmEl('p', { className: 'cm-report-scope', textContent: `${label} · ${report.scope}` }),
    cmEl('table', { className: 'cm-table' }, [
      cmEl('thead', {}, cmEl('tr', {}, [cmEl('th', { textContent: 'Indicator' }), cmEl('th', { textContent: 'Count' })])),
      cmEl('tbody', {}, rows.map(([name, value]) => cmEl('tr', {}, [cmEl('td', { textContent: name }), cmEl('td', { textContent: value })]))),
    ]),
    cmEl('h3', { className: 'cm-report-sub', textContent: 'By barangay' }),
    cmEl('table', { className: 'cm-table' }, [
      cmEl('thead', {}, cmEl('tr', {}, ['Barangay', 'Mothers', 'High risk', 'Postpartum'].map(h => cmEl('th', { textContent: h })))),
      cmEl('tbody', {}, report.barangays.length ? report.barangays.map(b => cmEl('tr', {}, [b.barangay, b.mothers, b.highRisk, b.postpartum].map(v => cmEl('td', { textContent: v }))))
        : [cmEl('tr', {}, cmEl('td', { colSpan: 4, textContent: 'No mothers yet.' }))]),
    ]),
  );
}

function printCommunityReport() {
  document.body.classList.add('cm-printing');
  window.print();
  setTimeout(() => document.body.classList.remove('cm-printing'), 500);
}

// ── Caseload: every card opens the full record ───────────────────────────────

function cmDecorateCaseload() {
  document.querySelectorAll('#providerCaseloadGrid [data-patient-id] .cl2-card-footer').forEach(footer => {
    if (footer.querySelector('.cm-record-btn')) return;
    const id = footer.closest('[data-patient-id]').dataset.patientId;
    footer.prepend(cmEl('button', { type: 'button', className: 'cl2-open-btn cm-record-btn', textContent: 'Full record', onclick: () => openPatientRecord(id) }));
  });
}

if (typeof openProviderFullRecord === 'function') {
  window.openProviderFullRecord = function () {
    document.getElementById('providerSummaryDialog')?.close();
    openPatientRecord(this.dataset.patientId);
  };
  openProviderFullRecord = window.openProviderFullRecord; // eslint-disable-line no-func-assign
}

// ── Start-up for each role ───────────────────────────────────────────────────

function startCareModule(user) {
  cm.user = user;
  cm.staff = null;
  cm.lastUnread = -1;
  document.getElementById('cmBoard')?.remove();
  document.body.classList.toggle('cm-can-register', ['bhw', 'midwife', 'physician', 'provider'].includes(user.role));
  if (user.role === 'bhw' && typeof loadBhwReferralsList === 'function') {
    window.loadBhwReferralsList = cmLoadBhwReferrals;
    loadBhwReferralsList = cmLoadBhwReferrals; // eslint-disable-line no-func-assign
  }
  const month = document.getElementById('bhwReportMonth');
  if (month && !month.value) month.value = cmToday().slice(0, 7);
  cmLoadNotifications();
  if (user.role === 'bhw') {
    const name = document.getElementById('bhwName');
    if (name && user.name) name.textContent = user.name;
    const avatar = document.getElementById('bhwAvatar');
    if (avatar && user.name) avatar.textContent = cmInitials(user.name);
  }
  cmLoadDashboard();
  cmDecorateCaseload();
  window.clearInterval(cm.pollTimer);
  cm.pollTimer = window.setInterval(() => {
    if (document.hidden) return;
    cmLoadNotifications();
    if (document.querySelector('#page-provider.active, #page-bhw.active')) cmLoadDashboard();
  }, CM_POLL_MS);
}

const cmCaseloadGrid = document.getElementById('providerCaseloadGrid');
if (cmCaseloadGrid) new MutationObserver(cmDecorateCaseload).observe(cmCaseloadGrid, { childList: true });

Object.assign(window, {
  openPatientRecord, openRegisterMother, cmDecide, cmLoadNotifications, toggleBhwNotifications, filterBhwMothers,
  loadCommunityReport, printCommunityReport, startCareModule,
});
