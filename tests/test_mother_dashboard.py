"""The pregnant woman's dashboard: due date and weekly progress, her schedule, the records her care team
shared, their advice and reminders, and announcements."""
import sys
import unittest
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))
sys.path.insert(0, str(ROOT / "tests"))

from app import create_app  # noqa: E402
import care  # noqa: E402
from db import open_database  # noqa: E402
import my_dashboard  # noqa: E402
import pregnancy_weeks  # noqa: E402
from test_api import Client, STAFF_PASSWORD  # noqa: E402

MOTHER_PASSWORD = "mother-test-pass-1"


def in_days(days):
    # The server counts days in UTC (care._today), so the tests do too.
    return (care._today() + timedelta(days=days)).isoformat()


class ProgressTests(unittest.TestCase):
    def test_weeks_trimester_and_days_to_go_come_from_the_due_date(self):
        today = date(2026, 12, 13)
        stats = my_dashboard.progress(today + timedelta(days=84), today)
        self.assertEqual((stats["weeks"], stats["days"], stats["trimester"], stats["daysToGo"]), (28, 0, 3, 84))
        self.assertEqual(stats["percent"], 70)
        early = my_dashboard.progress(today + timedelta(days=280 - 45), today)
        self.assertEqual((early["weeks"], early["days"], early["trimester"]), (6, 3, 1))
        late = my_dashboard.progress(today - timedelta(days=5), today)
        self.assertEqual((late["stage"], late["daysPastDue"], late["percent"]), ("overdue", 5, 100))
        self.assertEqual(my_dashboard.progress(None, today), {"stage": "unknown"})
        self.assertEqual(my_dashboard.progress(None, today, postpartum=True)["stage"], "postpartum")

    def test_weekly_information(self):
        self.assertIsNone(pregnancy_weeks.week_info(2))
        week = pregnancy_weeks.week_info(20)
        self.assertEqual((week["size"], week["length"]), ("a banana", "25.6 cm"))
        self.assertIn("past the due date", pregnancy_weeks.week_info(42)["baby"])
        self.assertTrue(all(week in pregnancy_weeks.WEEKS for week in range(4, 41)))
        self.assertIn("breast milk", " ".join(pregnancy_weeks.tips_for("postpartum")))


class MotherDashboardTests(unittest.TestCase):
    def setUp(self):
        self.db = open_database(":memory:", shared_password=STAFF_PASSWORD)
        self.client = Client(create_app(self.db, log=lambda *args: None), [])
        res = self.client.request("POST", "/api/register", body={
            "name": "Rosa Lim", "email": "rosa@example.com", "password": MOTHER_PASSWORD,
            "phone": "0917 222 3333", "dateOfBirth": "1994-02-02", "address": "8 Luna St, Poblacion"})
        self.assertEqual(res.status, 201, res.data)
        self.client.approve("rosa@example.com")
        self.mother = self.client.sign_in("rosa@example.com", MOTHER_PASSWORD)
        self.doctor = self.client.sign_in("a.okafor@rhu.example", STAFF_PASSWORD)
        self.midwife = self.client.sign_in("c.lim@rhu.example", STAFF_PASSWORD)
        self.admin = self.client.sign_in("admin@example.com", STAFF_PASSWORD)
        self.rosa = self.db.execute(
            "SELECT p.id FROM patients p JOIN users u ON u.id = p.user_id WHERE u.email = 'rosa@example.com'").fetchone()[0]

    def tearDown(self):
        self.db.close()

    def call(self, method, path, token, body=None):
        return self.client.request(method, path, body=body, token=token)

    def dashboard(self):
        res = self.call("GET", "/api/my-dashboard", self.mother)
        self.assertEqual(res.status, 200, res.data)
        return res.data

    def test_only_a_mother_has_a_dashboard(self):
        self.assertEqual(self.call("GET", "/api/my-dashboard", None).status, 401)
        for token in (self.doctor, self.admin):
            self.assertEqual(self.call("GET", "/api/my-dashboard", token).status, 403)
            self.assertEqual(self.call("PATCH", "/api/my-pregnancy", token, {"lmp": in_days(-30)}).status, 403)

    def test_last_period_sets_the_due_date_and_weekly_update(self):
        self.assertEqual(self.dashboard()["pregnancy"]["stage"], "unknown")
        res = self.call("PATCH", "/api/my-pregnancy", self.mother, {"lmp": in_days(-140), "gravida": "2", "para": "1"})
        self.assertEqual(res.status, 200, res.data)
        pregnancy = res.data["pregnancy"]
        self.assertEqual((pregnancy["edd"], pregnancy["weeks"], pregnancy["trimester"]), (in_days(140), 20, 2))
        # Copied to the clinic record, it is still her date, worked out from her last period.
        self.assertEqual(pregnancy["eddSource"], "last period")
        data = self.dashboard()
        self.assertEqual(data["weekly"]["week"], 20)
        self.assertIn("calcium", " ".join(data["tips"]))
        # The care team had no due date for her, so hers now shows on their record too.
        record = self.call("GET", f"/api/care/patients/{self.rosa}", self.doctor).data
        self.assertEqual(record["patient"]["edd"], in_days(140))

    def test_a_corrected_last_period_moves_her_due_date(self):
        first = self.call("PATCH", "/api/my-pregnancy", self.mother, {"lmp": in_days(-100), "edd": ""}).data["pregnancy"]
        self.assertEqual(first["edd"], in_days(180))
        # The form sends the due date it showed (worked out from the old date) with the corrected period.
        res = self.call("PATCH", "/api/my-pregnancy", self.mother, {"lmp": in_days(-150), "edd": first["ownEdd"]})
        self.assertEqual(res.status, 200, res.data)
        pregnancy = res.data["pregnancy"]
        self.assertEqual((pregnancy["edd"], pregnancy["weeks"], pregnancy["eddSource"]), (in_days(130), 21, "last period"))
        record = self.call("GET", f"/api/care/patients/{self.rosa}", self.doctor).data
        self.assertEqual(record["patient"]["edd"], in_days(130))
        # A due date she types herself wins over the worked-out one.
        pregnancy = self.call("PATCH", "/api/my-pregnancy", self.mother, {"lmp": in_days(-150), "edd": in_days(120)}).data["pregnancy"]
        self.assertEqual((pregnancy["edd"], pregnancy["eddSource"]), (in_days(120), "you"))
        # Once the care team sets the date, hers no longer replaces it.
        self.call("PATCH", f"/api/care/patients/{self.rosa}", self.doctor, {"edd": in_days(125)})
        pregnancy = self.call("PATCH", "/api/my-pregnancy", self.mother, {"lmp": in_days(-140), "edd": ""}).data["pregnancy"]
        self.assertEqual((pregnancy["edd"], pregnancy["eddSource"]), (in_days(125), "care team"))

    def test_the_care_teams_due_date_comes_first(self):
        self.call("PATCH", "/api/my-pregnancy", self.mother, {"edd": in_days(100)})
        self.call("PATCH", f"/api/care/patients/{self.rosa}", self.doctor, {"edd": in_days(90)})
        pregnancy = self.dashboard()["pregnancy"]
        self.assertEqual((pregnancy["edd"], pregnancy["eddSource"], pregnancy["ownEdd"]), (in_days(90), "care team", in_days(100)))

    def test_pregnancy_details_are_checked(self):
        for body in ({"lmp": in_days(3)}, {"lmp": in_days(-400)}, {"edd": "next year"}, {"edd": in_days(400)},
                     {"gravida": "1", "para": "3"}, {"gravida": "many"}, {}):
            self.assertEqual(self.call("PATCH", "/api/my-pregnancy", self.mother, body).status, 400, body)

    def test_schedule_lists_her_prenatal_and_postnatal_visits(self):
        self.call("POST", f"/api/care/patients/{self.rosa}/visits", self.midwife,
                  {"date": in_days(5), "time": "09:30", "title": "Prenatal check-up"})
        self.call("POST", "/api/admin/appointments", self.admin,
                  {"patientId": self.rosa, "date": in_days(40), "time": "10:00", "title": "Postnatal check-up"})
        schedule = self.dashboard()["schedule"]
        self.assertEqual([(i["title"], i["kind"]) for i in schedule["upcoming"]],
                         [("Prenatal check-up", "prenatal"), ("Postnatal check-up", "postnatal")])
        visit_id = schedule["upcoming"][0]["id"]
        self.call("PATCH", f"/api/admin/appointments/{visit_id}", self.admin, {"status": "completed"})
        schedule = self.dashboard()["schedule"]
        self.assertEqual(schedule["completedCheckups"], 1)
        self.assertEqual(schedule["past"][0]["status"], "completed")

    def test_she_sees_only_what_the_care_team_shared(self):
        lab = self.call("POST", f"/api/care/patients/{self.rosa}/labs", self.midwife,
                        {"testName": "Hemoglobin", "result": "105 g/L", "abnormal": True}).data["lab"]["id"]
        private = self.call("POST", f"/api/care/patients/{self.rosa}/labs", self.midwife,
                            {"testName": "Urinalysis", "result": "Normal"}).data["lab"]["id"]
        self.call("PATCH", f"/api/care/labs/{private}/review", self.doctor, {"note": "Fine"})
        self.assertEqual(self.dashboard()["health"]["labs"], [])
        self.call("PATCH", f"/api/care/labs/{lab}/review", self.doctor, {"note": "Start iron", "shareWithMother": True})
        self.call("POST", f"/api/care/patients/{self.rosa}/assessments", self.doctor, {
            "assessment": "Mild anaemia", "diagnosis": "Iron deficiency anaemia", "recommendations": "Eat iron-rich food",
            "shareWithMother": True})
        self.call("POST", f"/api/care/patients/{self.rosa}/assessments", self.doctor, {
            "assessment": "Private note", "recommendations": "Not shared"})
        health = self.dashboard()["health"]
        self.assertEqual([(l["testName"], l["reviewNote"]) for l in health["labs"]], [("Hemoglobin", "Start iron")])
        self.assertEqual([a["text"] for a in health["advice"]], ["Eat iron-rich food"])
        self.assertNotIn("Iron deficiency anaemia", str(self.dashboard()), "diagnoses stay with the clinic")

        self.call("POST", f"/api/care/patients/{self.rosa}/checkups", self.midwife,
                  {"systolic": 118, "diastolic": 76, "weightKg": 61, "notes": "Staff-only note"})
        data = self.dashboard()
        self.assertEqual(data["health"]["checkups"][0]["vitals"]["systolic"], 118)
        self.assertNotIn("Staff-only note", str(data))
        self.assertIn("Advice from your doctor", [m["title"] for m in data["careTeam"]["messages"]])

    def test_reminders_and_assigned_care_team(self):
        midwife_id = self.db.execute("SELECT id FROM users WHERE email = 'c.lim@rhu.example'").fetchone()[0]
        self.call("PATCH", f"/api/admin/mothers/{self.rosa}", self.admin, {"assignedMidwifeId": midwife_id})
        self.call("POST", f"/api/care/patients/{self.rosa}/reminders", self.midwife,
                  {"kind": "instruction", "message": "Bring your mother and child book."})
        team = self.dashboard()["careTeam"]
        self.assertEqual([p["name"] for p in team["team"]], ["Corazon Lim"])
        self.assertIn("Bring your mother and child book.", team["messages"][0]["body"])

    def test_an_appointment_change_request_reaches_the_clinic(self):
        res = self.call("POST", "/api/my-record/appointment-requests", self.mother, {
            "appointment": "Prenatal check-up · " + in_days(5), "request": "reschedule",
            "newDate": in_days(8), "newTime": "10:00"})
        self.assertEqual(res.status, 201, res.data)
        for token in (self.midwife, self.admin):
            titles = [n["title"] for n in self.call("GET", "/api/notifications", token).data["notifications"]]
            self.assertIn("Appointment change requested", titles)


if __name__ == "__main__":
    unittest.main()
