"""Sign in with Google.

The browser opens Google's sign-in window (Google Identity Services) and gets back an access token.
It sends that token here, and the server asks Google two things before trusting it:
  1. Was this token made for NURTURA? (its audience must be our client ID, so a token from another
     website can't be reused to get into this one)
  2. Which verified email does it belong to?
Only then is the person signed in to the account with that email.

Google sign-in is off until a client ID is set, in the GOOGLE_CLIENT_ID environment variable or in
data/google-client-id.txt. The client ID is not a secret: it is meant to be visible in the page.
"""
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

CLIENT_ID_FILE = Path(__file__).resolve().parent.parent / "data" / "google-client-id.txt"
TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo"
USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo"
CLIENT_ID_RE = re.compile(r"^[0-9]+-[A-Za-z0-9_]+\.apps\.googleusercontent\.com$")
TIMEOUT_SECONDS = 6


class GoogleSignInError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def client_id():
    """The Google client ID, or "" when Google sign-in is not set up."""
    value = os.environ.get("GOOGLE_CLIENT_ID", "").strip()
    if not value and CLIENT_ID_FILE.exists():
        for line in CLIENT_ID_FILE.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                value = line
                break
    return value if CLIENT_ID_RE.fullmatch(value) else ""


def _get_json(url, headers=None):
    request = urllib.request.Request(url, headers=headers or {})
    with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
        return json.loads(response.read().decode("utf-8"))


def verify_access_token(token):
    """Returns {"email", "name"} for a Google token made for this app, or raises GoogleSignInError."""
    expected = client_id()
    if not expected:
        raise GoogleSignInError(503, "Google sign-in isn't switched on for this clinic yet. "
                                     "Please use your email and password.")
    token = str(token or "").strip()
    if not token or len(token) > 4096:
        raise GoogleSignInError(400, "Google didn't send a sign-in. Please try again.")
    try:
        info = _get_json(TOKENINFO_URL + "?" + urllib.parse.urlencode({"access_token": token}))
    except urllib.error.HTTPError:
        raise GoogleSignInError(401, "Google couldn't confirm this sign-in. Please try again.")
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        raise GoogleSignInError(502, "Couldn't reach Google. Check the internet connection and try again.")

    if expected not in (info.get("aud"), info.get("azp")):
        raise GoogleSignInError(401, "This Google sign-in wasn't made for NURTURA. Please try again.")
    try:
        seconds_left = int(info.get("expires_in") or 0)
    except (TypeError, ValueError):
        seconds_left = 0
    if seconds_left <= 0:
        raise GoogleSignInError(401, "This Google sign-in has expired. Please try again.")
    email = str(info.get("email") or "").strip().lower()
    if not email or str(info.get("email_verified")).lower() != "true":
        raise GoogleSignInError(401, "Your Google account's email isn't verified, so it can't be used here.")

    # The name is a nice-to-have: if Google doesn't answer, she can type it on the sign-up form.
    name = ""
    try:
        profile = _get_json(USERINFO_URL, {"Authorization": f"Bearer {token}"})
        if str(profile.get("email") or "").strip().lower() == email:
            name = str(profile.get("name") or "").strip()[:100]
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        pass
    return {"email": email, "name": name}
