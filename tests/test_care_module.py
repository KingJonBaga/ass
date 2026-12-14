"""The healthcare professional module: one shared record for the doctor, nurse, midwife and BHW,
check-up requests that wait for approval, notifications, and role-based access."""
import sys
import unittest
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))
sys.path.insert(0, str(ROOT / "tests"))

from app import create_app  # noqa: E402
from db import open_database  # noqa: E402
from test_api import Client, STAFF_PASSWORD  # noqa: E402
from users import hash_password  # noqa: E402

MOTHER_PASSWORD = "mother-test-pass-1"


def next_weekday(days_ahead=7):
    day = date.today() + timedelta(days=days_ahead)
    while day.weekday() > 4:
        day += timedelta(days=1)
    return day.isoformat()


class CareModuleTests(unittest.TestCase):
    def setUp(self):
        self.db = open_database(":memory:", shared_password=STAFF_PASSWORD)
        for email, name, role in (("nurse.test@example.test", "Nurse Joy Santos", "nurse"),
                                  ("bhw2.test@example.test", "Other BHW", "bhw")):
            self.db.execute("INSERT INTO users (email, name, role, password_hash) VALUES (?, ?, ?, ?)",
                            (email, name, role, hash_password(STAFF_PASSWORD)))
        self.client = Client(create_app(self.db, log=lambda *args: None), [])
        self.client.request("POST", "/api/register", body={
            "name": "Rosa Lim", "email": "rosa@example.com", "password": MOTHER_PASSWORD,
            "phone": "0917 222 3333", "dateOfBirth": "1994-02-02", "address": "8 Luna St, Poblacion"})
        self.client.approve("rosa@example.com")
        self.mother = self.client.sign_in("rosa@example.com", MOTHER_PASSWORD)
        self.doctor = self.client.sign_in("a.okafor@rhu.example", STAFF_PASSWORD)
        self.midwife = self.client.sign_in("c.lim@rhu.example", STAFF_PASSWORD)
        self.bhw = self.client.sign_in("b.reyes@bhw.example", STAFF_PASSWORD)
        self.other_bhw = self.client.sign_in("bhw2.test@example.test", STAFF_PASSWORD)
        self.nurse = self.client.sign_in("nurse.test@example.test", STAFF_PASSWORD)

    def tearDown(self):
        self.db.close()

    def call(self, method, path, token, body=None):
        return self.client.request(method, path, body=body, token=token)

    def notifications(self, token):
        return self.call("GET", "/api/notifications", token).data

    def register(self, token=None, name="Ana Dizon", **extra):
        body = {"name": name, "barangay": "San Roque", "contact": "0918 111 2222", "address": "Purok 3",
                "edd": (date.today() + timedelta(days=20)).isoformat(), "gravida": 2, "para": 1, "consent": True, **extra}
        return self.call("POST", "/api/care/patients", token or self.bhw, body)

    # ── Appointment requests ────────────────────────────────────────────

    def test_a_mothers_request_stays_pending_until_approved_then_she_is_told(self):
        res = self.call("POST", "/api/bookings", self.mother, {"date": next_weekday(), "time": "10:00",
                                                               "visitType": "Prenatal check-up"})
        self.assertEqual(res.status, 201)
        self.assertEqual(res.data["booking"]["approval"], "pending")
        visit_id = res.data["booking"]["id"]

        for token in (self.doctor, self.nurse, self.midwife):
            titles = [n["title"] for n in self.notifications(token)["notifications"]]
            self.assertIn("New check-up request", titles)
        pending = self.call("GET", "/api/care/appointments/pending", self.nurse).data["requests"]
        self.assertEqual([r["id"] for r in pending], [visit_id])
        self.assertEqual(self.call("GET", "/api/bookings/mine", self.mother).data["bookings"][0]["approval"], "pending")
        # Not on the nurse's check list until it is confirmed.
        checks = self.call("GET", f"/api/nursing/checks?date={next_weekday()}", self.nurse).data["checks"]
        self.assertNotIn(visit_id, [c["visitId"] for c in checks])

        self.assertEqual(self.call("POST", f"/api/care/appointments/{visit_id}/decision", self.mother,
                                   {"decision": "approve"}).status, 403)
        res = self.call("POST", f"/api/care/appointments/{visit_id}/decision", self.nurse, {"decision": "approve"})
        self.assertEqual(res.status, 200)
        self.assertEqual(self.call("GET", "/api/bookings/mine", self.mother).data["bookings"][0]["approval"], "approved")
        mine = self.notifications(self.mother)
        self.assertEqual(mine["notifications"][0]["title"], "Check-up confirmed")
        self.assertGreaterEqual(mine["unread"], 1)
        self.assertEqual(self.call("POST", f"/api/care/appointments/{visit_id}/decision", self.doctor,
                                   {"decision": "decline"}).status, 409, "a decided request cannot be decided again")
        checks = self.call("GET", f"/api/nursing/checks?date={next_weekday()}", self.nurse).data["checks"]
        self.assertIn(visit_id, [c["visitId"] for c in checks])

    def test_a_declined_request_frees_the_time_and_tells_her_why(self):
        day = next_weekday()
        visit_id = self.call("POST", "/api/bookings", self.mother,
                             {"date": day, "time": "11:00", "visitType": "Prenatal check-up"}).data["booking"]["id"]
        res = self.call("POST", f"/api/care/appointments/{visit_id}/decision", self.doctor,
                        {"decision": "decline", "note": "The doctor is away that day"})
        self.assertEqual(res.status, 200)
        note = self.notifications(self.mother)["notifications"][0]
        self.assertEqual(note["title"], "Check-up request declined")
        self.assertIn("away that day", note["body"])
        slots = self.call("GET", f"/api/bookings/availability?date={day}", self.mother).data["slots"]
        self.assertEqual(next(s for s in slots if s["time"] == "11:00")["status"], "free")

    def test_reading_notifications(self):
        self.call("POST", "/api/bookings", self.mother, {"date": next_weekday(), "time": "09:00", "visitType": "Prenatal check-up"})
        self.assertGreater(self.notifications(self.doctor)["unread"], 0)
        self.assertEqual(self.call("POST", "/api/notifications/read", self.doctor, {}).status, 200)
        self.assertEqual(self.notifications(self.doctor)["unread"], 0)

    # ── Registration and access ─────────────────────────────────────────

    def test_a_bhw_registers_a_mother_who_joins_the_caseload(self):
        res = self.register()
        self.assertEqual(res.status, 201, res.data)
        patient = res.data["patient"]
        bhw_name = self.db.execute("SELECT name FROM users WHERE email = 'b.reyes@bhw.example'").fetchone()[0]
        self.assertEqual((patient["barangay"], patient["assignedBhw"]), ("San Roque", bhw_name))
        self.assertTrue(patient["motherId"], "linked to the community registry")
        self.assertEqual(patient["gestationWeeks"], 37, "20 days before the due date is 37 completed weeks")
        caseload = [p["id"] for p in self.call("GET", "/api/patients", self.doctor).data["patients"]]
        self.assertIn(patient["id"], caseload)
        self.assertIn(patient["id"], [p["id"] for p in self.call("GET", "/api/care/patients", self.bhw).data["patients"]])
        self.assertIn("New mother registered", [n["title"] for n in self.notifications(self.midwife)["notifications"]])
        bhw_id = self.db.execute("SELECT id FROM users WHERE email = 'b.reyes@bhw.example'").fetchone()[0]
        registry = self.db.execute("SELECT assigned_bhw_id, barangay_id FROM mothers WHERE id = ?", (patient["motherId"],)).fetchone()
        self.assertEqual(tuple(registry), (bhw_id, "San Roque"), "the BHW's own lists count her too")

    def test_registration_needs_consent_and_refuses_duplicates(self):
        self.assertEqual(self.register(consent=False).status, 400)
        self.assertEqual(self.register(dateOfBirth="1990-01-01").status, 201)
        self.assertEqual(self.register(dateOfBirth="1990-01-01").status, 409)
        self.assertEqual(self.register(token=self.nurse).status, 403, "a nurse does not register mothers")

    def test_a_bhw_sees_only_her_own_mothers(self):
        patient_id = self.register().data["patient"]["id"]
        self.assertEqual(self.call("GET", f"/api/care/patients/{patient_id}", self.bhw).status, 200)
        self.assertEqual(self.call("GET", f"/api/care/patients/{patient_id}", self.other_bhw).status, 403)
        self.assertEqual(self.call("GET", f"/api/patients/{patient_id}", self.other_bhw).status, 403)
        self.assertEqual(self.call("GET", "/api/patients", self.other_bhw).data["patients"], [])
        self.assertEqual(self.call("GET", "/api/care/patients/PT-1038", self.bhw).status, 403, "clinic patients are not hers")
        record = self.call("GET", f"/api/care/patients/{patient_id}", self.bhw).data
        self.assertNotIn("assessments", record, "a BHW never sees the doctor's assessments")
        self.assertNotIn("labs", record)
        self.assertEqual(self.call("GET", f"/api/care/patients/{patient_id}", self.mother).status, 403)

    def test_each_role_records_only_what_it_is_allowed_to(self):
        patient_id = self.register().data["patient"]["id"]
        assessment = {"assessment": "Mild anaemia", "diagnosis": "Iron deficiency", "riskLevel": "low"}
        self.assertEqual(self.call("POST", f"/api/care/patients/{patient_id}/assessments", self.nurse, assessment).status, 403)
        self.assertEqual(self.call("POST", f"/api/care/patients/{patient_id}/assessments", self.bhw, assessment).status, 403)
        self.assertEqual(self.call("POST", f"/api/care/patients/{patient_id}/checkups", self.bhw, {"notes": "x"}).status, 403)
        self.assertEqual(self.call("POST", f"/api/care/patients/{patient_id}/home-visits", self.nurse, {"notes": "x"}).status, 403)
        self.assertEqual(self.call("PATCH", f"/api/care/patients/{patient_id}", self.nurse, {"riskLevel": "high"}).status, 403)

    # ── Recording care ──────────────────────────────────────────────────

    def test_nurse_checkup_with_high_bp_alerts_the_doctor_and_updates_the_record(self):
        res = self.call("POST", "/api/care/patients/PT-1029/checkups", self.nurse, {
            "kind": "prenatal", "systolic": 150, "diastolic": 96, "weightKg": 64.5, "temperature": 36.8, "pulse": 88,
            "fetalHeartRate": 140, "notes": "Mild swelling of the ankles",
            "nextVisitDate": next_weekday(), "nextVisitTime": "10:30"})
        self.assertEqual(res.status, 201, res.data)
        record = self.call("GET", "/api/care/patients/PT-1029", self.doctor).data
        self.assertEqual(record["patient"]["bloodPressure"], "150/96")
        self.assertEqual(record["checkups"][0]["vitals"]["fetalHeartRate"], 140)
        self.assertEqual(record["vitals"][0]["systolic"], 150)
        self.assertTrue(any(v["time"] == "10:30" and v["approval"] == "approved" for v in record["visits"]))
        self.assertIn("checkup", [h["action"] for h in record["history"]])
        titles = [n["title"] for n in self.notifications(self.doctor)["notifications"]]
        self.assertIn("Priya Raman needs medical attention", titles)
        attention = self.call("GET", "/api/care/dashboard", self.doctor).data["attention"]
        self.assertIn("PT-1029", [a["patientId"] for a in attention])
        self.assertEqual(self.call("POST", "/api/care/patients/PT-1029/checkups", self.nurse,
                                   {"systolic": 400, "diastolic": 90}).status, 400)

    def test_doctor_assessment_marks_high_risk_and_shares_advice_with_the_mother(self):
        rosa = self.db.execute("SELECT p.id FROM patients p JOIN users u ON u.id = p.user_id WHERE u.email = 'rosa@example.com'").fetchone()[0]
        res = self.call("POST", f"/api/care/patients/{rosa}/assessments", self.doctor, {
            "assessment": "BP rising over three visits", "diagnosis": "Gestational hypertension",
            "treatmentPlan": "Methyldopa 250 mg", "recommendations": "Rest and check your BP daily",
            "riskLevel": "high", "shareWithMother": True})
        self.assertEqual(res.status, 201, res.data)
        dashboard = self.call("GET", "/api/care/dashboard", self.doctor).data
        self.assertIn(rosa, [p["id"] for p in dashboard["highRisk"]])
        self.assertIn(f"Rosa Lim is a high-risk pregnancy", [n["title"] for n in self.notifications(self.midwife)["notifications"]])
        self.assertEqual(self.notifications(self.mother)["notifications"][0]["title"], "Advice from your doctor")
        aid = res.data["assessment"]["id"]
        self.assertEqual(self.call("PATCH", f"/api/care/patients/{rosa}/assessments/{aid}", self.doctor,
                                   {"assessment": "Updated", "riskLevel": "high"}).status, 200)

    def test_an_abnormal_lab_waits_for_the_doctors_review(self):
        res = self.call("POST", "/api/care/patients/PT-1038/labs", self.nurse,
                        {"testName": "Haemoglobin", "result": "9.1 g/dL", "abnormal": True})
        self.assertEqual(res.status, 201, res.data)
        dashboard = self.call("GET", "/api/care/dashboard", self.doctor).data
        lab_id = res.data["lab"]["id"]
        self.assertIn(lab_id, [lab["id"] for lab in dashboard["labsToReview"]])
        self.assertEqual(self.call("PATCH", f"/api/care/labs/{lab_id}/review", self.nurse, {"note": "ok"}).status, 403)
        self.assertEqual(self.call("PATCH", f"/api/care/labs/{lab_id}/review", self.doctor, {"note": "Start iron"}).status, 200)
        self.assertNotIn(lab_id, [lab["id"] for lab in self.call("GET", "/api/care/dashboard", self.doctor).data["labsToReview"]])

    def test_referral_reaches_the_doctor_and_the_bhw_sees_its_status(self):
        patient_id = self.register().data["patient"]["id"]
        res = self.call("POST", f"/api/care/patients/{patient_id}/referrals", self.bhw,
                        {"to": "physician", "reason": "Severe headache for two days", "urgency": "urgent"})
        self.assertEqual(res.status, 201, res.data)
        referral_id = res.data["referral"]["id"]
        self.assertIn(f"Urgent referral · Ana Dizon", [n["title"] for n in self.notifications(self.doctor)["notifications"]])
        self.assertIn(referral_id, [r["id"] for r in self.call("GET", "/api/care/dashboard", self.doctor).data["referrals"]])
        self.assertEqual(self.call("PATCH", f"/api/referrals/{referral_id}/status", self.midwife,
                                   {"status": "acknowledged"}).status, 403, "only the doctor it was sent to")
        self.assertEqual(self.call("PATCH", f"/api/referrals/{referral_id}/status", self.doctor,
                                   {"status": "acknowledged"}).status, 200)
        bhw_view = self.call("GET", "/api/care/dashboard", self.bhw).data["referrals"]
        self.assertEqual([(r["id"], r["status"]) for r in bhw_view], [(referral_id, "acknowledged")])
        self.assertIn(f"Referral acknowledged · Ana Dizon", [n["title"] for n in self.notifications(self.bhw)["notifications"]])

    def test_nurse_can_refer_to_a_midwife(self):
        res = self.call("POST", "/api/care/patients/PT-1052/referrals", self.nurse,
                        {"to": "midwife", "reason": "Breastfeeding support"})
        self.assertEqual(res.status, 201, res.data)
        self.assertIn(res.data["referral"]["id"], [r["id"] for r in self.call("GET", "/api/care/dashboard", self.midwife).data["referrals"]])

    def test_bhw_home_visit_with_warning_signs_raises_a_flag(self):
        patient_id = self.register().data["patient"]["id"]
        res = self.call("POST", f"/api/care/patients/{patient_id}/home-visits", self.bhw,
                        {"notes": "Complains of blurred vision", "warningSigns": ["Severe headache or blurred vision"]})
        self.assertEqual(res.status, 201, res.data)
        record = self.call("GET", f"/api/care/patients/{patient_id}", self.midwife).data
        self.assertEqual(record["patient"]["flag"], "Warning signs")
        self.assertEqual(record["homeVisits"][0]["warningSigns"], ["Severe headache or blurred vision"])
        self.assertTrue(record["flags"])
        # An urgent referral afterwards keeps the more specific flag.
        self.assertEqual(self.call("POST", f"/api/care/patients/{patient_id}/referrals", self.bhw,
                                   {"to": "midwife", "urgency": "urgent", "reason": "Blurred vision"}).status, 201)
        self.assertEqual(self.call("GET", f"/api/care/patients/{patient_id}", self.midwife).data["patient"]["flag"],
                         "Warning signs")
        report = self.call("GET", "/api/care/reports/community", self.bhw).data
        self.assertEqual(report["totals"]["homeVisits"], 1)
        self.assertEqual(report["totals"]["registered"], 1)
        self.assertEqual(report["totals"]["referralsMade"], 1)
        self.assertEqual(report["barangays"][0]["barangay"], "San Roque")

    def test_reminders_reach_mothers_with_an_account(self):
        rosa = self.db.execute("SELECT p.id FROM patients p JOIN users u ON u.id = p.user_id WHERE u.email = 'rosa@example.com'").fetchone()[0]
        res = self.call("POST", f"/api/care/patients/{rosa}/reminders", self.nurse,
                        {"kind": "education", "message": "Take your iron tablet with orange juice."})
        self.assertEqual(res.status, 201)
        self.assertTrue(res.data["delivered"])
        self.assertEqual(self.notifications(self.mother)["notifications"][0]["title"], "Health education")
        res = self.call("POST", "/api/care/patients/PT-1052/reminders", self.midwife, {"kind": "checkup"})
        self.assertFalse(res.data["delivered"], "a mother with no app account is told in person")

    def test_missed_appointments_reach_the_bhw(self):
        patient_id = self.register().data["patient"]["id"]
        past = (date.today() - timedelta(days=3)).isoformat()
        self.db.execute("""INSERT INTO visits (patient_id, patient_name, starts_on, starts_at, title, status, approval)
                           VALUES (?, 'Ana Dizon', ?, '09:00', 'Prenatal check-up', 'scheduled', 'approved')""",
                        (patient_id, past))
        dashboard = self.call("GET", "/api/care/dashboard", self.bhw).data
        self.assertEqual([m["patientId"] for m in dashboard["missed"]], [patient_id])
        self.assertIn("Ana Dizon missed a check-up", [n["title"] for n in self.notifications(self.bhw)["notifications"]])

    def test_midwife_assigns_a_bhw_and_updates_details(self):
        patient_id = "PT-1046"
        bhw_id = self.db.execute("SELECT id FROM users WHERE email = 'b.reyes@bhw.example'").fetchone()[0]
        midwife_id = self.db.execute("SELECT id FROM users WHERE email = 'c.lim@rhu.example'").fetchone()[0]
        res = self.call("PATCH", f"/api/care/patients/{patient_id}", self.midwife,
                        {"assignedBhwId": bhw_id, "assignedMidwifeId": midwife_id, "contact": "0999 000 1111", "barangay": "Poblacion"})
        self.assertEqual(res.status, 200, res.data)
        self.assertEqual(self.call("GET", f"/api/care/patients/{patient_id}", self.bhw).status, 200, "now hers")
        self.assertIn(patient_id, [p["id"] for p in self.call("GET", "/api/care/dashboard", self.midwife).data["myMothers"]])
        history = self.call("GET", f"/api/care/patients/{patient_id}", self.doctor).data["history"]
        self.assertIn("Contact number updated", history[0]["detail"])


if __name__ == "__main__":
    unittest.main()
