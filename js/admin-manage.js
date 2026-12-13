/**
 * admin-manage.js
 * The administrator dashboard beyond accounts: registered mothers, appointments and clinic schedules,
 * high-risk monitoring, monthly reports, settings and announcements, barangays and facilities,
 * the activity log, and the administrator's notification bell. Everything comes from /api/admin/*.
 *
 * Forms use naFormDialog (js/patient-actions.js).
 */

'use strict';

const am = {
  user: null,
  mothers: null,
  motherFilter: 'all',
  accounts: null,
  barangays: null,
  facilities: null,
  facilityKinds: {},
  settingsTab: 'announcements',
  schedTab: 'appointments',
  report: null,
  services: null,
};

const AM_ADMIN_ROLES = ['admin', 'sysadmin', 'rhu_admin'];
const AM_STAFF_ROLES = ['bhw', 'midwife', 'nurse', 'physician', 'provider'];
const AM_ROLE_OPTIONS = ['mother', 'bhw', 'midwife', 'nurse', 'physician', 'rhu_admin', 'sysadmin', 'caretaker'];
const AM_RECORD_STATUSES = ['Active', 'Delivered', 'Transferred', 'Closed'];
const AM_REPORT_LABELS = {
  mothers: 'Mothers in the system',
  registered: 'Newly registered this month',
  pregnant: 'Pregnant',
  postpartum: 'Postpartum',
  highRisk: 'High-risk pregnancies',
  dueNext30Days: 'Due in the next 30 days',
  checkups: 'Prenatal and postnatal check-ups done',
  homeVisits: 'Home visits done',
  missedAppointments: 'Missed appointments',
  referralsMade: 'Referrals made',
  referralsOpen: 'Referrals still open',
  warningSigns: 'Warning signs reported',
  remindersSent: 'Reminders sent',
};

// ── Small helpers ─────────────────────────────────────────────────────────────

function amEl(tag, props, children) {
  const el = Object.assign(document.createElement(tag), props || {});
  (children || []).forEach(child => { if (child !== null && child !== undefined && child !== false) el.append(child); });
  return el;
}

async function amApi(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) throw new Error('Your session has ended. Sign in again.');
    throw new Error(data.error || "Couldn't reach the server. Check that it is running.");
  }
  return data;
}

function amToast(message) {
  if (typeof showAdminToast === 'function') showAdminToast(message);
}

function amIso(date) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function amToday(offsetDays = 0) {
  const date = new Date();
  date.setDate(date.getDate() + offsetDays);
  return amIso(date);
}

function amDate(iso, withWeekday = true) {
  if (!iso) return '';
  const date = new Date(String(iso).slice(0, 10) + 'T00:00');
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('en-GB', withWeekday
    ? { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }
    : { day: 'numeric', month: 'short', year: 'numeric' });
}

function amClock(time) {
  if (!time) return '';
  const [h, m] = String(time).split(':').map(Number);
  if (Number.isNaN(h)) return time;
  return `${(h % 12) || 12}:${String(m || 0).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

// Database times are UTC ("YYYY-MM-DD HH:MM:SS"): show them in local time.
function amWhen(stamp) {
  if (!stamp) return '';
  const date = new Date(String(stamp).replace(' ', 'T') + 'Z');
  if (Number.isNaN(date.getTime())) return stamp;
  return date.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function amInitials(name) {
  return String(name || '').split(/\s+/).filter(Boolean).map(word => word[0].toUpperCase()).slice(0, 2).join('') || '?';
}

function amRoleLabel(role) {
  return (typeof ACCOUNT_ROLE_LABELS !== 'undefined' && ACCOUNT_ROLE_LABELS[role]) || role;
}

function amChip(text, tone) {
  return amEl('span', { className: 'am-chip' + (tone ? ' am-chip-' + tone : ''), textContent: text });
}

function amEmpty(text) {
  return amEl('p', { className: 'ov-empty', textContent: text });
}

function amButton(label, onclick, kind) {
  return amEl('button', { type: 'button', className: 'am-btn' + (kind ? ' am-btn-' + kind : ''), textContent: label, onclick });
}

function amStat(label, value, meta, tone) {
  return amEl('article', { className: 'am-stat' + (tone ? ' am-stat-' + tone : '') }, [
    amEl('p', { className: 'am-stat-label', textContent: label }),
    amEl('p', { className: 'am-stat-value', textContent: value ?? '–' }),
    meta ? amEl('p', { className: 'am-stat-meta', textContent: meta }) : null,
  ]);
}

function amSetPressed(selector, button) {
  document.querySelectorAll(selector).forEach(item => {
    const selected = item === button;
    item.classList.toggle('active', selected);
    item.setAttribute('aria-pressed', String(selected));
  });
}

function amForm(options) {
  if (typeof naFormDialog !== 'function') {
    amToast('This form could not open. Reload the page.');
    return null;
  }
  const dialog = naFormDialog(options);
  dialog.classList.add('am-dialog');
  return dialog;
}

function amCsv(rows) {
  return rows.map(row => row.map(value => '"' + String(value ?? '').replace(/"/g, '""') + '"').join(',')).join('\r\n');
}

function amDownload(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const link = amEl('a', { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

// ── Shared lists for the forms ────────────────────────────────────────────────

async function amLookups(force) {
  const jobs = [];
  if (force || !am.accounts) jobs.push(amApi('GET', '/api/accounts').then(d => { am.accounts = d.accounts; }));
  if (force || !am.barangays) jobs.push(amApi('GET', '/api/admin/barangays').then(d => { am.barangays = d.barangays; }));
  if (force || !am.facilities) {
    jobs.push(amApi('GET', '/api/admin/facilities').then(d => { am.facilities = d.facilities; am.facilityKinds = d.kinds; }));
  }
  await Promise.all(jobs);
}

function amPeople(roles, includeId) {
  return (am.accounts || [])
    .filter(a => roles.includes(a.role) && (a.status === 'active' || a.id === includeId))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function amPeopleOptions(roles, current, noneLabel) {
  return [{ value: '', label: noneLabel || 'Not assigned' }]
    .concat(amPeople(roles, current).map(a => ({ value: String(a.id), label: `${a.name} · ${amRoleLabel(a.role)}` })));
}

function amBarangayOptions(current, noneLabel) {
  const names = (am.barangays || []).filter(b => b.active || b.name === current).map(b => b.name);
  if (current && !names.includes(current)) names.unshift(current);
  return [{ value: '', label: noneLabel || 'Choose a barangay' }].concat(names.map(name => ({ value: name, label: name })));
}

function amIdOptions(list, current, noneLabel) {
  return [{ value: '', label: noneLabel || 'None' }]
    .concat((list || []).filter(item => item.active || item.id === current)
      .map(item => ({ value: String(item.id), label: item.name })));
}

// ── Start-up ──────────────────────────────────────────────────────────────────

const AM_ROLE_TITLES = { sysadmin: 'System administrator', rhu_admin: 'RHU administrator', admin: 'Administrator' };

function startAdminHeader(user) {
  const name = document.getElementById('adminName');
  if (name) name.textContent = user.name || 'Administrator';
  const avatar = document.getElementById('adminAvatar');
  if (avatar) {
    avatar.textContent = amInitials(user.name);
    avatar.title = `${user.name || 'Administrator'} · ${AM_ROLE_TITLES[user.role] || 'Administrator'}`;
  }
  const role = document.getElementById('adminRoleLabel');
  if (role) role.textContent = AM_ROLE_TITLES[user.role] || 'Administrator';
  // The overview greeting reads the name from the header: the overview can load before it is filled in.
  if (typeof _ovSetGreeting === 'function') _ovSetGreeting();
}

function startAdminWorkspace(user) {
  am.user = { ...user };
  am.mothers = null;
  am.accounts = null;
  am.barangays = null;
  am.facilities = null;
  am.report = null;
  startAdminHeader(am.user);
  // On narrower screens the tabs show their icons only: the label stays as a tooltip.
  document.querySelectorAll('#page-admin .app-nav-item').forEach(item => { item.title = item.textContent.trim(); });
  const month = document.getElementById('amReportMonth');
  if (month && !month.value) month.value = amToday().slice(0, 7);
  // The bell shows the administrator's alerts and the contact-form messages together. patient-actions.js
  // already refreshes the dot every minute while the admin page is open, through naRefreshAdminCount.
  if (typeof naRefreshAdminCount === 'function') {
    window.naRefreshAdminCount = amRefreshBell;
    naRefreshAdminCount = amRefreshBell; // eslint-disable-line no-func-assign
  }
  amRefreshBell();
  amLoadOverviewCare();
}

// Each panel loads its own data when it is opened.
if (typeof showAdminPanel === 'function') {
  const amShowPanel = showAdminPanel;
  window.showAdminPanel = function (name, button) {
    amShowPanel(name, button);
    const loaders = {
      overview: amLoadOverviewCare, mothers: amLoadMothers, schedules: amLoadSchedules, highrisk: amLoadHighRisk,
      reports: amLoadReport, settings: amLoadSettings, audit: amLoadActivity,
    };
    if (loaders[name]) loaders[name]();
  };
  showAdminPanel = window.showAdminPanel; // eslint-disable-line no-func-assign
}

// Activity labels for the overview and the activity log.
if (typeof OV_ACTION_LABELS !== 'undefined') {
  Object.assign(OV_ACTION_LABELS, {
    login_google: 'Signed in with Google',
    register_google: 'Registered with Google',
    account_updated: 'Account details changed',
    admin_mothers_list: 'Opened the list of mothers',
    admin_mother_view: "Opened a mother's record",
    mother_registered: 'Registered a mother',
    mother_view: "Opened a mother's record",
    mothers_list: 'Opened the list of mothers',
    high_risk_viewed: 'Opened high-risk monitoring',
    admin_report_viewed: 'Viewed the monthly report',
    community_report_viewed: 'Viewed the community report',
    settings_updated: 'Changed system settings',
    announcement_created: 'Posted an announcement',
    announcement_updated: 'Changed an announcement',
    barangay_created: 'Added a barangay',
    barangay_updated: 'Changed a barangay',
    facility_created: 'Added a health facility',
    facility_updated: 'Changed a health facility',
    schedule_created: 'Added a clinic session',
    schedule_updated: 'Changed a clinic session',
    appointment_booked: 'Requested a check-up',
    profile_updated: 'Updated her profile',
    reading_logged: 'Logged a reading',
    pregnancy_details_updated: 'Updated her pregnancy details',
    flags_queue_viewed: 'Opened the flags queue',
    checkup_recorded: 'Recorded a check-up',
    assessment_recorded: 'Recorded a doctor’s assessment',
    lab_recorded: 'Recorded a lab result',
    lab_reviewed: 'Reviewed a lab result',
    referral_created: 'Made a referral',
    reminder_sent: 'Sent a reminder',
    home_visit_recorded: 'Recorded a home visit',
    care_record_view: "Opened a mother's record",
    patient_registered: 'Registered a mother',
    patient_record_view: "Opened a patient's record",
    account_created: 'Account created',
    appointment_approved: 'Confirmed a check-up',
    appointment_cancel_requested: 'Asked to cancel a check-up',
    appointment_reschedule_requested: 'Asked to move a check-up',
    booking_seen: 'Saw a new booking',
    care_request_created: 'Made a care request',
    checklist_updated: 'Updated a checklist',
    contact_message: 'Contact form message',
    document_uploaded: 'Uploaded a document',
    medication_added: 'Added a medication',
    patient_checked_in: 'Checked a patient in',
    rhu_dashboard_viewed: 'Opened the RHU dashboard',
    task_updated: 'Updated a task',
    visit_scheduled: 'Scheduled a visit',
    details_updated: 'Updated record details',
  });
}

function amActionLabel(action) {
  return (typeof OV_ACTION_LABELS !== 'undefined' && OV_ACTION_LABELS[action]) || String(action).replace(/_/g, ' ');
}

// ── Overview: maternal health at a glance ─────────────────────────────────────

function amBars(entries, emptyText) {
  if (!entries.length) return amEmpty(emptyText);
  const largest = Math.max(...entries.map(entry => entry.value), 1);
  return amEl('div', { className: 'ov-role-list' }, entries.map(entry => amEl('div', { className: 'ov-role-row' }, [
    amEl('div', { className: 'ov-role-label' }, [
      amEl('span', { textContent: entry.label }),
      amEl('strong', { textContent: entry.value }),
    ]),
    amEl('div', { className: 'ov-role-track' + (entry.tone ? ' am-track-' + entry.tone : '') }, [
      amEl('span', { style: `width:${Math.round((entry.value / largest) * 100)}%` }),
    ]),
  ])));
}

async function amLoadOverviewCare() {
  const box = document.getElementById('ovCare');
  if (!box) return;
  let data;
  try {
    data = await amApi('GET', '/api/admin/overview');
  } catch (error) {
    box.replaceChildren(amEmpty("Couldn't load the maternal health summary: " + error.message));
    return;
  }
  const m = data.mothers;
  const a = data.appointments;
  const go = (panel, label) => amEl('button', {
    type: 'button', className: 'admin-link-button', textContent: label, onclick: () => showAdminPanel(panel),
  });
  box.replaceChildren(
    amEl('h2', { className: 'am-section-title', textContent: 'Maternal health' }),
    amEl('div', { className: 'am-stat-row' }, [
      amStat('Registered mothers', m.total, `${m.pregnant} pregnant · ${m.postpartum} postpartum`),
      amStat('High-risk pregnancies', m.highRisk, 'Need close follow-up', m.highRisk ? 'alert' : ''),
      amStat('Due in 30 days', m.dueSoon, 'Expected deliveries'),
      amStat('Check-ups today', a.today, `${a.next7Days} in the next 7 days`),
      amStat('Waiting for confirmation', a.pending, 'Check-up requests', a.pending ? 'warn' : ''),
      amStat('Open referrals', data.referrals.open, `${data.referrals.overdue} overdue`, data.referrals.overdue ? 'warn' : ''),
      amStat('Open warning signs', data.openFlags, 'Reported by staff', data.openFlags ? 'alert' : ''),
      amStat('Missed check-ups', a.missed, 'In the last 30 days', a.missed ? 'warn' : ''),
    ]),
    amEl('div', { className: 'am-ov-grid' }, [
      amEl('section', { className: 'ov-card' }, [
        amEl('header', { className: 'ov-card-head' }, [amEl('h2', { textContent: 'Pregnancies by trimester' }), go('mothers', 'View mothers')]),
        amBars([
          { label: 'First trimester (weeks 1–13)', value: m.trimesters.first },
          { label: 'Second trimester (weeks 14–27)', value: m.trimesters.second },
          { label: 'Third trimester (weeks 28+)', value: m.trimesters.third },
          { label: 'Due date not recorded', value: m.trimesters.unknown, tone: 'muted' },
        ].filter(entry => entry.value || entry.tone !== 'muted'), 'No pregnancies recorded yet.'),
      ]),
      amEl('section', { className: 'ov-card' }, [
        amEl('header', { className: 'ov-card-head' }, [amEl('h2', { textContent: 'Mothers by barangay' }), go('settings', 'Barangays')]),
        amBars(data.byBarangay.slice(0, 8).map(row => ({ label: row.barangay + (row.highRisk ? ` · ${row.highRisk} high risk` : ''), value: row.mothers })),
          'No mothers registered yet.'),
      ]),
      amEl('section', { className: 'ov-card am-ov-places' }, [
        amEl('header', { className: 'ov-card-head' }, [amEl('h2', { textContent: 'System' })]),
        amEl('ul', { className: 'am-fact-list' }, [
          amEl('li', {}, [amEl('span', { textContent: 'Active barangays' }), amEl('strong', { textContent: data.places.barangays })]),
          amEl('li', {}, [amEl('span', { textContent: 'Health facilities' }), amEl('strong', { textContent: data.places.facilities })]),
          amEl('li', {}, [amEl('span', { textContent: 'Live announcements' }), amEl('strong', { textContent: data.announcements })]),
          amEl('li', {}, [amEl('span', { textContent: 'Mothers using the app' }), amEl('strong', { textContent: m.withAccount })]),
          amEl('li', {}, [amEl('span', { textContent: 'Failed sign-ins (7 days)' }), amEl('strong', { textContent: data.signIns.failed7Days })]),
        ]),
        amEl('div', { className: 'am-quick-links' }, [go('highrisk', 'High-risk monitoring'), go('reports', 'Monthly report')]),
      ]),
    ]),
  );
}

// ── Accounts: edit, and a fuller view ─────────────────────────────────────────

if (typeof buildAccountRow === 'function') {
  const amBuildRow = buildAccountRow;
  window.buildAccountRow = function (account) {
    const row = amBuildRow(account);
    row._account = account;
    const details = [account.phone, account.facility, account.barangay].filter(Boolean).join(' · ');
    if (details) row.cells[1].append(amEl('small', { className: 'am-row-sub', textContent: details }));
    const edit = amEl('button', {
      type: 'button', className: 'account-view-button', ariaLabel: 'Edit ' + account.name, title: 'Edit account',
      innerHTML: '<i class="fa-solid fa-pen"></i>', onclick: () => amEditAccount(account),
    });
    row.querySelector('.account-actions')?.prepend(edit);
    return row;
  };
  buildAccountRow = window.buildAccountRow; // eslint-disable-line no-func-assign
}

if (typeof viewAccount === 'function') {
  window.viewAccount = async function (button) {
    const row = button.closest('tr');
    const account = row._account;
    const set = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value || '—'; };
    set('accountDetailName', account.name);
    set('accountDetailId', account.accountId);
    set('accountDetailEmail', account.email);
    set('accountDetailRole', amRoleLabel(account.role));
    set('accountDetailJoined', row.dataset.joined);
    set('accountDetailStatus', row.dataset.status === 'suspended' ? 'Suspended' : 'Active');
    set('accountDetailPhone', account.phone);
    set('accountDetailFacility', account.facility);
    set('accountDetailBarangay', account.barangay);
    set('accountDetailLastSignIn', account.lastSignIn ? amWhen(account.lastSignIn) : 'Never');
    const list = document.getElementById('accountDetailActivity');
    const editButton = document.getElementById('accountDetailEdit');
    if (editButton) editButton.onclick = () => { document.getElementById('accountDetailDialog').close(); amEditAccount(account); };
    list?.replaceChildren(amEmpty('Loading…'));
    document.getElementById('accountDetailDialog').showModal();
    try {
      const data = await amApi('GET', `/api/accounts/${account.id}`);
      list?.replaceChildren(...(data.activity.length ? data.activity.slice(0, 10).map(event => amEl('div', { className: 'am-mini-row' }, [
        amEl('strong', { textContent: amActionLabel(event.action) }),
        amEl('span', { textContent: [event.detail, amWhen(event.at)].filter(Boolean).join(' · ') }),
      ])) : [amEmpty('No activity recorded yet.')]));
    } catch (error) {
      list?.replaceChildren(amEmpty(error.message));
    }
  };
  viewAccount = window.viewAccount; // eslint-disable-line no-func-assign
}

async function amEditAccount(account) {
  try {
    await amLookups();
  } catch (error) {
    amToast(error.message);
    return;
  }
  const self = am.user && am.user.id === account.id;
  // An older role (admin, provider, patient) is not in today's list: keep it selectable as it is.
  const roleOptions = AM_ROLE_OPTIONS.map(role => ({ value: role, label: amRoleLabel(role) }));
  if (!AM_ROLE_OPTIONS.includes(account.role)) roleOptions.unshift({ value: account.role, label: `${amRoleLabel(account.role)} (current)` });
  const dialog = amForm({
    eyebrow: 'EDIT ACCOUNT',
    title: account.name,
    intro: self ? 'This is your own account: you cannot change its role.' : 'Changes take effect straight away.',
    fields: [
      { name: 'name', label: 'Full name', value: account.name, required: true },
      { name: 'email', label: 'Email address', type: 'email', value: account.email, required: true },
      {
        name: 'role', label: 'Role', type: 'select', value: account.role, options: roleOptions,
        hint: self ? 'Another administrator can change your role.' : 'A mother’s account cannot become a staff account, or the other way round.',
      },
      { name: 'phone', label: 'Phone', type: 'tel', value: account.phone, placeholder: '0917 123 4567' },
      { name: 'facilityId', label: 'Health facility', type: 'select', value: account.facilityId ? String(account.facilityId) : '', options: amIdOptions(am.facilities, account.facilityId, 'Not assigned') },
      { name: 'barangayId', label: 'Barangay', type: 'select', value: account.barangayId ? String(account.barangayId) : '', options: amIdOptions(am.barangays, account.barangayId, 'Not assigned') },
    ],
    submitLabel: 'Save changes',
    onSubmit: async values => {
      if (self || values.role === account.role) delete values.role;
      const data = await amApi('PATCH', `/api/accounts/${account.id}/details`, values);
      am.accounts = null;
      amToast(data.changes.length ? `${data.account.name}: saved (${data.changes.join(', ')}).` : 'No changes to save.');
      if (typeof loadAccounts === 'function') loadAccounts();
      if (self && data.account.name !== am.user.name) {
        am.user.name = data.account.name;
        startAdminHeader(am.user);
      }
    },
  });
  if (dialog && self) dialog.querySelector('select[name="role"]').disabled = true;
}

// ── Mothers ───────────────────────────────────────────────────────────────────

async function amLoadMothers() {
  const body = document.getElementById('amMotherRows');
  if (!body) return;
  if (!am.mothers) body.replaceChildren(amEl('tr', {}, [amEl('td', { colSpan: 6, className: 'accounts-empty', textContent: 'Loading…' })]));
  try {
    am.mothers = (await amApi('GET', '/api/admin/mothers')).mothers;
  } catch (error) {
    body.replaceChildren(amEl('tr', {}, [amEl('td', { colSpan: 6, className: 'accounts-empty', textContent: error.message })]));
    return;
  }
  amRenderMothers();
}

function amSetMotherFilter(filter, button) {
  am.motherFilter = filter;
  amSetPressed('[data-mother-filter]', button);
  amRenderMothers();
}

function amPregnancyText(m) {
  if (m.postpartum) return 'Postpartum';
  if (m.gestationWeeks !== null && m.gestationWeeks !== undefined && m.edd) {
    const due = m.daysToDue < 0 ? `due date passed (${amDate(m.edd, false)})` : `due ${amDate(m.edd, false)}`;
    return `${m.gestationWeeks} weeks · ${due}`;
  }
  return 'Due date not recorded';
}

function amRenderMothers() {
  const body = document.getElementById('amMotherRows');
  if (!body || !am.mothers) return;
  const term = (document.getElementById('amMotherSearch')?.value || '').trim().toLowerCase();
  const filters = {
    all: () => true,
    pregnant: m => !m.postpartum,
    postpartum: m => m.postpartum,
    high: m => m.highRisk,
    due: m => m.dueSoon,
  };
  const shown = am.mothers.filter(filters[am.motherFilter] || filters.all)
    .filter(m => !term || [m.name, m.id, m.displayId, m.barangay, m.accountEmail].join(' ').toLowerCase().includes(term));
  document.getElementById('amMotherCount').textContent = `${shown.length} of ${am.mothers.length} mothers shown`;
  if (!shown.length) {
    body.replaceChildren(amEl('tr', {}, [amEl('td', { colSpan: 6, className: 'accounts-empty', textContent: am.mothers.length ? 'No mothers match.' : 'No mothers registered yet.' })]));
    return;
  }
  body.replaceChildren(...shown.map(m => amEl('tr', {}, [
    amEl('td', {}, [amEl('div', { className: 'account-identity' }, [
      amEl('span', { className: 'account-avatar', textContent: amInitials(m.name) }),
      amEl('div', {}, [
        amEl('strong', { textContent: m.name }),
        amEl('span', { textContent: [m.displayId || m.id, m.accountEmail || 'No app account'].join(' · ') }),
      ]),
    ])]),
    amEl('td', {}, [
      amEl('div', { textContent: amPregnancyText(m) }),
      amEl('div', { className: 'am-chips' }, [
        m.highRisk ? amChip('High risk', 'alert') : null,
        m.dueSoon ? amChip('Due soon', 'warn') : null,
      ]),
    ]),
    amEl('td', { textContent: m.barangay || '—' }),
    amEl('td', {}, [
      amEl('div', { textContent: 'Midwife: ' + (m.assignedMidwife || '—') }),
      amEl('small', { className: 'am-row-sub', textContent: 'BHW: ' + (m.assignedBhw || '—') }),
    ]),
    amEl('td', {}, [
      amChip(m.status || 'Active', /closed|transferred/i.test(m.status) ? 'muted' : ''),
      m.appointment ? amEl('small', { className: 'am-row-sub', textContent: 'Next: ' + m.appointment }) : null,
    ]),
    amEl('td', {}, [amEl('div', { className: 'account-actions' }, [
      amButton('View', () => amOpenMother(m.id)),
      amButton('Edit', () => amEditMother(m)),
    ])]),
  ])));
}

function amFacts(pairs) {
  return amEl('dl', { className: 'am-facts' }, pairs.filter(([, value]) => value !== undefined)
    .map(([label, value]) => amEl('div', {}, [amEl('dt', { textContent: label }), amEl('dd', { textContent: value || '—' })])));
}

function amRecordSection(title, items, emptyText) {
  return amEl('section', { className: 'am-record-section' }, [
    amEl('h3', { textContent: title }),
    items.length ? amEl('ul', { className: 'am-record-list' }, items) : amEmpty(emptyText),
  ]);
}

function amRecordItem(title, meta, text, chip) {
  return amEl('li', {}, [
    amEl('div', { className: 'am-record-item-head' }, [amEl('strong', { textContent: title }), chip || null]),
    meta ? amEl('small', { textContent: meta }) : null,
    text ? amEl('p', { textContent: text }) : null,
  ]);
}

function amVitals(v) {
  if (!v) return '';
  const parts = [];
  if (v.systolic) parts.push(`BP ${v.systolic}/${v.diastolic}`);
  if (v.weightKg || v.weight) parts.push(`${v.weightKg || v.weight} kg`);
  if (v.fetalHeartRate) parts.push(`FHR ${v.fetalHeartRate}`);
  if (v.pulse) parts.push(`pulse ${v.pulse}`);
  if (v.temperature) parts.push(`${v.temperature} °C`);
  return parts.join(' · ');
}

async function amOpenMother(patientId) {
  let record;
  try {
    record = (await amApi('GET', `/api/admin/mothers/${encodeURIComponent(patientId)}`)).record;
  } catch (error) {
    amToast(error.message);
    return;
  }
  const p = record.patient;
  const profile = record.profile || {};
  const dialog = amEl('dialog', { className: 'na-dialog am-dialog am-record-dialog' });
  const close = amEl('button', { type: 'button', className: 'na-dialog-close', ariaLabel: 'Close', innerHTML: '<i class="fa-solid fa-xmark"></i>', onclick: () => dialog.close() });
  dialog.append(
    amEl('div', { className: 'na-dialog-head' }, [
      amEl('div', {}, [
        amEl('p', { className: 'na-dialog-eyebrow', textContent: `MOTHER'S RECORD · ${p.displayId || p.id}` }),
        amEl('h2', { textContent: p.name }),
      ]),
      close,
    ]),
    amEl('div', { className: 'am-chips' }, [
      p.riskLevel === 'high' ? amChip('High risk', 'alert') : null,
      p.postpartum ? amChip('Postpartum') : amChip('Pregnant'),
      amChip(p.status || 'Active'),
      record.account ? amChip('Uses the app', 'ok') : amChip('No app account', 'muted'),
    ]),
    amFacts([
      ['Pregnancy', amPregnancyText(p)],
      ['Due date', p.edd ? amDate(p.edd) : ''],
      ['Pregnancies / births', p.history || [profile.gravida && `G${profile.gravida}`, profile.para && `P${profile.para}`].filter(Boolean).join(' ')],
      ['Barangay', p.barangay],
      ['Address', p.address || profile.street_address],
      ['Contact', p.contact || profile.phone],
      ['Midwife', p.assignedMidwife],
      ['BHW', p.assignedBhw],
      ['Account', record.account ? `${record.account.email} (${record.account.status})` : ''],
      ['Next visit', p.appointment],
    ]),
    amEl('div', { className: 'am-record-grid' }, [
      amRecordSection('Appointments', record.visits.map(v => amRecordItem(
        v.title, `${amDate(v.date)} · ${amClock(v.time)}`, v.note, amChip(v.approval === 'pending' ? 'Waiting' : v.status))),
      'No appointments.'),
      amRecordSection('Check-ups', record.checkups.map(c => amRecordItem(
        `${c.kind === 'postnatal' ? 'Postnatal' : 'Prenatal'} check-up`, `${amDate(c.date)} · ${c.recordedBy || ''}`,
        [amVitals(c.vitals), c.observations].filter(Boolean).join(' — '), amChip(c.status))), 'No check-ups recorded.'),
      amRecordSection("Doctor's assessments", (record.assessments || []).map(a => amRecordItem(
        a.diagnosis || 'Assessment', `${a.doctor} · ${amWhen(a.updatedAt)}`,
        [a.assessment, a.treatmentPlan && 'Plan: ' + a.treatmentPlan, a.recommendations && 'Advice: ' + a.recommendations].filter(Boolean).join(' — '),
        a.riskLevel === 'high' ? amChip('High risk', 'alert') : null)), 'No assessments.'),
      amRecordSection('Laboratory results', (record.labs || []).map(l => amRecordItem(
        `${l.testName}: ${l.result}`, `${amDate(l.takenOn)} · ${l.reviewedBy ? 'reviewed by ' + l.reviewedBy : 'waiting for review'}`,
        l.reviewNote, l.abnormal ? amChip('Abnormal', 'alert') : null)), 'No laboratory results.'),
      amRecordSection('Referrals', record.referrals.map(r => amRecordItem(
        `To ${r.targetLabel}`, `${amWhen(r.createdAt)} · by ${r.referredBy || '—'}`, r.reason, amChip(r.status))), 'No referrals.'),
      amRecordSection('Home visits', record.homeVisits.map(h => amRecordItem(
        'Home visit', `${amDate(h.date)} · ${h.bhw || ''}`, [h.warningSigns.length && 'Warning signs: ' + h.warningSigns.join(', '), h.notes].filter(Boolean).join(' — '),
        amChip(h.status))), 'No home visits.'),
      amRecordSection('Warning signs', (record.flags || []).map(f => amRecordItem(
        f.observation, amWhen(f.raisedAt), '', amChip(f.status, f.status === 'open' ? 'alert' : ''))), 'No warning signs reported.'),
      amRecordSection('History', record.history.slice(0, 25).map(h => amRecordItem(
        h.detail || String(h.action).replace(/_/g, ' '), `${h.actor || 'System'}${h.role ? ' · ' + amRoleLabel(h.role) : ''} · ${amWhen(h.at)}`)),
      'No history yet.'),
    ]),
    amEl('div', { className: 'na-form-actions' }, [
      amEl('button', { type: 'button', className: 'patient-button patient-button-light', textContent: 'New appointment', onclick: () => { dialog.close(); amNewAppointment(p.id); } }),
      amEl('button', { type: 'button', className: 'patient-button patient-button-primary', textContent: 'Edit details', onclick: () => { dialog.close(); amEditMother(p); } }),
    ]),
    amEl('p', { className: 'account-detail-disclaimer', textContent: 'Read-only view. Opening this record was written to the activity log.' }),
  );
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

async function amEditMother(m) {
  try {
    await amLookups();
  } catch (error) {
    amToast(error.message);
    return;
  }
  // Older records can carry a status outside today's list (e.g. "Needs review"): keep it selectable as it is.
  const statusOptions = m.status && !AM_RECORD_STATUSES.includes(m.status)
    ? [{ value: m.status, label: `${m.status} (current)` }, ...AM_RECORD_STATUSES] : AM_RECORD_STATUSES;
  const original = {
    name: m.name || '', contact: m.contact || '', barangay: m.barangay || '', address: m.address || '', edd: m.edd || '',
    status: m.status || 'Active', assignedMidwifeId: m.assignedMidwifeId ? String(m.assignedMidwifeId) : '',
    assignedBhwId: m.assignedBhwId ? String(m.assignedBhwId) : '', postpartum: !!m.postpartum,
  };
  amForm({
    eyebrow: 'EDIT MOTHER',
    title: m.name,
    intro: 'Risk level is set by a doctor in the care team workspace. Only what you change is saved.',
    fields: [
      { name: 'name', label: 'Full name', value: original.name, required: true, full: true },
      { name: 'contact', label: 'Contact number', value: original.contact },
      { name: 'barangay', label: 'Barangay', type: 'select', value: original.barangay, options: amBarangayOptions(original.barangay, 'Not recorded') },
      { name: 'address', label: 'Address', value: original.address, full: true },
      { name: 'edd', label: 'Expected due date', type: 'date', value: original.edd },
      { name: 'status', label: 'Record status', type: 'select', value: original.status, options: statusOptions },
      { name: 'assignedMidwifeId', label: 'Midwife', type: 'select', value: original.assignedMidwifeId, options: amPeopleOptions(['midwife'], m.assignedMidwifeId) },
      { name: 'assignedBhwId', label: 'Barangay Health Worker', type: 'select', value: original.assignedBhwId, options: amPeopleOptions(['bhw'], m.assignedBhwId) },
      { name: 'postpartum', label: 'She has given birth (postpartum)', type: 'checkbox', value: original.postpartum },
    ],
    submitLabel: 'Save changes',
    onSubmit: async values => {
      Object.keys(values).forEach(key => { if (values[key] === original[key]) delete values[key]; });
      if ('barangay' in values && !values.barangay) return 'Choose her barangay.';
      if (!Object.keys(values).length) return 'Nothing has changed.';
      await amApi('PATCH', `/api/admin/mothers/${encodeURIComponent(m.id)}`, values);
      amToast(`${values.name || m.name}'s record was updated.`);
      amLoadMothers();
    },
  });
}

async function amRegisterMother() {
  try {
    await amLookups();
  } catch (error) {
    amToast(error.message);
    return;
  }
  amForm({
    eyebrow: 'REGISTER',
    title: 'Register a pregnant woman',
    intro: 'This adds her to the registry and to the care team’s caseload. To let her use the app, invite a Mother account for her in Accounts.',
    fields: [
      { name: 'name', label: 'Full name', required: true, full: true },
      { name: 'barangay', label: 'Barangay', type: 'select', options: amBarangayOptions(''), required: true },
      { name: 'contact', label: 'Contact number', placeholder: '0917 123 4567' },
      { name: 'address', label: 'Address', full: true },
      { name: 'dateOfBirth', label: 'Date of birth', type: 'date', max: amToday() },
      { name: 'edd', label: 'Expected due date', type: 'date' },
      { name: 'gravida', label: 'Pregnancies, including this one (G)', type: 'number', min: 0, max: 20 },
      { name: 'para', label: 'Births (P)', type: 'number', min: 0, max: 20 },
      { name: 'assignedMidwifeId', label: 'Midwife', type: 'select', options: amPeopleOptions(['midwife']) },
      { name: 'assignedBhwId', label: 'Barangay Health Worker', type: 'select', options: amPeopleOptions(['bhw']) },
      { name: 'consent', label: 'She agreed to have her details recorded', type: 'checkbox', value: false },
    ],
    submitLabel: 'Register',
    onSubmit: async values => {
      if (!values.barangay) return 'Choose her barangay.';
      if (!values.consent) return 'Record her consent first.';
      ['gravida', 'para'].forEach(key => { values[key] = values[key] === '' ? null : Number(values[key]); });
      const data = await amApi('POST', '/api/admin/mothers', values);
      amToast(`${data.patient.name} is registered.`);
      amLoadMothers();
    },
  });
}

// ── Appointments and clinic schedules ─────────────────────────────────────────

function amSchedTab(tab, button) {
  am.schedTab = tab;
  amSetPressed('[data-sched-tab]', button || document.querySelector(`[data-sched-tab="${tab}"]`));
  document.getElementById('amApptCard').hidden = tab !== 'appointments';
  document.getElementById('amSessionCard').hidden = tab !== 'sessions';
  if (tab === 'sessions') amLoadSessions();
  else amLoadAppointments();
}

function amLoadSchedules() {
  const from = document.getElementById('amApptFrom');
  const to = document.getElementById('amApptTo');
  if (from && !from.value) from.value = amToday(-7);
  if (to && !to.value) to.value = amToday(30);
  amSchedTab(am.schedTab);
}

function amApptChip(a) {
  if (a.approval === 'pending') return amChip('Waiting for confirmation', 'warn');
  if (a.approval === 'declined') return amChip('Declined', 'muted');
  const status = String(a.status).toLowerCase();
  // Overview and high-risk monitoring count these as missed: say so here too, so someone marks them.
  if ((status === 'scheduled' || status === 'confirmed') && a.date < amToday()) return amChip('Past · not marked', 'warn');
  const tones = { completed: 'ok', missed: 'alert', cancelled: 'muted' };
  return amChip(status === 'confirmed' ? 'Scheduled' : status.charAt(0).toUpperCase() + status.slice(1), tones[status] || '');
}

async function amLoadAppointments() {
  const body = document.getElementById('amApptRows');
  if (!body) return;
  const params = new URLSearchParams();
  [['from', 'amApptFrom'], ['to', 'amApptTo'], ['status', 'amApptStatus']].forEach(([key, id]) => {
    const value = document.getElementById(id)?.value;
    if (value) params.set(key, value);
  });
  let data;
  try {
    data = await amApi('GET', '/api/admin/appointments?' + params);
  } catch (error) {
    body.replaceChildren(amEl('tr', {}, [amEl('td', { colSpan: 5, className: 'accounts-empty', textContent: error.message })]));
    return;
  }
  const s = data.summary;
  document.getElementById('amApptStats').replaceChildren(
    amStat('Today', s.today, 'Confirmed check-ups'),
    amStat('Next 7 days', s.next7Days, 'Confirmed check-ups'),
    amStat('Waiting for confirmation', s.pending, 'Requests from mothers', s.pending ? 'warn' : ''),
    amStat('Missed', s.missed, 'In the last 30 days', s.missed ? 'alert' : ''),
  );
  document.getElementById('amApptCount').textContent =
    `${data.appointments.length} appointment${data.appointments.length === 1 ? '' : 's'} from ${amDate(data.from, false)} to ${amDate(data.to, false)}`;
  if (!data.appointments.length) {
    body.replaceChildren(amEl('tr', {}, [amEl('td', { colSpan: 5, className: 'accounts-empty', textContent: 'No appointments in this range.' })]));
    return;
  }
  body.replaceChildren(...data.appointments.map(a => {
    const actions = [];
    if (a.approval === 'pending') {
      actions.push(amButton('Confirm', () => amDecideAppointment(a, 'approved'), 'primary'));
      actions.push(amButton('Decline', () => amDecideAppointment(a, 'declined')));
    } else {
      actions.push(amButton('Move', () => amMoveAppointment(a)));
      const select = amEl('select', { className: 'am-status-select', ariaLabel: 'Set status for ' + a.patientName }, [
        amEl('option', { value: '', textContent: 'Set status…' }),
        ...['scheduled', 'completed', 'missed', 'cancelled'].map(status => amEl('option', { value: status, textContent: status.charAt(0).toUpperCase() + status.slice(1) })),
      ]);
      select.addEventListener('change', () => { if (select.value) amSetAppointment(a, { status: select.value }); });
      actions.push(select);
    }
    return amEl('tr', {}, [
      amEl('td', {}, [amEl('strong', { textContent: amDate(a.date) }), amEl('small', { className: 'am-row-sub', textContent: amClock(a.time) })]),
      amEl('td', {}, [
        a.patientId ? amEl('button', { type: 'button', className: 'am-link', textContent: a.patientName, onclick: () => amOpenMother(a.patientId) })
          : amEl('span', { textContent: a.patientName }),
        a.barangay ? amEl('small', { className: 'am-row-sub', textContent: a.barangay }) : null,
      ]),
      amEl('td', {}, [
        amEl('div', { textContent: a.title }),
        amEl('small', { className: 'am-row-sub', textContent: [a.clinician, a.location || a.room].filter(Boolean).join(' · ') }),
      ]),
      amEl('td', {}, [amApptChip(a), a.note ? amEl('small', { className: 'am-row-sub', textContent: a.note }) : null]),
      amEl('td', {}, [amEl('div', { className: 'account-actions' }, actions)]),
    ]);
  }));
}

async function amSetAppointment(a, changes, message) {
  try {
    await amApi('PATCH', `/api/admin/appointments/${a.id}`, changes);
    amToast(message || 'Appointment updated. The mother was notified.');
  } catch (error) {
    amToast(error.message);
  }
  amLoadAppointments();
}

function amDecideAppointment(a, decision) {
  if (decision === 'approved') {
    amSetAppointment(a, { approval: 'approved' }, `${a.patientName}'s check-up is confirmed. She was notified.`);
    return;
  }
  amForm({
    eyebrow: 'DECLINE REQUEST',
    title: `${a.title} · ${a.patientName}`,
    intro: 'She is told it was declined, with your note, and can ask for another time.',
    fields: [{ name: 'note', label: 'Note for her (optional)', type: 'textarea', rows: 3, full: true }],
    submitLabel: 'Decline',
    onSubmit: async values => {
      await amApi('PATCH', `/api/admin/appointments/${a.id}`, { approval: 'declined', note: values.note });
      amToast('Request declined. The mother was notified.');
      amLoadAppointments();
    },
  });
}

function amMoveAppointment(a) {
  amForm({
    eyebrow: 'MOVE APPOINTMENT',
    title: `${a.title} · ${a.patientName}`,
    fields: [
      { name: 'date', label: 'New date', type: 'date', value: a.date, min: amToday(), required: true },
      { name: 'time', label: 'New time', type: 'time', value: a.time, required: true },
    ],
    submitLabel: 'Move',
    onSubmit: async values => {
      await amApi('PATCH', `/api/admin/appointments/${a.id}`, values);
      amToast('Appointment moved. The mother was notified.');
      amLoadAppointments();
    },
  });
}

async function amNewAppointment(patientId) {
  try {
    if (!am.mothers) am.mothers = (await amApi('GET', '/api/admin/mothers')).mothers;
    await amLookups();
  } catch (error) {
    amToast(error.message);
    return;
  }
  const mothers = am.mothers.filter(m => !/closed|transferred/i.test(m.status) || m.id === patientId);
  if (!mothers.length) {
    amToast('Register a mother first.');
    return;
  }
  const clinicians = amPeople(['physician', 'provider', 'midwife', 'nurse']).map(a => ({ value: a.name, label: `${a.name} · ${amRoleLabel(a.role)}` }));
  amForm({
    eyebrow: 'NEW APPOINTMENT',
    title: 'Schedule a check-up',
    intro: 'It is confirmed straight away and the mother is notified.',
    fields: [
      { name: 'patientId', label: 'Mother', type: 'select', value: patientId || '', required: true, full: true, options: [{ value: '', label: 'Choose a mother' }].concat(mothers.map(m => ({ value: m.id, label: `${m.name} · ${m.barangay || m.displayId || m.id}` }))) },
      { name: 'title', label: 'Appointment', type: 'select', value: 'Prenatal check-up', options: ['Prenatal check-up', 'Postnatal check-up', 'Laboratory tests', 'Immunization', 'Ultrasound', 'Health education class', 'Follow-up visit'] },
      { name: 'clinician', label: 'With', type: 'select', options: [{ value: '', label: 'Any available' }].concat(clinicians) },
      { name: 'date', label: 'Date', type: 'date', min: amToday(), required: true },
      { name: 'time', label: 'Time', type: 'time', value: '09:00', required: true },
      { name: 'location', label: 'Place', placeholder: 'Leave blank for the main facility', full: true },
    ],
    submitLabel: 'Schedule',
    onSubmit: async values => {
      if (!values.patientId) return 'Choose the mother.';
      const data = await amApi('POST', '/api/admin/appointments', values);
      amToast(`Scheduled for ${data.appointment.patientName} on ${amDate(data.appointment.date)}.`);
      if (document.getElementById('admin-schedules')?.classList.contains('active')) amLoadAppointments();
    },
  });
}

async function amLoadSessions() {
  const box = document.getElementById('amSessionList');
  if (!box) return;
  let data;
  try {
    data = await amApi('GET', `/api/admin/schedules?from=${amToday(-7)}&to=${amToday(90)}`);
  } catch (error) {
    box.replaceChildren(amEmpty(error.message));
    return;
  }
  am.services = data.services;
  if (!data.schedules.length) {
    box.replaceChildren(amEmpty('No clinic sessions yet. Add the days the clinic offers prenatal, postnatal and immunization services.'));
    return;
  }
  const byDay = {};
  data.schedules.forEach(s => { (byDay[s.date] = byDay[s.date] || []).push(s); });
  box.replaceChildren(...Object.entries(byDay).map(([day, items]) => amEl('div', { className: 'am-session-day' }, [
    amEl('h3', { textContent: amDate(day) + (day === amToday() ? ' · Today' : '') }),
    ...items.map(s => amEl('div', { className: 'am-session' + (s.status === 'cancelled' ? ' is-cancelled' : '') }, [
      amEl('div', { className: 'am-session-time', textContent: `${amClock(s.start)} – ${amClock(s.end)}` }),
      amEl('div', { className: 'am-session-body' }, [
        amEl('strong', { textContent: s.title }),
        amEl('small', { textContent: [s.title !== s.service ? s.service : '', s.facility, s.staff && `${s.staff} (${amRoleLabel(s.staffRole)})`].filter(Boolean).join(' · ') || 'No facility or staff set' }),
        s.notes ? amEl('p', { textContent: s.notes }) : null,
      ]),
      amChip(s.status === 'scheduled' ? 'Scheduled' : s.status === 'completed' ? 'Done' : 'Cancelled', s.status === 'cancelled' ? 'muted' : s.status === 'completed' ? 'ok' : ''),
      amEl('div', { className: 'account-actions' }, [
        amButton('Edit', () => amEditSession(s)),
        s.status === 'scheduled' ? amButton('Cancel', () => amCancelSession(s)) : null,
      ]),
    ])),
  ])));
}

async function amCancelSession(s) {
  if (!window.confirm(`Cancel "${s.title}" on ${amDate(s.date)}?`)) return;
  try {
    await amApi('PATCH', `/api/admin/schedules/${s.id}`, { status: 'cancelled' });
    amToast('Clinic session cancelled.');
  } catch (error) {
    amToast(error.message);
  }
  amLoadSessions();
}

async function amEditSession(session) {
  try {
    await amLookups();
  } catch (error) {
    amToast(error.message);
    return;
  }
  const s = session || {};
  const services = am.services || ['Prenatal clinic', 'Postnatal clinic', 'Immunization', 'Family planning', 'Laboratory', 'Health education class', 'Other'];
  amForm({
    eyebrow: session ? 'EDIT CLINIC SESSION' : 'NEW CLINIC SESSION',
    title: session ? s.title : 'Add a clinic session',
    intro: 'Prenatal, postnatal, immunization, laboratory and class days show on mothers’ dashboards.',
    fields: [
      { name: 'service', label: 'Service', type: 'select', value: s.service || 'Prenatal clinic', options: services },
      { name: 'title', label: 'Title (optional)', value: s.title && s.title !== s.service ? s.title : '', placeholder: 'e.g. Prenatal clinic for Purok 1–3' },
      { name: 'date', label: 'Date', type: 'date', value: s.date || '', min: session ? undefined : amToday(), required: true },
      { name: 'start', label: 'Starts', type: 'time', value: s.start || '08:00', required: true },
      { name: 'end', label: 'Ends', type: 'time', value: s.end || '12:00', required: true },
      { name: 'facilityId', label: 'Facility', type: 'select', value: s.facilityId ? String(s.facilityId) : '', options: amIdOptions(am.facilities, s.facilityId, 'Main facility') },
      { name: 'staffId', label: 'Health worker on duty', type: 'select', value: s.staffId ? String(s.staffId) : '', options: amPeopleOptions(AM_STAFF_ROLES, s.staffId, 'Not assigned') },
      ...(session ? [{ name: 'status', label: 'Status', type: 'select', value: s.status, options: [{ value: 'scheduled', label: 'Scheduled' }, { value: 'completed', label: 'Done' }, { value: 'cancelled', label: 'Cancelled' }] }] : []),
      { name: 'notes', label: 'Notes (optional)', type: 'textarea', rows: 2, value: s.notes || '', full: true },
    ],
    submitLabel: session ? 'Save' : 'Add session',
    onSubmit: async values => {
      if (values.end <= values.start) return 'The session must end after it starts.';
      if (session) await amApi('PATCH', `/api/admin/schedules/${session.id}`, values);
      else await amApi('POST', '/api/admin/schedules', values);
      amToast(session ? 'Clinic session saved.' : 'Clinic session added.');
      amSchedTab('sessions');
    },
  });
}

// ── High-risk monitoring ──────────────────────────────────────────────────────

function amRiskCard(title, icon, items, emptyText) {
  return amEl('section', { className: 'admin-card am-risk-card' }, [
    amEl('header', { className: 'admin-card-heading' }, [amEl('div', {}, [
      amEl('h2', {}, [amEl('i', { className: 'fa-solid ' + icon, ariaHidden: 'true' }), document.createTextNode(' ' + title)]),
      amEl('p', { textContent: items.length ? `${items.length} to follow up` : 'Nothing to follow up' }),
    ])]),
    items.length ? amEl('ul', { className: 'am-record-list' }, items) : amEmpty(emptyText),
  ]);
}

function amRiskItem(name, patientId, meta, text, chip) {
  return amEl('li', {}, [
    amEl('div', { className: 'am-record-item-head' }, [
      patientId ? amEl('button', { type: 'button', className: 'am-link', textContent: name, onclick: () => amOpenMother(patientId) })
        : amEl('strong', { textContent: name }),
      chip || null,
    ]),
    meta ? amEl('small', { textContent: meta }) : null,
    text ? amEl('p', { textContent: text }) : null,
  ]);
}

async function amLoadHighRisk() {
  const box = document.getElementById('amRiskLists');
  if (!box) return;
  let data;
  try {
    data = await amApi('GET', '/api/admin/high-risk');
  } catch (error) {
    box.replaceChildren(amEmpty(error.message));
    return;
  }
  const c = data.counts;
  document.getElementById('amRiskStats').replaceChildren(
    amStat('High-risk pregnancies', c.highRisk, '', c.highRisk ? 'alert' : ''),
    amStat('Open warning signs', c.openFlags, '', c.openFlags ? 'alert' : ''),
    amStat('Abnormal results', c.abnormalLabs, 'Waiting for a doctor', c.abnormalLabs ? 'warn' : ''),
    amStat('Overdue referrals', c.overdueReferrals, 'Not acknowledged in time', c.overdueReferrals ? 'warn' : ''),
    amStat('Missed check-ups', c.missed, 'Last 30 days', c.missed ? 'warn' : ''),
    amStat('Due in 30 days', c.dueSoon, ''),
  );
  document.getElementById('amRiskNote').textContent = data.note;
  const weeksText = m => m.postpartum ? 'Postpartum' : m.gestationWeeks !== null && m.gestationWeeks !== undefined
    ? `${m.gestationWeeks} weeks${m.edd ? ' · due ' + amDate(m.edd, false) : ''}` : 'Due date not recorded';
  box.replaceChildren(
    amRiskCard('High-risk pregnancies', 'fa-heart-pulse', data.highRisk.map(m => amRiskItem(
      m.name, m.patientId, [m.barangay, weeksText(m), m.assignedMidwife && 'Midwife: ' + m.assignedMidwife].filter(Boolean).join(' · '),
      m.reasons.join(' · ') + (m.nextVisit ? ` — next: ${m.nextVisit}` : ''), amChip('High risk', 'alert'))), 'No mothers are marked high risk.'),
    amRiskCard('Warning signs reported', 'fa-triangle-exclamation', data.flags.map(f => amRiskItem(
      f.name, f.patientId, [f.barangay, amWhen(f.raisedAt), f.raisedBy && 'by ' + f.raisedBy].filter(Boolean).join(' · '), f.observation,
      amChip('Open', 'alert'))), 'No open warning signs.'),
    amRiskCard('Abnormal results waiting for review', 'fa-vial', data.abnormalLabs.map(l => amRiskItem(
      l.name, l.patientId, `${amDate(l.takenOn)} · recorded by ${l.recordedBy}`, `${l.testName}: ${l.result}`, amChip('Abnormal', 'warn'))),
    'No abnormal results are waiting.'),
    amRiskCard('Overdue referrals', 'fa-people-arrows-left-right', data.overdueReferrals.map(r => amRiskItem(
      r.name || 'Mother', r.patientId, `To ${r.targetLabel || r.to_facility_or_user} · sent ${amWhen(r.created_at)}`, r.reason, amChip('Overdue', 'warn'))),
    'No overdue referrals.'),
    amRiskCard('Missed check-ups', 'fa-calendar-xmark', data.missed.map(v => amRiskItem(
      v.name, v.patientId, `${amDate(v.date)} · ${amClock(v.time)}`, v.title, amChip('Missed', 'warn'))), 'No missed check-ups in the last 30 days.'),
    amRiskCard('Due in the next 30 days', 'fa-baby', data.dueSoon.map(m => amRiskItem(
      m.name, m.patientId, `${m.barangay || 'Barangay not recorded'} · due ${amDate(m.edd)}`, `${m.daysToDue} days to go`,
      m.highRisk ? amChip('High risk', 'alert') : null)), 'No deliveries expected in the next 30 days.'),
  );
}

// ── Reports ───────────────────────────────────────────────────────────────────

function amMonthName(month) {
  const date = new Date(month + '-01T00:00');
  return Number.isNaN(date.getTime()) ? month : date.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
}

async function amLoadReport() {
  const out = document.getElementById('amReportOut');
  const monthInput = document.getElementById('amReportMonth');
  if (!out) return null;
  if (monthInput && !monthInput.value) monthInput.value = amToday().slice(0, 7);
  out.replaceChildren(amEmpty('Loading…'));
  let r;
  try {
    r = await amApi('GET', '/api/admin/reports?month=' + encodeURIComponent(monthInput.value));
  } catch (error) {
    out.replaceChildren(amEmpty(error.message));
    return null;
  }
  am.report = r;
  const apptLabels = { scheduled: 'Scheduled', confirmed: 'Scheduled', completed: 'Completed', missed: 'Missed', cancelled: 'Cancelled', pending: 'Waiting for confirmation', declined: 'Declined' };
  const appts = {};
  Object.entries(r.appointments).forEach(([key, value]) => { const label = apptLabels[key] || key; appts[label] = (appts[label] || 0) + value; });
  const table = (headers, rows, empty) => rows.length ? amEl('table', { className: 'am-report-table' }, [
    amEl('thead', {}, [amEl('tr', {}, headers.map(h => amEl('th', { textContent: h })))]),
    amEl('tbody', {}, rows.map(row => amEl('tr', {}, row.map(cell => amEl('td', { textContent: cell }))))),
  ]) : amEmpty(empty);
  out.replaceChildren(amEl('article', { className: 'am-report-sheet' }, [
    amEl('header', { className: 'am-report-head' }, [
      amEl('div', {}, [
        amEl('p', { className: 'dash-date', textContent: 'NURTURA · MATERNAL HEALTH REPORT' }),
        amEl('h2', { textContent: `${r.facility} · ${amMonthName(r.month)}` }),
        amEl('p', { textContent: `${r.scope}. Prepared by ${r.generatedBy} on ${new Date().toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' })}.` }),
      ]),
    ]),
    amEl('h3', { textContent: 'Summary' }),
    amEl('div', { className: 'am-report-grid' }, Object.entries(AM_REPORT_LABELS).map(([key, label]) => amEl('div', { className: 'am-report-cell' }, [
      amEl('strong', { textContent: r.totals[key] ?? 0 }), amEl('span', { textContent: label }),
    ]))),
    amEl('div', { className: 'am-report-cols' }, [
      amEl('section', {}, [
        amEl('h3', { textContent: 'Appointments this month' }),
        table(['Status', 'Count'], Object.entries(appts).map(([k, v]) => [k, v]), 'No appointments this month.'),
        amEl('p', { className: 'am-report-note', textContent: `Clinic sessions held or planned: ${r.clinicSessions}` }),
      ]),
      amEl('section', {}, [
        amEl('h3', { textContent: 'New accounts this month' }),
        table(['Role', 'Accounts'], Object.entries(r.newAccounts).map(([role, n]) => [amRoleLabel(role), n]), 'No new accounts this month.'),
      ]),
    ]),
    amEl('h3', { textContent: 'By barangay' }),
    table(['Barangay', 'Mothers', 'High risk', 'Postpartum'], r.barangays.map(b => [b.barangay, b.mothers, b.highRisk, b.postpartum]), 'No mothers recorded.'),
    amEl('h3', { textContent: 'High-risk pregnancies' }),
    table(['Mother', 'Barangay', 'Reason'], r.highRiskList.map(m => [m.name, m.barangay || '—', m.reasons.join(', ')]), 'None this month.'),
    amEl('p', { className: 'am-report-note', textContent: 'Counts come from the records in NURTURA. Flags and lists organise follow-up; they are not a diagnosis.' }),
  ]));
  return r;
}

async function amPrintReport() {
  if (!am.report || am.report.month !== document.getElementById('amReportMonth')?.value) {
    if (!(await amLoadReport())) return;
  }
  document.body.classList.add('am-printing');
  const done = () => { document.body.classList.remove('am-printing'); window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done);
  window.print();
  window.setTimeout(done, 1000);
}

async function amDownloadReport() {
  if (!am.report || am.report.month !== document.getElementById('amReportMonth')?.value) {
    if (!(await amLoadReport())) return;
  }
  const r = am.report;
  const rows = [['NURTURA maternal health report', r.facility, amMonthName(r.month)], [], ['Measure', 'Value']];
  Object.entries(AM_REPORT_LABELS).forEach(([key, label]) => rows.push([label, r.totals[key] ?? 0]));
  rows.push([], ['Appointments', 'Count']);
  Object.entries(r.appointments).forEach(([status, n]) => rows.push([status, n]));
  rows.push(['Clinic sessions', r.clinicSessions], [], ['Barangay', 'Mothers', 'High risk', 'Postpartum']);
  r.barangays.forEach(b => rows.push([b.barangay, b.mothers, b.highRisk, b.postpartum]));
  rows.push([], ['High-risk mother', 'Barangay', 'Reason']);
  r.highRiskList.forEach(m => rows.push([m.name, m.barangay, m.reasons.join('; ')]));
  amDownload(`nurtura-report-${r.month}.csv`, amCsv(rows));
  amToast('Report downloaded.');
}

// ── Settings: announcements, barangays, facilities, system ────────────────────

function amSettingsTab(tab, button) {
  am.settingsTab = tab;
  amSetPressed('[data-settings-tab]', button || document.querySelector(`[data-settings-tab="${tab}"]`));
  amLoadSettings();
}

async function amLoadSettings() {
  const out = document.getElementById('amSettingsOut');
  if (!out) return;
  const renderers = { announcements: amRenderAnnouncements, barangays: amRenderBarangays, facilities: amRenderFacilities, system: amRenderSystem };
  try {
    await (renderers[am.settingsTab] || amRenderAnnouncements)(out);
  } catch (error) {
    out.replaceChildren(amEmpty(error.message));
  }
}

function amCardWithButton(title, sub, buttonLabel, onclick, content) {
  return amEl('section', { className: 'admin-card' }, [
    amEl('header', { className: 'admin-card-heading am-card-tools' }, [
      amEl('div', {}, [amEl('h2', { textContent: title }), amEl('p', { textContent: sub })]),
      buttonLabel ? amEl('button', { type: 'button', className: 'admin-button admin-button-primary', onclick }, [
        amEl('i', { className: 'fa-solid fa-plus' }), document.createTextNode(' ' + buttonLabel)]) : null,
    ]),
    content,
  ]);
}

const AM_AUDIENCE = { all: 'Everyone', mothers: 'Mothers', staff: 'Staff' };

async function amRenderAnnouncements(out) {
  const { announcements } = await amApi('GET', '/api/admin/announcements');
  const today = amToday();
  const state = a => !a.active ? ['Hidden', 'muted'] : a.startsOn > today ? ['Starts ' + amDate(a.startsOn, false), 'warn']
    : a.endsOn && a.endsOn < today ? ['Ended', 'muted'] : ['Live', 'ok'];
  out.replaceChildren(amCardWithButton('Announcements',
    'Mothers see announcements for mothers or everyone on their dashboard and in their notifications; staff see staff ones.',
    'New announcement', () => amEditAnnouncement(),
    announcements.length ? amEl('div', { className: 'am-announcements' }, announcements.map(a => {
      const [label, tone] = state(a);
      return amEl('article', { className: 'am-announcement am-priority-' + a.priority }, [
        amEl('div', { className: 'am-record-item-head' }, [
          amEl('strong', { textContent: a.title }),
          amEl('div', { className: 'am-chips' }, [
            amChip(label, tone), amChip(AM_AUDIENCE[a.audience] || a.audience),
            a.priority !== 'normal' ? amChip(a.priority === 'urgent' ? 'Urgent' : 'Important', a.priority === 'urgent' ? 'alert' : 'warn') : null,
          ]),
        ]),
        amEl('p', { textContent: a.body }),
        amEl('small', { textContent: `${amDate(a.startsOn, false)}${a.endsOn ? ' to ' + amDate(a.endsOn, false) : ''} · posted by ${a.createdBy}` }),
        amEl('div', { className: 'account-actions' }, [
          amButton('Edit', () => amEditAnnouncement(a)),
          amButton(a.active ? 'Hide' : 'Show again', async () => {
            await amApi('PATCH', `/api/admin/announcements/${a.id}`, { active: !a.active }).catch(error => amToast(error.message));
            amLoadSettings();
          }),
        ]),
      ]);
    })) : amEmpty('No announcements yet.')));
}

function amEditAnnouncement(a) {
  const item = a || {};
  amForm({
    eyebrow: a ? 'EDIT ANNOUNCEMENT' : 'NEW ANNOUNCEMENT',
    title: a ? a.title : 'Post an announcement',
    intro: 'Each person sees a new announcement once in their notifications, and on their dashboard until it ends.',
    fields: [
      { name: 'title', label: 'Title', value: item.title || '', required: true, full: true },
      { name: 'body', label: 'Message', type: 'textarea', rows: 5, value: item.body || '', required: true, full: true },
      { name: 'audience', label: 'Who sees it', type: 'select', value: item.audience || 'all', options: Object.entries(AM_AUDIENCE).map(([value, label]) => ({ value, label })) },
      { name: 'priority', label: 'Priority', type: 'select', value: item.priority || 'normal', options: [{ value: 'normal', label: 'Normal' }, { value: 'important', label: 'Important' }, { value: 'urgent', label: 'Urgent' }] },
      // Empty means "straight away": the server's own today, which runs on UTC and can be a day behind local time.
      { name: 'startsOn', label: 'Show from', type: 'date', value: item.startsOn || '', hint: 'Leave empty to show it straight away.' },
      { name: 'endsOn', label: 'Show until (optional)', type: 'date', value: item.endsOn || '' },
    ],
    submitLabel: a ? 'Save' : 'Post',
    onSubmit: async values => {
      if (values.endsOn && values.endsOn < (values.startsOn || amToday())) return 'The end date must be on or after the start date.';
      if (a) await amApi('PATCH', `/api/admin/announcements/${a.id}`, values);
      else await amApi('POST', '/api/admin/announcements', values);
      amToast(a ? 'Announcement saved.' : 'Announcement posted.');
      amLoadSettings();
    },
  });
}

function amTable(headers, rows, emptyText) {
  if (!rows.length) return amEmpty(emptyText);
  return amEl('div', { className: 'accounts-table-wrap' }, [amEl('table', { className: 'accounts-table am-table' }, [
    amEl('thead', {}, [amEl('tr', {}, headers.map(h => amEl('th', { textContent: h })))]),
    amEl('tbody', {}, rows),
  ])]);
}

async function amRenderBarangays(out) {
  await amLookups(true);
  out.replaceChildren(amCardWithButton('Barangays', 'The barangays the health center serves. Mothers and health workers are linked to a barangay.',
    'Add barangay', () => amEditBarangay(),
    amTable(['Barangay', 'Population', 'Mothers', 'Staff', 'Facilities', 'Contact', 'Status', ''], am.barangays.map(b => amEl('tr', {}, [
      amEl('td', {}, [amEl('strong', { textContent: b.name }), b.municipality ? amEl('small', { className: 'am-row-sub', textContent: b.municipality }) : null]),
      amEl('td', { textContent: b.population ?? '—' }),
      amEl('td', { textContent: b.mothers }),
      amEl('td', { textContent: b.staff }),
      amEl('td', { textContent: b.facilities }),
      amEl('td', { textContent: [b.contactPerson, b.contactNumber].filter(Boolean).join(' · ') || '—' }),
      amEl('td', {}, [amChip(b.active ? 'Active' : 'Inactive', b.active ? 'ok' : 'muted')]),
      amEl('td', {}, [amEl('div', { className: 'account-actions' }, [amButton('Edit', () => amEditBarangay(b))])]),
    ])), 'No barangays yet.')));
}

function amEditBarangay(b) {
  const item = b || {};
  amForm({
    eyebrow: b ? 'EDIT BARANGAY' : 'NEW BARANGAY',
    title: b ? b.name : 'Add a barangay',
    intro: b ? 'Renaming a barangay also renames it on every mother’s record.' : '',
    fields: [
      { name: 'name', label: 'Barangay name', value: item.name || '', required: true },
      { name: 'municipality', label: 'Municipality or city', value: item.municipality || '' },
      { name: 'population', label: 'Population (optional)', type: 'number', min: 0, value: item.population ?? '' },
      { name: 'contactPerson', label: 'Contact person', value: item.contactPerson || '', placeholder: 'e.g. Barangay health officer' },
      { name: 'contactNumber', label: 'Contact number', value: item.contactNumber || '' },
      { name: 'active', label: 'Active (shown in lists)', type: 'checkbox', value: b ? b.active : true },
    ],
    submitLabel: b ? 'Save' : 'Add',
    onSubmit: async values => {
      if (b) await amApi('PATCH', `/api/admin/barangays/${b.id}`, values);
      else await amApi('POST', '/api/admin/barangays', values);
      am.barangays = null;
      am.mothers = null;
      amToast('Barangay saved.');
      amLoadSettings();
    },
  });
}

async function amRenderFacilities(out) {
  await amLookups(true);
  out.replaceChildren(amCardWithButton('Health facilities', 'Rural health units, barangay health stations, hospitals and lying-in clinics. Staff can be assigned to a facility.',
    'Add facility', () => amEditFacility(),
    amTable(['Facility', 'Type', 'Barangay', 'Hours', 'Contact', 'Staff', 'Status', ''], am.facilities.map(f => amEl('tr', {}, [
      amEl('td', {}, [amEl('strong', { textContent: f.name }), f.address ? amEl('small', { className: 'am-row-sub', textContent: f.address }) : null]),
      amEl('td', { textContent: f.kindLabel }),
      amEl('td', { textContent: f.barangay || '—' }),
      amEl('td', { textContent: f.hours || '—' }),
      amEl('td', { textContent: f.contactNumber || '—' }),
      amEl('td', { textContent: f.staff }),
      amEl('td', {}, [amChip(f.active ? 'Active' : 'Inactive', f.active ? 'ok' : 'muted')]),
      amEl('td', {}, [amEl('div', { className: 'account-actions' }, [amButton('Edit', () => amEditFacility(f))])]),
    ])), 'No facilities yet.')));
}

function amEditFacility(f) {
  const item = f || {};
  amForm({
    eyebrow: f ? 'EDIT FACILITY' : 'NEW FACILITY',
    title: f ? f.name : 'Add a health facility',
    fields: [
      { name: 'name', label: 'Facility name', value: item.name || '', required: true, full: true },
      { name: 'kind', label: 'Type', type: 'select', value: item.kind || 'rhu', options: Object.entries(am.facilityKinds || {}).map(([value, label]) => ({ value, label })) },
      { name: 'barangayId', label: 'Barangay', type: 'select', value: item.barangayId ? String(item.barangayId) : '', options: amIdOptions(am.barangays, item.barangayId, 'Not set') },
      { name: 'address', label: 'Address', value: item.address || '', full: true },
      { name: 'hours', label: 'Opening hours', value: item.hours || '', placeholder: 'Mon–Fri, 8:00 AM – 5:00 PM' },
      { name: 'contactNumber', label: 'Contact number', value: item.contactNumber || '' },
      { name: 'active', label: 'Active (shown in lists)', type: 'checkbox', value: f ? f.active : true },
    ],
    submitLabel: f ? 'Save' : 'Add',
    onSubmit: async values => {
      if (f) await amApi('PATCH', `/api/admin/facilities/${f.id}`, values);
      else await amApi('POST', '/api/admin/facilities', values);
      am.facilities = null;
      amToast('Facility saved.');
      amLoadSettings();
    },
  });
}

async function amRenderSystem(out) {
  const { settings } = await amApi('GET', '/api/admin/settings');
  const form = amEl('form', { className: 'am-settings-form' });
  settings.forEach(item => {
    let input;
    if (item.kind === 'switch') {
      input = amEl('input', { type: 'checkbox', name: item.key, checked: item.value === 'on' });
      form.append(amEl('label', { className: 'am-switch-row' }, [input, amEl('span', { textContent: item.label })]));
      return;
    }
    input = amEl('input', { name: item.key, value: item.value, type: item.kind === 'number' ? 'number' : 'text' });
    if (item.kind === 'number') { input.min = item.min; input.max = item.max; } else if (item.max) input.maxLength = item.max;
    form.append(amEl('label', { className: 'na-field' }, [
      document.createTextNode(item.label), input,
      item.updatedBy ? amEl('small', { className: 'na-field-hint', textContent: `Changed by ${item.updatedBy} · ${amWhen(item.updatedAt)}` }) : null,
    ]));
  });
  const error = amEl('p', { className: 'na-form-error', role: 'alert' });
  form.append(error, amEl('div', { className: 'na-form-actions' }, [
    amEl('button', { type: 'submit', className: 'admin-button admin-button-primary', textContent: 'Save settings' }),
  ]));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const values = {};
    settings.forEach(item => {
      const input = form.elements[item.key];
      values[item.key] = item.kind === 'switch' ? input.checked : input.value;
    });
    error.textContent = '';
    try {
      const data = await amApi('PATCH', '/api/admin/settings', values);
      amToast(data.changed.length ? 'Settings saved.' : 'No changes to save.');
      amLoadSettings();
    } catch (problem) {
      error.textContent = problem.message;
    }
  });
  out.replaceChildren(amEl('section', { className: 'admin-card' }, [
    amEl('header', { className: 'admin-card-heading' }, [amEl('div', {}, [
      amEl('h2', { textContent: 'System settings' }),
      amEl('p', { textContent: 'The facility name, hotline and clinic hours show on every mother’s dashboard.' }),
    ])]),
    form,
  ]));
}

// ── Activity log ──────────────────────────────────────────────────────────────

async function amLoadActivity() {
  const stream = document.getElementById('auditEventStream');
  if (!stream) return;
  const params = new URLSearchParams({ limit: '400' });
  [['q', 'amActivitySearch'], ['user', 'amActivityUser'], ['from', 'amActivityFrom'], ['to', 'amActivityTo']].forEach(([key, id]) => {
    const value = document.getElementById(id)?.value;
    if (value) params.set(key, value);
  });
  stream.replaceChildren(amEmpty('Loading…'));
  amLookups().then(amFillPeople).catch(() => {});
  let data;
  try {
    data = await amApi('GET', '/api/admin/activity?' + params);
  } catch (error) {
    stream.replaceChildren(amEmpty(error.message));
    return;
  }
  const categoryLabels = { signins: 'SIGN-IN', accounts: 'ACCOUNTS', records: 'RECORDS', settings: 'SETTINGS', reports: 'REPORTS' };
  stream.replaceChildren(...(data.events.length ? data.events.map(event => {
    const article = amEl('article', { className: 'audit-event' + (/failed|suspended/.test(event.action) ? ' am-event-warn' : '') });
    article.dataset.category = event.category;
    article.append(
      amEl('span', { className: 'audit-timeline-marker' }),
      amEl('div', {}, [
        amEl('h3', {}, [document.createTextNode(amActionLabel(event.action) + ' '), amEl('span', { className: 'audit-category', textContent: categoryLabels[event.category] || event.category.toUpperCase() })]),
        amEl('p', { textContent: [event.user_email, event.role !== 'none' ? amRoleLabel(event.role) : '', event.detail].filter(Boolean).join(' · ') }),
        amEl('time', { textContent: amWhen(event.at) }),
      ]),
    );
    return article;
  }) : [amEmpty('No activity matches.')]));
  const active = document.querySelector('[data-audit-filter].active');
  if (typeof setAuditFilter === 'function' && active) setAuditFilter(active.dataset.auditFilter, active);
  const s = data.summary;
  const rows = [
    ['Sign-ins', s.signIns], ['Record views', s.recordViews], ['Account changes', s.accountChanges],
    ['Settings changes', s.settingsChanges], ['Reports viewed', s.exports], ['Failed sign-in attempts', s.failedSignIns],
  ];
  const largest = Math.max(...rows.map(row => row[1]), 1);
  const summary = document.getElementById('amAccessSummary');
  summary?.replaceChildren(...rows.map(([label, value]) => amEl('div', { className: 'access-summary-item' }, [
    amEl('div', {}, [amEl('span', { textContent: label }), amEl('strong', { textContent: value })]),
    amEl('div', { className: 'access-bar', role: 'progressbar', ariaLabel: label, ariaValueMin: '0', ariaValueMax: String(largest), ariaValueNow: String(value) }, [
      amEl('span', { style: `width:${Math.round((value / largest) * 100)}%` }),
    ]),
  ])));
  const heading = summary?.closest('.access-summary-card')?.querySelector('.admin-card-heading p');
  if (heading) heading.textContent = `Last ${s.days} days`;
}

function amFillPeople() {
  const select = document.getElementById('amActivityUser');
  if (!select || select.options.length > 1 || !am.accounts) return;
  am.accounts.slice().sort((a, b) => a.name.localeCompare(b.name)).forEach(a => {
    select.append(amEl('option', { value: a.email, textContent: `${a.name} · ${amRoleLabel(a.role)}` }));
  });
}

// ── The administrator's bell: alerts and contact-form messages ────────────────

async function amRefreshBell() {
  const dot = document.getElementById('adminMessageCount');
  if (!dot) return;
  let unread = 0;
  try {
    unread += (await amApi('GET', '/api/notifications')).unread;
  } catch (error) { /* signed out */ }
  try {
    if (typeof naFetchContactMessages === 'function') {
      const messages = await naFetchContactMessages();
      const seen = (typeof naLoad === 'function' && naLoad().adminSeenMessage) || 0;
      unread += messages.filter(message => message.id > seen).length;
    }
  } catch (error) { /* not allowed or offline */ }
  dot.textContent = unread;
  dot.hidden = unread === 0;
}

async function toggleAdminBell(button) {
  const existing = document.querySelector('.na-notify-panel');
  if (existing) {
    const same = existing._button === button;
    existing.remove();
    if (same) return;
  }
  const panel = amEl('div', { className: 'na-notify-panel am-bell-panel', role: 'dialog', ariaLabel: 'Notifications and messages' });
  panel._button = button;
  const alerts = amEl('div', {}, [amEl('p', { className: 'na-notify-empty', textContent: 'Loading…' })]);
  const messages = amEl('div', {}, [amEl('p', { className: 'na-notify-empty', textContent: 'Loading…' })]);
  panel.append(
    amEl('div', { className: 'na-notify-head' }, [amEl('strong', { textContent: 'Alerts' })]), alerts,
    amEl('div', { className: 'na-notify-head' }, [amEl('strong', { textContent: 'Contact form messages' })]), messages,
  );
  const rect = button.getBoundingClientRect();
  panel.style.top = (rect.bottom + window.scrollY + 8) + 'px';
  panel.style.right = Math.max(12, document.documentElement.clientWidth - rect.right) + 'px';
  document.body.append(panel);
  try {
    const data = await amApi('GET', '/api/notifications');
    alerts.replaceChildren(...(data.notifications.length ? data.notifications.slice(0, 15).map(item => {
      const row = amEl('div', { className: 'na-notify-item' + (item.read ? '' : ' is-unread') }, [
        amEl('strong', { textContent: item.title }),
        item.body ? amEl('p', { textContent: item.body }) : null,
        amEl('small', { textContent: amWhen(item.createdAt) }),
      ]);
      if (item.patientId) {
        row.classList.add('am-clickable');
        row.tabIndex = 0;
        row.addEventListener('click', () => { panel.remove(); amOpenMother(item.patientId); });
      }
      return row;
    }) : [amEl('p', { className: 'na-notify-empty', textContent: 'No alerts.' })]));
    if (data.unread) await amApi('POST', '/api/notifications/read', {});
  } catch (error) {
    alerts.replaceChildren(amEl('p', { className: 'na-notify-empty', textContent: error.message }));
  }
  try {
    const list = typeof naFetchContactMessages === 'function' ? await naFetchContactMessages() : [];
    const seen = (typeof naLoad === 'function' && naLoad().adminSeenMessage) || 0;
    messages.replaceChildren(...(list.length ? list.slice(0, 15).map(message => amEl('div', { className: 'na-notify-item' + (message.id > seen ? ' is-unread' : '') }, [
      amEl('strong', { textContent: message.name }),
      amEl('p', { textContent: message.body }),
      amEl('small', { textContent: [message.email, message.phone, message.created_at].filter(Boolean).join(' · ') }),
    ])) : [amEl('p', { className: 'na-notify-empty', textContent: 'No messages yet.' })]));
    if (list.length && typeof naSave === 'function') naSave({ adminSeenMessage: list[0].id });
  } catch (error) {
    messages.replaceChildren(amEl('p', { className: 'na-notify-empty', textContent: error.message }));
  }
  amRefreshBell();
}

Object.assign(window, {
  startAdminWorkspace, startAdminHeader, amLoadOverviewCare, amLoadMothers, amRenderMothers, amSetMotherFilter, amOpenMother, amEditMother,
  amRegisterMother, amSchedTab, amLoadSchedules, amLoadAppointments, amNewAppointment, amEditSession, amLoadSessions,
  amLoadHighRisk, amLoadReport, amPrintReport, amDownloadReport, amSettingsTab, amLoadSettings, amLoadActivity,
  toggleAdminBell, amRefreshBell, amEditAccount,
});
