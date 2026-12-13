// "Continue with Google" on the sign-in and sign-up pages (server/google_auth.py).
// Google's sign-in window gives the page an access token. The server checks it with Google, then
// either signs in the account with that email or tells the page to open sign-up with her Google
// name and email filled in. Until a client ID is set on the server, the buttons say Google
// sign-in isn't switched on.

const nurturaGoogle = { enabled: false, clientId: '', tokenClient: null, source: 'login' };

function _googleMessage(source, message) {
  const box = document.getElementById(source === 'register' ? 'registerGoogleError' : 'loginGoogleError');
  if (box) box.textContent = message || '';
}

// Asks the server whether Google sign-in is on and, if it is, loads Google's sign-in library
// ahead of time: the window must open straight from the click, or the browser blocks it.
async function setupGoogleSignIn() {
  try {
    const response = await fetch('/api/auth/google');
    const data = await response.json();
    nurturaGoogle.enabled = Boolean(data.enabled);
    nurturaGoogle.clientId = data.clientId || '';
  } catch (error) {
    return;
  }
  if (!nurturaGoogle.enabled) return;
  const script = document.createElement('script');
  script.src = 'https://accounts.google.com/gsi/client';
  script.async = true;
  script.onload = () => {
    nurturaGoogle.tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: nurturaGoogle.clientId,
      scope: 'openid email profile',
      prompt: 'select_account',
      callback: _googleGotToken,
      error_callback: problem => {
        if (problem && problem.type === 'popup_closed') return;
        _googleMessage(nurturaGoogle.source, problem && problem.type === 'popup_failed_to_open'
          ? 'Your browser blocked the Google window. Allow pop-ups for this site and try again.'
          : "Google sign-in didn't finish. Please try again.");
      }
    });
  };
  script.onerror = () => { nurturaGoogle.enabled = false; nurturaGoogle.offline = true; };
  document.head.appendChild(script);
}

function googleSignIn(source) {
  nurturaGoogle.source = source;
  _googleMessage(source, '');
  if (nurturaGoogle.offline) {
    _googleMessage(source, "Couldn't reach Google. Check the internet connection, or use your email and password.");
    return;
  }
  if (!nurturaGoogle.enabled) {
    _googleMessage(source, "Google sign-in isn't switched on for this clinic yet. Please use your email and password.");
    return;
  }
  if (!nurturaGoogle.tokenClient) {
    _googleMessage(source, 'Google sign-in is still loading. Please try again in a moment.');
    return;
  }
  nurturaGoogle.tokenClient.requestAccessToken();
}

async function _googleGotToken(reply) {
  const source = nurturaGoogle.source;
  if (!reply || reply.error || !reply.access_token) {
    _googleMessage(source, "Google sign-in didn't finish. Please try again.");
    return;
  }
  let data = {};
  let ok = false;
  try {
    const response = await fetch('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken: reply.access_token })
    });
    data = await response.json().catch(() => ({}));
    ok = response.ok;
  } catch (error) {
    _googleMessage(source, "Can't reach the server. Double-click start.bat, then open http://localhost:3000.");
    return;
  }
  if (!ok) {
    _googleMessage(source, data.error || "Google sign-in didn't work. Please try again.");
    return;
  }
  if (data.needsRegistration) {
    registerStartWithGoogle(reply.access_token, data);
    return;
  }
  window.caapSession.setToken(data.token);
  const problem = enterWorkspace(data.user);
  if (problem) _googleMessage(source, problem);
  else if (source === 'register') showToast('You already have an account, so you are now signed in.');
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setupGoogleSignIn);
else setupGoogleSignIn();
