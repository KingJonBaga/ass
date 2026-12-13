"""Patient appointment booking: a taken time cannot be booked again, and other patients' names are never shown.

Uses an in-memory database, so data/caap.db is never touched."""
import json
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))

from app import create_app  # noqa: E402
from db import open_database  # noqa: E402

PASSWORD = "test-only-booking-pass"


def next_weekday(weekday, weeks_ahead=0):
    """A date on the given weekday (0 = Monday), today or later, moved forward by whole weeks."""
    day = datetime.now(timezone.utc).date()
    while day.weekday() != weekday:
        day += timedelta(days=1)
    return (day + timedelta(weeks=weeks_ahead)).isoformat()


class BookingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db = open_database(":memory:", shared_password=PASSWORD)
        cls.app = create_app(cls.db, log=lambda *_: None)
        cls.maria = cls.sign_in("maria.santos@example.com")
        cls.nina = cls.sign_in("nina.flores@example.com")
        cls.bhw = cls.sign_in("b.reyes@bhw.example")
        # Two weeks ahead, so the sample visits in the starting data do not clash with these tests.
        cls.monday = next_weekday(0, weeks_ahead=2)

    @classmethod
    def sign_in(cls, email):
        status, _, data, _ = cls.app.handle(
            "POST", "/api/login", {"content-type": "application/json"},
            json.dumps({"email": email, "password": PASSWORD}).encode("utf-8"),
        )
        assert status == 200, email
        return json.loads(data)["token"]

    def call(self, method, path, token=None, body=None):
        headers = {"content-type": "application/json"} if body is not None else {}
        if token:
            headers["authorization"] = "Bearer " + token
        raw = json.dumps(body).encode("utf-8") if body is not None else b""
        status, ctype, data, _ = self.app.handle(method, path, headers, raw)
        payload = json.loads(data) if ctype and ctype.startswith("application/json") else data
        return status, payload

    def slot(self, token, day, time):
        _, data = self.call("GET", f"/api/bookings/availability?date={day}", token=token)
        return next(s for s in data["slots"] if s["time"] == time)["status"]

    def test_a_free_time_can_be_booked_then_shows_as_yours(self):
        status, data = self.call("POST", "/api/bookings", token=self.maria,
                                 body={"date": self.monday, "time": "09:00", "visitType": "Prenatal check-up"})
        self.assertEqual(status, 201)
        self.assertEqual(data["booking"]["starts_at"], "09:00")
        self.assertEqual(self.slot(self.maria, self.monday, "09:00"), "yours")

    def test_a_taken_time_cannot_be_booked_again(self):
        status, _ = self.call("POST", "/api/bookings", token=self.nina,
                              body={"date": self.monday, "time": "10:00", "visitType": "Blood pressure check"})
        self.assertEqual(status, 201)
        status, data = self.call("POST", "/api/bookings", token=self.maria,
                                 body={"date": self.monday, "time": "10:00", "visitType": "Prenatal check-up"})
        self.assertEqual(status, 409)
        self.assertIn("already booked", data["error"])

    def test_other_patients_show_as_booked_without_any_details(self):
        self.call("POST", "/api/bookings", token=self.nina,
                  body={"date": self.monday, "time": "10:30", "visitType": "Antenatal class"})
        self.assertEqual(self.slot(self.maria, self.monday, "10:30"), "booked")
        _, data = self.call("GET", f"/api/bookings/availability?date={self.monday}", token=self.maria)
        text = json.dumps(data)
        self.assertNotIn("Nina", text)
        self.assertNotIn("flores", text.lower())
        self.assertNotIn("Antenatal class", text)

    def test_weekends_past_dates_and_unknown_times_are_refused(self):
        saturday = next_weekday(5)
        status, _ = self.call("POST", "/api/bookings", token=self.maria,
                              body={"date": saturday, "time": "09:00", "visitType": "Prenatal check-up"})
        self.assertEqual(status, 400)
        status, _ = self.call("POST", "/api/bookings", token=self.maria,
                              body={"date": "2020-01-06", "time": "09:00", "visitType": "Prenatal check-up"})
        self.assertEqual(status, 400)
        status, _ = self.call("POST", "/api/bookings", token=self.maria,
                              body={"date": self.monday, "time": "03:17", "visitType": "Prenatal check-up"})
        self.assertEqual(status, 400)

    def test_visit_type_must_be_one_of_the_list(self):
        status, _ = self.call("POST", "/api/bookings", token=self.maria,
                              body={"date": self.monday, "time": "11:00", "visitType": "Free text"})
        self.assertEqual(status, 400)

    def test_only_mothers_can_book_and_only_when_signed_in(self):
        body = {"date": self.monday, "time": "14:00", "visitType": "Prenatal check-up"}
        self.assertEqual(self.call("POST", "/api/bookings", token=self.bhw, body=body)[0], 403)
        self.assertEqual(self.call("POST", "/api/bookings", body=body)[0], 401)

    def test_my_bookings_lists_only_my_upcoming_visits(self):
        self.call("POST", "/api/bookings", token=self.maria,
                  body={"date": self.monday, "time": "15:00", "visitType": "Question for the care team"})
        _, data = self.call("GET", "/api/bookings/mine", token=self.maria)
        self.assertTrue(any(b["starts_at"] == "15:00" for b in data["bookings"]))
        _, other = self.call("GET", "/api/bookings/mine", token=self.nina)
        self.assertFalse(any(b["starts_at"] == "15:00" for b in other["bookings"]))


if __name__ == "__main__":
    unittest.main()
