"""Sign in with Google: the server only trusts a token Google confirms was made for this app,
signs in the account with that verified email, and sends new people to sign-up."""
import sys
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))
sys.path.insert(0, str(ROOT / "tests"))

import google_auth  # noqa: E402
from app import create_app  # noqa: E402
from db import open_database  # noqa: E402
from test_api import Client, STAFF_PASSWORD  # noqa: E402

CLIENT_ID = "1234567890-abc123def.apps.googleusercontent.com"
DETAILS = {"name": "Joy Mercado", "phone": "0918 765 4321", "dateOfBirth": "1999-03-14",
           "address": "Purok 4, San Roque"}


def google_says(email="joy.mercado@gmail.com", name="Joy Mercado"):
    """Stands in for Google: any token belongs to this verified email."""
    return mock.patch.object(google_auth, "verify_access_token", return_value={"email": email, "name": name})


class GoogleSignInRouteTests(unittest.TestCase):
    def setUp(self):
        self.db = open_database(":memory:", shared_password=STAFF_PASSWORD)
        self.client = Client(create_app(self.db, log=lambda *args: None), [])

    def tearDown(self):
        self.db.close()

    def post(self, path, body):
        return self.client.request("POST", path, body=body)

    def test_the_page_learns_whether_google_is_switched_on(self):
        with mock.patch.object(google_auth, "client_id", return_value=""):
            self.assertEqual(self.client.request("GET", "/api/auth/google").data, {"enabled": False, "clientId": ""})
        with mock.patch.object(google_auth, "client_id", return_value=CLIENT_ID):
            self.assertEqual(self.client.request("GET", "/api/auth/google").data, {"enabled": True, "clientId": CLIENT_ID})

    def test_without_a_client_id_google_sign_in_is_refused(self):
        with mock.patch.object(google_auth, "client_id", return_value=""):
            res = self.post("/api/auth/google", {"accessToken": "anything"})
        self.assertEqual(res.status, 503)
        self.assertIn("isn't switched on", res.data["error"])

    def test_an_existing_account_signs_in_with_google(self):
        with google_says(email="a.okafor@rhu.example"):
            res = self.post("/api/auth/google", {"accessToken": "token"})
        self.assertEqual(res.status, 200, res.data)
        self.assertEqual(res.data["user"]["role"], "physician")
        me = self.client.request("GET", "/api/me", token=res.data["token"])
        self.assertEqual(me.data["user"]["email"], "a.okafor@rhu.example")

    def test_a_new_person_is_sent_to_sign_up_and_no_account_is_made_yet(self):
        with google_says():
            res = self.post("/api/auth/google", {"accessToken": "token"})
        self.assertEqual(res.data, {"needsRegistration": True, "email": "joy.mercado@gmail.com", "name": "Joy Mercado"})
        self.assertIsNone(self.db.execute("SELECT id FROM users WHERE email = 'joy.mercado@gmail.com'").fetchone())

    def test_signing_up_with_google_uses_the_google_email_and_waits_for_approval(self):
        with google_says():
            res = self.post("/api/register", {**DETAILS, "email": "someone.else@example.com",
                                              "googleAccessToken": "token"})
        self.assertEqual(res.status, 201, res.data)
        self.assertEqual(res.data["user"]["email"], "joy.mercado@gmail.com")
        self.assertEqual(res.data["user"]["role"], "mother")
        # Like any sign-up, she is not signed in until the clinic admin approves her account.
        self.assertTrue(res.data["pending"])
        self.assertNotIn("token", res.data)
        with google_says():
            self.assertEqual(self.post("/api/auth/google", {"accessToken": "token"}).status, 403)
        self.db.execute("UPDATE users SET status = 'active' WHERE email = 'joy.mercado@gmail.com'")
        # Her profile and caseload entry are saved like any other sign-up
        user_id = res.data["user"]["id"]
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM patient_profiles WHERE user_id = ?", (user_id,)).fetchone())
        self.assertIsNotNone(self.db.execute("SELECT 1 FROM patients WHERE user_id = ?", (user_id,)).fetchone())
        # A second Google sign-up with the same email is refused
        with google_says():
            again = self.post("/api/register", {**DETAILS, "googleAccessToken": "token"})
        self.assertEqual(again.status, 409)
        # And next time, the Google button signs her in
        with google_says():
            self.assertIn("token", self.post("/api/auth/google", {"accessToken": "token"}).data)

    def test_google_sign_up_still_needs_her_details(self):
        with google_says():
            res = self.post("/api/register", {"name": "Joy Mercado", "googleAccessToken": "token"})
        self.assertEqual(res.status, 400)

    def test_a_suspended_account_cannot_sign_in_with_google(self):
        self.db.execute("UPDATE users SET status = 'suspended' WHERE email = 'c.lim@rhu.example'")
        with google_says(email="c.lim@rhu.example"):
            res = self.post("/api/auth/google", {"accessToken": "token"})
        self.assertEqual(res.status, 403)


class GoogleTokenCheckTests(unittest.TestCase):
    """verify_access_token itself, with Google's two answers stubbed."""

    def check(self, tokeninfo, userinfo=None):
        answers = [tokeninfo, userinfo or {"email": tokeninfo.get("email"), "name": "Joy Mercado"}]
        with mock.patch.object(google_auth, "client_id", return_value=CLIENT_ID), \
                mock.patch.object(google_auth, "_get_json", side_effect=answers):
            return google_auth.verify_access_token("token")

    def good(self, **changes):
        return {"aud": CLIENT_ID, "azp": CLIENT_ID, "email": "Joy.Mercado@gmail.com", "email_verified": "true",
                "expires_in": "3599", **changes}

    def test_a_token_for_this_app_gives_the_verified_email(self):
        self.assertEqual(self.check(self.good()), {"email": "joy.mercado@gmail.com", "name": "Joy Mercado"})

    def test_a_token_made_for_another_website_is_refused(self):
        with self.assertRaises(google_auth.GoogleSignInError) as caught:
            self.check(self.good(aud="999-other.apps.googleusercontent.com", azp="999-other.apps.googleusercontent.com"))
        self.assertEqual(caught.exception.status, 401)

    def test_an_unverified_email_is_refused(self):
        with self.assertRaises(google_auth.GoogleSignInError):
            self.check(self.good(email_verified="false"))

    def test_an_expired_token_is_refused(self):
        with self.assertRaises(google_auth.GoogleSignInError):
            self.check(self.good(expires_in="0"))

    def test_no_internet_gives_a_clear_message(self):
        import urllib.error
        with mock.patch.object(google_auth, "client_id", return_value=CLIENT_ID), \
                mock.patch.object(google_auth, "_get_json", side_effect=urllib.error.URLError("offline")):
            with self.assertRaises(google_auth.GoogleSignInError) as caught:
                google_auth.verify_access_token("token")
        self.assertEqual(caught.exception.status, 502)

    def test_only_a_real_looking_client_id_switches_google_on(self):
        with mock.patch.dict("os.environ", {"GOOGLE_CLIENT_ID": CLIENT_ID}):
            self.assertEqual(google_auth.client_id(), CLIENT_ID)
        with mock.patch.dict("os.environ", {"GOOGLE_CLIENT_ID": "paste-it-here"}):
            self.assertEqual(google_auth.client_id(), "")

    def test_the_settings_file_ships_without_a_client_id(self):
        with mock.patch.dict("os.environ", {"GOOGLE_CLIENT_ID": ""}):
            self.assertEqual(google_auth.client_id(), "")


if __name__ == "__main__":
    unittest.main()
