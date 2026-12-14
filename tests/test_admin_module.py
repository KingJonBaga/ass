"""The administrator dashboard: accounts, mothers, appointments, clinic schedules, high-risk monitoring,
reports, settings, announcements, barangays and facilities, and the activity log."""
import sys
import unittest
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))
sys.path.insert(0, str(ROOT / "tests"))

from app import create_app  # noqa: E402
import care  # noqa: E402
from common import local_today, utc_day_start  # noqa: E402
from db import open_database  # noqa: E402
from test_api import Client, STAFF_PASSWORD  # noqa: E402
from users import hash_password  # noqa: E402

MOTHER_PASSWORD = "mother-test-pass-1"


def in_days(days):
    # The server counts days in UTC (care._today), so the tests do too.
    return (care._today() + timedelta(days=days)).isoformat()


def next_weekday(days_ahead=7):
    day = care._today() + timedelta(days=days_ahead)
    while day.weekday() > 4:
        day += timedelta(days=1)
    return day.isoformat()


class AdminModuleTests(unittest.TestCase):
    def setUp(self):
        self.db = open_database(":memory:", shared_password=STAFF_PASSWORD)
        self.db.execute("INSERT INTO users (email, name, role, password_hash) VALUES (?, ?, ?, ?)",
                        ("nurse.test@example.test", "Nurse Joy Santos", "nurse", hash_password(STAFF_PASSWORD)))
        self.client = Client(create_app(self.db, log=lambda *args: None), [])
        res = self.client.request("POST", "/api/register", body={
            "name": "Rosa Lim", "email": "rosa@example.com", "password": MOTHER_PASSWORD,
            "phone": "0917 222 3333", "dateOfBirth": "1994-02-02", "address": "8 Luna St, Poblacion"})
        self.assertEqual(res.status, 201, res.data)
        self.admin = self.client.sign_in("admin@example.com", STAFF_PASSWORD)
        self.rhu_admin = self.client.sign_in("rhu.admin@rhu.example", STAFF_PASSWORD)
        self.client.approve("rosa@example.com")
        self.mother = self.client.sign_in("rosa@example.com", MOTHER_PASSWORD)
        self.doctor = self.client.sign_in("a.okafor@rhu.example", STAFF_PASSWORD)
        self.midwife = self.client.sign_in("c.lim@rhu.example", STAFF_PASSWORD)
        self.bhw = self.client.sign_in("b.reyes@bhw.example", STAFF_PASSWORD)
        self.rosa = self.db.execute(
            "SELECT p.id FROM patients p JOIN users u ON u.id = p.user_id WHERE u.email = 'rosa@example.com'").fetchone()[0]

    def tearDown(self):
        self.db.close()

    def call(self, method, path, token, body=None):
        return self.client.request(method, path, body=body, token=token)

    def user_id(self, email):
        return self.db.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()[0]

    def titles(self, token):
        return [n["title"] for n in self.call("GET", "/api/notifications", token).data["notifications"]]

    # ── Access ──────────────────────────────────────────────────────────

    def test_only_administrators_reach_the_admin_routes(self):
        paths = ["/api/admin/overview", "/api/admin/mothers", "/api/admin/appointments", "/api/admin/schedules",
                 "/api/admin/high-risk", "/api/admin/reports", "/api/admin/settings", "/api/admin/announcements",
                 "/api/admin/barangays", "/api/admin/facilities", "/api/admin/activity"]
        for path in paths:
            self.assertEqual(self.call("GET", path, None).status, 401, path)
            for token in (self.mother, self.doctor, self.midwife, self.bhw):
                self.assertEqual(self.call("GET", path, token).status, 403, path)
            for token in (self.admin, self.rhu_admin):
                self.assertEqual(self.call("GET", path, token).status, 200, path)

    # ── Accounts ────────────────────────────────────────────────────────

    def test_admin_edits_an_account_and_its_assignment(self):
        barangay = self.call("POST", "/api/admin/barangays", self.admin, {"name": "San Roque"}).data["barangay"]
        facility = self.call("POST", "/api/admin/facilities", self.admin,
                             {"name": "San Roque Health Station", "kind": "bhs", "barangayId": barangay["id"]}).data["facility"]
        bhw_id = self.user_id("b.reyes@bhw.example")
        res = self.call("PATCH", f"/api/accounts/{bhw_id}/details", self.admin, {
            "name": "Brenda Reyes-Cruz", "phone": "0917 555 0101", "facilityId": facility["id"], "barangayId": barangay["id"]})
        self.assertEqual(res.status, 200, res.data)
        account = res.data["account"]
        self.assertEqual((account["name"], account["barangay"], account["facility"]),
                         ("Brenda Reyes-Cruz", "San Roque", "San Roque Health Station"))
        listed = next(a for a in self.call("GET", "/api/accounts", self.admin).data["accounts"] if a["id"] == bhw_id)
        self.assertEqual(listed["phone"], "0917 555 0101")
        self.assertTrue(listed["lastSignIn"], "the BHW signed in during setUp")
        detail = self.call("GET", f"/api/accounts/{bhw_id}", self.admin).data
        self.assertIn("login", [event["action"] for event in detail["activity"]])
        self.assertIn("account_updated", [e["action"] for e in self.call("GET", "/api/admin/activity?category=accounts",
                                                                          self.admin).data["events"]])

    def test_role_changes_are_guarded(self):
        admin_id = self.user_id("admin@example.com")
        res = self.call("PATCH", f"/api/accounts/{admin_id}/details", self.admin, {"role": "midwife"})
        self.assertEqual(res.status, 400)
        rosa_id = self.user_id("rosa@example.com")
        self.assertEqual(self.call("PATCH", f"/api/accounts/{rosa_id}/details", self.admin, {"role": "physician"}).status, 400)
        nurse_id = self.user_id("nurse.test@example.test")
        res = self.call("PATCH", f"/api/accounts/{nurse_id}/details", self.admin, {"role": "midwife"})
        self.assertEqual((res.status, res.data["account"]["role"]), (200, "midwife"))
        self.assertEqual(self.call("PATCH", f"/api/accounts/{nurse_id}/details", self.admin,
                                   {"email": "c.lim@rhu.example"}).status, 409)
        self.assertEqual(self.call("PATCH", f"/api/accounts/{nurse_id}/details", self.admin, {"role": "wizard"}).status, 400)
        self.assertEqual(self.call("PATCH", "/api/accounts/9999/details", self.admin, {"name": "X"}).status, 404)

    def test_an_older_role_left_as_it_is_does_not_block_saving(self):
        # The starting database can hold an account with the older "admin" role, editing its own details.
        admin_id = self.user_id("admin@example.com")
        self.db.execute("UPDATE users SET role = 'admin' WHERE id = ?", (admin_id,))
        res = self.call("PATCH", f"/api/accounts/{admin_id}/details", self.admin,
                        {"name": "Ana Admin", "role": "admin", "phone": "0917 000 1111"})
        self.assertEqual(res.status, 200, res.data)
        self.assertEqual((res.data["account"]["name"], res.data["account"]["role"]), ("Ana Admin", "admin"))
        self.assertEqual(self.call("PATCH", f"/api/accounts/{admin_id}/details", self.admin, {"role": "sysadmin"}).status, 400)

    def test_a_refused_change_saves_nothing(self):
        before = tuple(self.db.execute("SELECT name, status FROM patients WHERE id = ?", (self.rosa,)).fetchone())
        res = self.call("PATCH", f"/api/admin/mothers/{self.rosa}", self.admin,
                        {"name": "Rosa Changed", "status": "Delivered", "assignedMidwifeId": 999999})
        self.assertEqual(res.status, 400, res.data)
        after = tuple(self.db.execute("SELECT name, status FROM patients WHERE id = ?", (self.rosa,)).fetchone())
        self.assertEqual(after, before)
        self.assertEqual(before[0], "Rosa Lim")
        nurse_id = self.user_id("nurse.test@example.test")
        res = self.call("PATCH", f"/api/accounts/{nurse_id}/details", self.admin, {"name": "Joy S.", "phone": "not a phone"})
        self.assertEqual(res.status, 400)
        self.assertEqual(self.db.execute("SELECT name FROM users WHERE id = ?", (nurse_id,)).fetchone()[0], "Nurse Joy Santos")

    def test_next_visit_is_worked_out_fresh(self):
        # The label kept on her record goes stale as days pass; the lists show her real next visit.
        self.db.execute("UPDATE patients SET appointment = 'Mon, Oct 26 · 9:00 AM · Old visit' WHERE id = ?", (self.rosa,))
        rosa = next(m for m in self.call("GET", "/api/admin/mothers", self.admin).data["mothers"] if m["id"] == self.rosa)
        self.assertEqual(rosa["appointment"], "")
        day = next_weekday(5)
        self.call("POST", "/api/admin/appointments", self.admin,
                  {"patientId": self.rosa, "date": day, "time": "10:30", "title": "Prenatal check-up"})
        rosa = next(m for m in self.call("GET", "/api/admin/mothers", self.admin).data["mothers"] if m["id"] == self.rosa)
        self.assertIn("10:30 AM · Prenatal check-up", rosa["appointment"])

    def test_logged_times_are_compared_with_local_days(self):
        today = local_today()
        start = utc_day_start(today)
        # A UTC timestamp: the local midnight it stands for has today's date.
        from datetime import datetime, timezone
        moment = datetime.strptime(start, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc).astimezone()
        self.assertEqual((moment.date(), moment.hour, moment.minute), (today, 0, 0))
        self.assertEqual(care._today(), today)

    # ── Barangays and facilities ────────────────────────────────────────

    def test_barangays_and_facilities(self):
        self.assertEqual(self.call("POST", "/api/admin/barangays", self.admin, {"name": ""}).status, 400)
        res = self.call("POST", "/api/admin/barangays", self.admin,
                        {"name": "Poblacion", "municipality": "Sta. Cruz", "population": "4200", "contactNumber": "0917 000 1111"})
        self.assertEqual(res.status, 201, res.data)
        self.assertEqual(self.call("POST", "/api/admin/barangays", self.admin, {"name": "poblacion"}).status, 409)
        self.assertEqual(self.call("POST", "/api/admin/barangays", self.admin, {"name": "X", "population": "-3"}).status, 400)
        # A mother registered in the barangay keeps its new name when the barangay is renamed.
        self.call("POST", "/api/care/patients", self.bhw, {"name": "Ana Dizon", "barangay": "Poblacion", "consent": True})
        res = self.call("PATCH", f"/api/admin/barangays/{res.data['barangay']['id']}", self.admin, {"name": "Poblacion Norte"})
        self.assertEqual(res.status, 200, res.data)
        self.assertEqual(res.data["barangay"]["mothers"], 1)
        ana = next(m for m in self.call("GET", "/api/admin/mothers", self.admin).data["mothers"] if m["name"] == "Ana Dizon")
        self.assertEqual(ana["barangay"], "Poblacion Norte")
        res = self.call("PATCH", f"/api/admin/barangays/{res.data['barangay']['id']}", self.admin, {"active": False})
        self.assertFalse(res.data["barangay"]["active"])

        self.assertEqual(self.call("POST", "/api/admin/facilities", self.admin, {"name": "RHU", "kind": "spa"}).status, 400)
        res = self.call("POST", "/api/admin/facilities", self.admin,
                        {"name": "Sta. Cruz RHU", "kind": "rhu", "hours": "Mon-Fri 8-5", "contactNumber": "(049) 555 0000"})
        self.assertEqual(res.status, 201, res.data)
        self.assertEqual(res.data["facility"]["kindLabel"], "Rural Health Unit")
        res = self.call("PATCH", f"/api/admin/facilities/{res.data['facility']['id']}", self.admin, {"active": False})
        self.assertFalse(res.data["facility"]["active"])

    # ── Settings ────────────────────────────────────────────────────────

    def test_settings_validate_and_take_effect(self):
        self.assertEqual(self.call("PATCH", "/api/admin/settings", self.admin, {"reminder_days": "12"}).status, 400)
        self.assertEqual(self.call("PATCH", "/api/admin/settings", self.admin, {"made_up": "1"}).status, 400)
        res = self.call("PATCH", "/api/admin/settings", self.admin,
                        {"facility_name": "Sta. Cruz RHU", "emergency_hotline": "911", "reminder_days": "5"})
        self.assertEqual(res.status, 200, res.data)
        values = {item["key"]: item["value"] for item in res.data["settings"]}
        self.assertEqual((values["facility_name"], values["reminder_days"]), ("Sta. Cruz RHU", "5"))
        self.assertEqual(self.call("GET", "/api/my-dashboard", self.mother).data["facility"]["facility_name"], "Sta. Cruz RHU")

        # A check-up four days away is now inside the reminder window.
        self.call("POST", "/api/admin/appointments", self.admin,
                  {"patientId": self.rosa, "date": in_days(4), "time": "09:00", "title": "Prenatal check-up"})
        self.assertIn("Check-up coming up", self.titles(self.mother))

        self.call("PATCH", "/api/admin/settings", self.admin, {"self_registration": False})
        res = self.client.request("POST", "/api/register", body={
            "name": "New Mom", "email": "new@example.com", "password": MOTHER_PASSWORD,
            "phone": "0917 222 4444", "dateOfBirth": "1995-02-02", "address": "1 Rizal St"})
        self.assertEqual(res.status, 403)

    # ── Announcements ───────────────────────────────────────────────────

    def test_announcements_reach_their_audience(self):
        res = self.call("POST", "/api/admin/announcements", self.admin, {
            "title": "Free prenatal check-ups this Saturday", "body": "Come to the RHU from 8 AM.",
            "audience": "mothers", "priority": "important"})
        self.assertEqual(res.status, 201, res.data)
        self.call("POST", "/api/admin/announcements", self.admin,
                  {"title": "Staff meeting", "body": "Monday 7 AM.", "audience": "staff"})
        self.call("POST", "/api/admin/announcements", self.admin,
                  {"title": "Starts next week", "body": "Later.", "startsOn": in_days(7)})
        mother_titles = [a["title"] for a in self.call("GET", "/api/announcements", self.mother).data["announcements"]]
        self.assertEqual(mother_titles, ["Free prenatal check-ups this Saturday"])
        self.assertIn("Free prenatal check-ups this Saturday", self.titles(self.mother))
        self.assertEqual(self.titles(self.mother).count("Free prenatal check-ups this Saturday"), 1, "delivered once")
        self.assertEqual([a["title"] for a in self.call("GET", "/api/announcements", self.midwife).data["announcements"]],
                         ["Staff meeting"])
        self.assertEqual(self.call("POST", "/api/admin/announcements", self.admin,
                                   {"title": "X", "body": "Y", "startsOn": in_days(5), "endsOn": in_days(1)}).status, 400)
        self.assertEqual(self.call("POST", "/api/admin/announcements", self.admin,
                                   {"title": "X", "body": "Y", "audience": "everyone"}).status, 400)
        aid = res.data["announcement"]["id"]
        self.call("PATCH", f"/api/admin/announcements/{aid}", self.admin, {"active": False})
        self.assertEqual(self.call("GET", "/api/announcements", self.mother).data["announcements"], [])

    # ── Mothers ─────────────────────────────────────────────────────────

    def test_admin_views_and_manages_mothers(self):
        mothers = self.call("GET", "/api/admin/mothers", self.admin).data["mothers"]
        rosa = next(m for m in mothers if m["id"] == self.rosa)
        self.assertEqual((rosa["accountEmail"], rosa["accountStatus"]), ("rosa@example.com", "active"))

        self.call("POST", f"/api/care/patients/{self.rosa}/assessments", self.doctor,
                  {"assessment": "BP rising", "diagnosis": "Gestational hypertension", "riskLevel": "high"})
        record = self.call("GET", f"/api/admin/mothers/{self.rosa}", self.admin).data["record"]
        self.assertEqual(record["assessments"][0]["diagnosis"], "Gestational hypertension")
        self.assertEqual(record["account"]["email"], "rosa@example.com")
        self.assertIn("admin_mother_view", [e["action"] for e in self.call("GET", "/api/admin/activity?q=admin_mother_view",
                                                                            self.admin).data["events"]])

        midwife_id = self.user_id("c.lim@rhu.example")
        res = self.call("PATCH", f"/api/admin/mothers/{self.rosa}", self.admin, {
            "name": "Rosa M. Lim", "status": "Transferred", "assignedMidwifeId": midwife_id, "edd": in_days(60)})
        self.assertEqual(res.status, 200, res.data)
        self.assertEqual((res.data["patient"]["name"], res.data["patient"]["status"], res.data["patient"]["assignedMidwife"]),
                         ("Rosa M. Lim", "Transferred", "Corazon Lim"))
        self.assertIn("Rosa M. Lim was assigned to you", self.titles(self.midwife))
        self.assertEqual(self.call("PATCH", f"/api/admin/mothers/{self.rosa}", self.admin, {"riskLevel": "low"}).status, 403)
        self.assertEqual(self.call("PATCH", f"/api/admin/mothers/{self.rosa}", self.admin, {"status": "Lost"}).status, 400)
        self.assertEqual(self.call("GET", "/api/admin/mothers/NOPE", self.admin).status, 404)

        res = self.call("POST", "/api/admin/mothers", self.admin,
                        {"name": "Liza Cruz", "barangay": "Bagong Silang", "edd": in_days(90), "consent": True})
        self.assertEqual(res.status, 201, res.data)

    def test_editing_a_due_date_keeps_an_older_high_risk_mark(self):
        # Older records mark high risk in the stage text, not in risk_level.
        self.db.execute("UPDATE patients SET stage = '30 weeks · High risk', risk_level = '' WHERE id = ?", (self.rosa,))

        def rosa():
            return next(m for m in self.call("GET", "/api/admin/mothers", self.admin).data["mothers"] if m["id"] == self.rosa)

        self.assertTrue(rosa()["highRisk"])
        self.assertEqual(self.call("PATCH", f"/api/admin/mothers/{self.rosa}", self.admin, {"edd": in_days(70)}).status, 200)
        self.assertTrue(rosa()["highRisk"])
        self.assertEqual(rosa()["gestationWeeks"], 30)
        self.assertEqual(self.call("PATCH", f"/api/admin/mothers/{self.rosa}", self.admin, {"postpartum": True}).status, 200)
        self.assertTrue(rosa()["postpartum"])
        self.assertTrue(rosa()["highRisk"])

    # ── Appointments and schedules ──────────────────────────────────────

    def test_admin_manages_appointments(self):
        res = self.call("POST", "/api/admin/appointments", self.admin, {
            "patientId": self.rosa, "date": in_days(10), "time": "10:30", "title": "Prenatal check-up",
            "clinician": "Midwife Corazon Lim"})
        self.assertEqual(res.status, 201, res.data)
        visit_id = res.data["appointment"]["id"]
        self.assertIn("New check-up scheduled", self.titles(self.mother))
        self.assertEqual(self.call("POST", "/api/admin/appointments", self.admin,
                                   {"patientId": self.rosa, "date": in_days(-1), "time": "10:00"}).status, 400)
        self.assertEqual(self.call("POST", "/api/admin/appointments", self.admin,
                                   {"patientId": "NOPE", "date": in_days(3), "time": "10:00"}).status, 400)

        res = self.call("PATCH", f"/api/admin/appointments/{visit_id}", self.admin, {"date": in_days(12), "time": "13:00"})
        self.assertEqual((res.status, res.data["appointment"]["date"]), (200, in_days(12)))
        self.assertIn("Your appointment was updated", self.titles(self.mother))
        res = self.call("PATCH", f"/api/admin/appointments/{visit_id}", self.admin, {"status": "completed"})
        self.assertEqual(res.data["appointment"]["status"], "completed")
        self.assertEqual(self.call("PATCH", f"/api/admin/appointments/{visit_id}", self.admin, {"status": "lost"}).status, 400)

        # A mother's own request can be confirmed by the administrator.
        booking = self.call("POST", "/api/bookings", self.mother,
                            {"date": next_weekday(), "time": "10:00", "visitType": "Prenatal check-up"}).data["booking"]
        pending = self.call("GET", f"/api/admin/appointments?status=pending&to={in_days(40)}", self.admin).data
        self.assertIn(booking["id"], [a["id"] for a in pending["appointments"]])
        self.assertGreaterEqual(pending["summary"]["pending"], 1)
        res = self.call("PATCH", f"/api/admin/appointments/{booking['id']}", self.admin, {"approval": "approved"})
        self.assertEqual(res.data["appointment"]["approval"], "approved")
        self.assertEqual(self.call("GET", "/api/admin/appointments?from=bad", self.admin).status, 400)

    def test_clinic_schedules(self):
        midwife_id = self.user_id("c.lim@rhu.example")
        res = self.call("POST", "/api/admin/schedules", self.admin, {
            "service": "Prenatal clinic", "date": in_days(3), "start": "08:00", "end": "12:00", "staffId": midwife_id})
        self.assertEqual(res.status, 201, res.data)
        self.assertIn("You are scheduled: Prenatal clinic", self.titles(self.midwife))
        self.assertEqual(self.call("POST", "/api/admin/schedules", self.admin, {
            "service": "Prenatal clinic", "date": in_days(3), "start": "12:00", "end": "08:00"}).status, 400)
        self.assertEqual(self.call("POST", "/api/admin/schedules", self.admin, {
            "service": "Karaoke", "date": in_days(3), "start": "08:00", "end": "09:00"}).status, 400)
        self.assertEqual(self.call("POST", "/api/admin/schedules", self.admin, {
            "service": "Immunization", "date": in_days(3), "start": "08:00", "end": "09:00",
            "staffId": self.user_id("rosa@example.com")}).status, 400)
        sessions = self.call("GET", "/api/my-dashboard", self.mother).data["clinicSessions"]
        self.assertEqual([s["service"] for s in sessions], ["Prenatal clinic"])
        sid = res.data["schedule"]["id"]
        self.call("PATCH", f"/api/admin/schedules/{sid}", self.admin, {"status": "cancelled"})
        self.assertEqual(self.call("GET", "/api/my-dashboard", self.mother).data["clinicSessions"], [])

    # ── High risk, statistics, reports and the activity log ─────────────

    def test_high_risk_monitoring_and_admin_notifications(self):
        self.call("POST", f"/api/care/patients/{self.rosa}/assessments", self.doctor,
                  {"assessment": "BP rising", "riskLevel": "high"})
        self.assertIn("Rosa Lim is a high-risk pregnancy", self.titles(self.admin))
        data = self.call("GET", "/api/admin/high-risk", self.admin).data
        self.assertIn(self.rosa, [m["patientId"] for m in data["highRisk"]])
        self.assertIn("not a diagnosis", data["note"])
        self.call("POST", f"/api/care/patients/{self.rosa}/checkups", self.midwife, {"systolic": 150, "diastolic": 95})
        self.assertIn("Rosa Lim needs medical attention", self.titles(self.rhu_admin))
        overview = self.call("GET", "/api/admin/overview", self.admin).data
        self.assertGreaterEqual(overview["mothers"]["highRisk"], 1)
        self.assertGreaterEqual(overview["signIns"]["today"], 1)

    def test_monthly_report_and_activity_filters(self):
        self.call("POST", "/api/admin/appointments", self.admin,
                  {"patientId": self.rosa, "date": in_days(1), "time": "09:00"})
        month = in_days(1)[:7]
        res = self.call("GET", f"/api/admin/reports?month={month}", self.admin)
        self.assertEqual(res.status, 200, res.data)
        self.assertEqual(res.data["scope"], "All mothers in the system")
        self.assertGreaterEqual(res.data["appointments"].get("scheduled", 0), 1)
        self.assertGreaterEqual(res.data["totals"]["mothers"], 1)
        self.assertEqual(self.call("GET", "/api/admin/reports?month=13-2026", self.admin).status, 400)
        events = self.call("GET", "/api/admin/activity?category=signins&user=rosa@example.com", self.admin).data["events"]
        self.assertTrue(events)
        self.assertTrue(all(e["user_email"] == "rosa@example.com" and e["category"] == "signins" for e in events))
        self.assertIn("admin_report_viewed", [e["action"] for e in self.call("GET", "/api/admin/activity?category=reports",
                                                                              self.admin).data["events"]])
        self.assertEqual(self.call("GET", "/api/admin/activity?category=nope", self.admin).status, 400)
        summary = self.call("GET", "/api/admin/activity", self.admin).data["summary"]
        self.assertGreaterEqual(summary["signIns"], 1)


if __name__ == "__main__":
    unittest.main()
