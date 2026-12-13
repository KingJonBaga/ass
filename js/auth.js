/**
 * auth.js
 * Login form handling, role detection, identity application, and password toggle.
 */

const knownEmailRoles = {
  'maria.santos@example.com': 'patient',
  'nina.flores@example.com':  'patient',
  'a.rahman@mhms.example':    'provider',
  'e.reyes@mhms.example':     'provider',
  'l.park@mhms.example':      'nurse',
  'd.cruz@mhms.example':      'caretaker',
  'admin@example.com':        'admin',
  // Starting accounts (Phase 1)
  'bhw@example.com':          'bhw',
  'midwife@example.com':      'midwife',
  'physician@example.com':    'physician',
  'rhu@example.com':          'rhu_admin',
  'sysadmin@example.com':     'sysadmin',
  'mother@example.com':       'mother',
};

function setLoginRole(role) {
  document.getElementById('loginRole').value = role;
  const badge = document.getElementById('loginRoleBadge');
  const roleDetails = {
    // Legacy roles
    patient:   { icon: 'fa-regular fa-heart',          label: 'PATIENT SPACE' },
    provider:  { icon: 'fa-solid fa-user-doctor',       label: 'CARE TEAM SPACE' },
    nurse:     { icon: 'fa-solid fa-user-nurse',        label: 'NURSE SPACE' },
    caretaker: { icon: 'fa-solid fa-hand-holding-heart',label: 'CARETAKER SPACE' },
    admin:     { icon: 'fa-solid fa-user-shield',       label: 'ADMINISTRATOR SPACE' },
    // BHW-RHU roles
    mother:    { icon: 'fa-regular fa-heart',           label: 'MOTHER SPACE' },
    bhw:       { icon: 'fa-solid fa-house-medical',     label: 'BHW SPACE' },
    midwife:   { icon: 'fa-solid fa-user-nurse',        label: 'MIDWIFE SPACE' },
    physician: { icon: 'fa-solid fa-user-doctor',       label: 'PHYSICIAN SPACE' },
    rhu_admin: { icon: 'fa-solid fa-hospital',          label: 'RHU ADMIN SPACE' },
    sysadmin:  { icon: 'fa-solid fa-user-shield',       label: 'SYSTEM ADMIN SPACE' },
  };
  const selected = roleDetails[role] || roleDetails['patient'];
  badge.innerHTML = '<i class="' + selected.icon + '"></i> ' + selected.label;
  document.querySelectorAll('[data-login-role]').forEach(link => {
    const isSelected = link.dataset.loginRole === role;
    link.classList.toggle('selected', isSelected);
  });
  const patientLoginLink = document.querySelector('.patient-login-link');
  if (patientLoginLink) patientLoginLink.hidden = (role === 'patient' || role === 'mother');
}

function syncLoginRoleFromEmail() {
  const role = knownEmailRoles[document.getElementById('email').value.trim().toLowerCase()];
  if (role) {
    if (role !== 'patient') {
      clearPatientCredentials();
    }
    setLoginRole(role);
  }
}

function clearPatientCredentials() {
  const email = document.getElementById('email');
  const password = document.getElementById('password');
  if (email.value.trim().toLowerCase() === 'maria.santos@example.com') {
    email.value = '';
    password.value = '';
  }
  email.classList.remove('error');
  password.classList.remove('error');
  document.getElementById('emailError').textContent = '';
  document.getElementById('pwError').textContent = '';
}

function handleLogin(e) {
  e.preventDefault();
  const email = document.getElementById('email');
  const pw = document.getElementById('password');
  const eErr = document.getElementById('emailError');
  const pErr = document.getElementById('pwError');
  let ok = true;

  eErr.textContent = ''; pw && (pErr.textContent = '');
  email.classList.remove('error'); pw.classList.remove('error');

  if (!email.value.trim()) {
    eErr.textContent = 'Please enter your email address.';
    email.classList.add('error'); ok = false;
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())) {
    eErr.textContent = 'Please enter a valid email address.';
    email.classList.add('error'); ok = false;
  }
  if (!pw.value) {
    pErr.textContent = 'Please enter your password.';
    pw.classList.add('error'); ok = false;
  } else if (pw.value.length < 6) {
    pErr.textContent = 'Password must be at least 6 characters.';
    pw.classList.add('error'); ok = false;
  }
  if (!ok) return;

  const btn = document.getElementById('submitBtn');
  const resetButton = () => {
    btn.innerHTML = "Login <i class='fa-solid fa-arrow-right'></i>";
    btn.disabled = false;
  };
  btn.innerHTML = 'Signing you in… <i class="fa-solid fa-spinner fa-spin"></i>';
  btn.disabled = true;

  signInWithDatabase(email.value.trim(), pw.value).then(result => {
    resetButton();
    if (result.error) {
      eErr.textContent = result.message;
      return;
    }
    if (!result.user) {
      pErr.textContent = result.message;
      pw.classList.add('error');
      return;
    }
    const problem = enterWorkspace(result.user);
    if (problem) eErr.textContent = problem;
  });
}

// Opens the right workspace for a signed-in user (password or Google sign-in).
// Returns '' when done, or a message when the account has no workspace.
function enterWorkspace(user) {
  // The role comes from the database, not from the role chooser.
  const loginRole = user.role;
  setLoginRole(loginRole);
  const destination = {
    // Legacy roles
    patient:   'dashboard',
    provider:  'provider',
    nurse:     'provider',
    caretaker: 'caretaker',
    admin:     'admin',
    // BHW-RHU roles
    mother:    'dashboard',
    bhw:       'bhw',
    midwife:   'provider',
    physician: 'provider',
    rhu_admin: 'admin',
    sysadmin:  'admin',
  };
  const page = destination[loginRole];
  if (!page) return 'No workspace is configured for this account.';
  applyStaffIdentity(loginRole);
  // Initialise the offline encryption key from the session token (design.md §5).
  if (window.nurturaOfflineStore && window.caapSession) {
    window.nurturaOfflineStore.initKey(window.caapSession.getToken()).catch(() => {});
  }
  // Load live dashboard counts (task 9.1).
  if (loginRole === 'bhw') {
    // Defer slightly so the page is painted first.
    setTimeout(function () {
      if (typeof loadBhwWorkspace === 'function') loadBhwWorkspace();
    }, 50);
  } else if (page === 'provider') {
    // Doctor or midwife: their own name, their own overview, and new bookings from mothers.
    if (typeof startCareTeam === 'function') startCareTeam(user);
  } else if (loginRole === 'mother' || loginRole === 'patient') {
    // Her own profile, readings, ticks, visit changes and documents come from the database.
    if (typeof loadPatientRecord === 'function') loadPatientRecord(user);
  } else if (loginRole === 'rhu_admin') {
    setTimeout(function () {
      if (typeof injectRhuStats === 'function') injectRhuStats();
    }, 50);
  }
  showPage(page);
  // Administrator: name on the header, the alerts bell, and the maternal health overview (js/admin-manage.js).
  if (page === 'admin' && typeof startAdminWorkspace === 'function') startAdminWorkspace(user);
  // Notifications, shared patient records and each role's dashboard cards (js/care-module.js).
  if (typeof startCareModule === 'function' && ['physician', 'provider', 'nurse', 'midwife', 'bhw', 'mother', 'patient'].includes(loginRole)) {
    setTimeout(function () { startCareModule(user); }, 80);
  }
  return '';
}

// Ends the session on the server and returns to the sign-in page.
async function signOut() {
  // Clear offline outbox and wipe the in-memory encryption key (design.md §5).
  if (window.nurturaOfflineStore) {
    try { await window.nurturaOfflineStore.clearStore(); } catch (_) {}
  }
  try {
    if (window.caapSession.getToken()) await fetch('/api/session', { method: 'DELETE' });
  } catch (error) {
    // Server unreachable: still clear the token in this tab.
  }
  window.caapSession.setToken('');
  // Drop any #section from the address so the reload opens the top of the sign-in page.
  history.replaceState(null, '', window.location.pathname + window.location.search);
  window.scrollTo(0, 0);
  // Reload so no patient or caretaker data stays in memory after signing out.
  window.location.reload();
}

// Step 1 of password reset: asks the server for a code (it is written to the server terminal).
async function handleResetRequest(e) {
  e.preventDefault();
  const email = document.getElementById('resetEmail');
  const error = document.getElementById('resetEmailError');
  error.textContent = '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())) {
    error.textContent = 'Please enter a valid email address.';
    return;
  }
  try {
    const response = await fetch('/api/password-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email.value.trim() })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Could not send a code.');
    document.getElementById('resetStepCode').hidden = false;
    document.getElementById('resetCodeInfo').textContent = data.message;
    document.getElementById('resetCode').focus();
  } catch (err) {
    error.textContent = err.message || "Can't reach the server.";
  }
}

// Step 2 of password reset: the code plus a new password.
async function handleResetConfirm(e) {
  e.preventDefault();
  const code = document.getElementById('resetCode');
  const password = document.getElementById('resetNewPassword');
  const confirm = document.getElementById('resetConfirmPassword');
  const error = document.getElementById('resetConfirmError');
  error.textContent = '';
  if (password.value.length < 8) {
    error.textContent = 'Password must be at least 8 characters.';
    return;
  }
  if (password.value !== confirm.value) {
    error.textContent = 'The passwords do not match.';
    return;
  }
  try {
    const response = await fetch('/api/password-reset/confirm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code.value, password: password.value })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Could not reset your password.');
    document.getElementById('resetForm').reset();
    document.getElementById('resetStepCode').hidden = true;
    document.getElementById('resetCodeInfo').textContent = '';
    showPage('login');
    showToast('Password changed. Sign in with your new password.');
  } catch (err) {
    error.textContent = err.message || "Can't reach the server.";
  }
}

// Creates a patient account in the database, then sends the user to the sign-in form.
// ── Sign-up (two steps: her account, then about her) ───────────────────────

const REGISTER_STEP_FIELDS = { 1: ['name', 'email', 'password', 'confirm'], 2: ['phone', 'address', 'dob', 'due'] };

function _registerFields() {
  return {
    name: document.getElementById('registerName'),
    email: document.getElementById('registerEmail'),
    phone: document.getElementById('registerPhone'),
    dob: document.getElementById('registerDob'),
    due: document.getElementById('registerDue'),
    address: document.getElementById('registerAddress'),
    password: document.getElementById('registerPassword'),
    confirm: document.getElementById('registerConfirm')
  };
}

function _registerErrorBox(key) {
  return document.getElementById('register' + key[0].toUpperCase() + key.slice(1) + 'Error');
}

// Set while she is signing up with Google: then there is no password to choose, and the
// email is the one Google confirmed.
let registerGoogleToken = '';

function _registerStepFields(step) {
  if (step === 1 && registerGoogleToken) return ['name'];
  return REGISTER_STEP_FIELDS[step];
}

// Google sign-in found no account for her email (js/google-signin.js): finish sign-up here.
function registerStartWithGoogle(token, profile) {
  const form = document.getElementById('registerForm');
  form.reset();
  Object.keys(_registerFields()).forEach(key => {
    _registerFields()[key].classList.remove('error');
    _registerErrorBox(key).textContent = '';
  });
  registerGoogleToken = token;
  document.getElementById('registerFormError').textContent = '';
  form.classList.add('is-google');
  document.getElementById('registerName').value = profile.name || '';
  const email = document.getElementById('registerEmail');
  email.value = profile.email;
  email.readOnly = true;
  document.getElementById('registerGoogleEmail').textContent = profile.email;
  document.getElementById('registerGoogleNote').hidden = false;
  showPage('register');
  registerShowStep(profile.name ? 2 : 1);
  document.getElementById(profile.name ? 'registerPhone' : 'registerName').focus();
}

function registerLeaveGoogle() {
  registerGoogleToken = '';
  const form = document.getElementById('registerForm');
  form.classList.remove('is-google');
  const email = document.getElementById('registerEmail');
  email.readOnly = false;
  email.value = '';
  document.getElementById('registerGoogleNote').hidden = true;
  document.getElementById('registerFormError').textContent = '';
  registerShowStep(1);
}

function _registerStepOf(key) {
  return REGISTER_STEP_FIELDS[1].includes(key) ? 1 : 2;
}

// Clears and re-checks the given fields. Returns true when they are all fine.
function _registerCheck(keys) {
  const fields = _registerFields();
  const problems = {};
  const v = key => fields[key].value;
  if (!v('name').trim()) problems.name = 'Please enter your full name.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v('email').trim())) problems.email = 'Please enter a valid email address.';
  if (!/^\+?[0-9 ()\-]{7,20}$/.test(v('phone').trim())) problems.phone = 'Please enter a valid mobile number.';
  const today = new Date();
  const born = v('dob') ? new Date(v('dob') + 'T00:00') : null;
  const age = born ? (today - born) / (365.25 * 24 * 3600 * 1000) : 0;
  if (!born) problems.dob = 'Please enter your date of birth.';
  else if (age < 10 || age > 60) problems.dob = 'Please check your date of birth.';
  if (v('due')) {
    const weeksAway = (new Date(v('due') + 'T00:00') - today) / (7 * 24 * 3600 * 1000);
    if (weeksAway < -8 || weeksAway > 42) problems.due = 'Please check your expected due date.';
  }
  if (v('address').trim().length < 3) problems.address = 'Please enter your home address.';
  if (v('password').length < 8) problems.password = 'Password must be at least 8 characters.';
  if (v('confirm') !== v('password')) problems.confirm = 'The passwords do not match.';

  let ok = true;
  keys.forEach(key => {
    fields[key].classList.toggle('error', Boolean(problems[key]));
    _registerErrorBox(key).textContent = problems[key] || '';
    if (problems[key]) ok = false;
  });
  const first = keys.find(key => problems[key]);
  if (first) {
    registerShowStep(_registerStepOf(first));
    fields[first].focus();
  }
  return ok;
}

function _registerFail(key, message) {
  const field = _registerFields()[key];
  field.classList.add('error');
  _registerErrorBox(key).textContent = message;
  registerShowStep(_registerStepOf(key));
  field.focus();
}

function registerShowStep(step) {
  const form = document.getElementById('registerForm');
  if (!form) return;
  form.dataset.step = String(step);
  form.querySelectorAll('.reg-step').forEach(set => { set.hidden = set.dataset.step !== String(step); });
  document.querySelectorAll('#page-register .reg-progress li').forEach(item => {
    const n = Number(item.dataset.step);
    item.classList.toggle('is-active', n === step);
    item.classList.toggle('is-done', n < step);
  });
  const count = document.getElementById('registerStepCount');
  if (count) count.textContent = `Step ${step} of 2`;
}

function registerNextStep() {
  if (!_registerCheck(_registerStepFields(1))) return;
  registerShowStep(2);
  document.getElementById('registerPhone').focus();
}

function toggleRegisterPw(button) {
  const show = document.getElementById('registerPassword').type === 'password';
  ['registerPassword', 'registerConfirm'].forEach(id => { document.getElementById(id).type = show ? 'text' : 'password'; });
  button.querySelector('i').className = show ? 'fa-regular fa-eye-slash' : 'fa-regular fa-eye';
  button.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
}

// The week strip on the sign-up photo shows the real current week.
function renderRegisterWeek() {
  const box = document.getElementById('registerWeek');
  if (!box) return;
  const today = new Date();
  const start = new Date(today);
  start.setDate(today.getDate() - today.getDay());
  const head = document.createElement('div');
  head.className = 'reg-week-head';
  head.innerHTML = '<strong>This week</strong><span><i class="fa-solid fa-circle"></i> Check-up</span>';
  const days = Array.from({ length: 7 }, (_, i) => {
    const day = new Date(start);
    day.setDate(start.getDate() + i);
    const cell = document.createElement('span');
    cell.className = 'reg-day';
    if (day.toDateString() === today.toDateString()) cell.classList.add('is-today');
    if (i === (today.getDay() + 2) % 7) cell.classList.add('has-visit');
    const name = document.createElement('small');
    name.textContent = day.toLocaleDateString('en', { weekday: 'short' }).slice(0, 2);
    const date = document.createElement('b');
    date.textContent = day.getDate();
    cell.append(name, date);
    return cell;
  });
  box.replaceChildren(head, ...days);
}
document.addEventListener('DOMContentLoaded', renderRegisterWeek);
if (document.readyState !== 'loading') renderRegisterWeek();

async function handleRegister(e) {
  e.preventDefault();
  // Enter on the first step moves on instead of sending a half-filled form.
  if (document.getElementById('registerForm').dataset.step !== '2') {
    registerNextStep();
    return;
  }
  document.getElementById('registerFormError').textContent = '';
  if (!_registerCheck([..._registerStepFields(1), ..._registerStepFields(2)])) return;
  const fields = _registerFields();
  const withGoogle = Boolean(registerGoogleToken);
  const details = {
    name: fields.name.value,
    phone: fields.phone.value.trim(),
    dateOfBirth: fields.dob.value,
    dueDate: fields.due.value,
    address: fields.address.value.trim()
  };

  const button = document.getElementById('registerBtn');
  button.disabled = true;
  try {
    const response = await fetch('/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(withGoogle
        ? { ...details, googleAccessToken: registerGoogleToken }
        : { ...details, email: fields.email.value, password: fields.password.value })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data.error || 'Could not create your account.';
      // Google couldn't confirm the sign-in (it expires after an hour, or the internet is down)
      if (withGoogle && [401, 502, 503].includes(response.status)) {
        document.getElementById('registerFormError').textContent =
          message + ' Sign in with Google again, or choose "Use email instead" above.';
        return;
      }
      const field = response.status === 409 ? 'email'
        : /phone|mobile/i.test(message) ? 'phone'
        : /birth/i.test(message) ? 'dob'
        : /due date/i.test(message) ? 'due'
        : /address/i.test(message) ? 'address'
        : /password/i.test(message) ? 'password'
        : /email/i.test(message) ? 'email' : 'name';
      _registerFail(field, message);
      return;
    }
    document.getElementById('registerForm').reset();
    if (withGoogle) {
      // Signed up with Google: she is signed in straight away.
      registerLeaveGoogle();
      window.caapSession.setToken(data.token);
      enterWorkspace(data.user);
      showToast('Welcome to NURTURA! Your account is ready.');
      return;
    }
    document.getElementById('email').value = data.user.email;
    document.getElementById('password').value = '';
    registerShowStep(1);
    showPage('login');
    showToast('Account created. Sign in with your new password.');
  } catch (error) {
    document.getElementById('registerFormError').textContent =
      "Can't reach the server. Double-click start.bat, then open http://localhost:3000.";
  } finally {
    button.disabled = false;
  }
}

// Checks the email and password against the database (server/users.js).
async function signInWithDatabase(email, password) {
  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok) {
      window.caapSession.setToken(data.token);
      return { user: data.user };
    }
    return { message: data.error || 'Email or password is incorrect.' };
  } catch (error) {
    return { error: true, message: "Can't reach the server. Double-click start.bat, then open http://localhost:3000." };
  }
}

function applyStaffIdentity(role) {
  const identities = {
    // Legacy
    provider:  { initials: 'AO', name: 'Dr. Adaeze Okafor', meta: 'Obstetrician · Care team lead', badge: 'CARE TEAM', greeting: 'Good morning, Okafor.' },
    nurse:     { initials: 'NL', name: 'Nurse Lena Park',   meta: 'Nurse · Care team',              badge: 'NURSE',     greeting: 'Good morning, Lena.' },
    // BHW-RHU
    bhw:       { initials: 'BH', name: 'BHW Worker',        meta: 'Barangay Health Worker',          badge: 'BHW',       greeting: 'Good morning.' },
    midwife:   { initials: 'MW', name: 'Midwife',           meta: 'Midwife · RHU',                   badge: 'MIDWIFE',   greeting: 'Good morning.' },
    physician: { initials: 'MD', name: 'Physician',         meta: 'Physician · RHU',                 badge: 'PHYSICIAN', greeting: 'Good morning.' },
    rhu_admin: { initials: 'RA', name: 'RHU Administrator', meta: 'RHU Admin',                       badge: 'RHU ADMIN', greeting: 'Good morning.' },
    sysadmin:  { initials: 'SA', name: 'System Admin',      meta: 'System Administrator',            badge: 'SYS ADMIN', greeting: 'Good morning.' },
  };
  const id = identities[role];
  if (!id) return;
  const avatar  = document.getElementById('providerAvatar');
  const nameEl  = document.getElementById('providerName');
  const metaEl  = document.getElementById('providerMeta');
  const badge   = document.getElementById('providerSpaceBadge');
  const greeting= document.getElementById('providerGreeting');
  if (avatar)   avatar.textContent   = id.initials;
  if (nameEl)   nameEl.textContent   = id.name;
  if (metaEl)   metaEl.textContent   = id.meta;
  if (badge)    badge.textContent    = id.badge;
  if (greeting) greeting.textContent = id.greeting;
}

function togglePw() {
  const pw = document.getElementById('password');
  const icon = document.getElementById('pwIcon');
  const show = pw.type === 'password';
  pw.type = show ? 'text' : 'password';
  icon.className = show ? 'fa-regular fa-eye-slash' : 'fa-regular fa-eye';
}
