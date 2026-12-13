"""The nurse's dashboard: patient checks, vital signs, pharmacy and lab requests, and today's medication round."""
import sys
import unittest
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "server"))
sys.path.insert(0, str(ROOT / "tests"))

import users  # noqa: E402
from app import create_app  # noqa: E402
from db import open_database  # noqa: E402
from test_api import Client, STAFF_PASSWORD  # noqa: E402

PATIENT = "MH-2025-0148"  # Maria Santos in the seed caseload


class NursingTests(unittest.TestCase):
    def setUp(self):
        self.db = open_database(":memory:", shared_password=STAFF_PASSWORD)
        self.client = Client(create_app(self.db, log=lambda *args: None), [])
        result = users.invite_account(self.db, {"name": "Nurse Test", "email": "nurse@example.com", "role": "nurse"})
        self.db.execute("UPDATE users SET password_hash = ? WHERE id = ?",
                        (users.hash_password(STAFF_PASSWORD), result["account"]["id"]))
        self.nurse = self.client.sign_in("nurse@example.com", STAFF_PASSWORD)
        bhw = self.db.execute("SELECT email FROM users WHERE role = 'bhw' LIMIT 1").fetchone()[0]
        self.bhw = self.client.sign_in(bhw, STAFF_PASSWORD)

    def tearDown(self):
        self.db.close()

    def call(self, method, path, body=None, token=None):
        return self.client.request(method, path, body=body, token=token or self.nurse)

    def overview(self):
        res = self.call("GET", "/api/nursing/overview")
        self.assertEqual(res.status, 200)
        return res.data

    # ── Vital signs ──

    def test_recording_vitals_updates_the_caseload_and_the_chart(self):
        res = self.call("POST", "/api/nursing/vitals", {
            "patientId": PATIENT, "systolic": "118", "diastolic": "76", "pulse": 82,
            "temperature": "36.8", "weightKg": "64.5", "note": "Resting"})
        self.assertEqual(res.status, 201, res.data)
        self.assertEqual(res.data["vitals"]["recordedBy"], "Nurse Test")
        patient = self.call("GET", f"/api/patients/{PATIENT}").data["patient"]
        self.assertEqual((patient["bloodPressure"], patient["weight"]), ("118/76", "64.5 kg"))
        self.assertEqual(patient["update"], "Vital signs recorded by Nurse Test")
        reading = self.overview()["readings"][PATIENT][-1]
        self.assertEqual((reading["systolic"], reading["diastolic"], reading["pulse"]), (118, 76, 82))

    def test_vitals_are_checked(self):
        cases = [
            ({"patientId": "nobody", "systolic": 120, "diastolic": 80}, "Choose a patient."),
            ({"patientId": PATIENT}, "Enter at least one measurement."),
            ({"patientId": PATIENT, "systolic": 120}, "Enter both numbers"),
            ({"patientId": PATIENT, "systolic": 80, "diastolic": 120}, "usually the larger one"),
            ({"patientId": PATIENT, "systolic": 1200, "diastolic": 80}, "between 50 and 260"),
            ({"patientId": PATIENT, "pulse": "fast"}, "must be a number"),
            ({"patientId": PATIENT, "pulse": 72.5}, "whole number"),
        ]
        for body, message in cases:
            res = self.call("POST", "/api/nursing/vitals", body)
            self.assertEqual(res.status, 400, body)
            self.assertIn(message, res.data["error"])

    # ── Requests ──

    def test_requests_can_be_created_and_moved_along(self):
        res = self.call("POST", "/api/nursing/requests",
                        {"patientId": PATIENT, "item": "Complete blood count", "department": "Laboratory"})
        self.assertEqual(res.status, 201, res.data)
        request = res.data["request"]
        self.assertEqual((request["code"], request["status"], request["patientName"]),
                         (f"REQ-{request['id']:04d}", "Pending", "Maria Santos"))
        res = self.call("PATCH", f"/api/nursing/requests/{request['id']}", {"status": "Completed"})
        self.assertEqual(res.data["request"]["status"], "Completed")
        self.assertEqual(self.call("PATCH", f"/api/nursing/requests/{request['id']}", {"status": "Lost"}).status, 400)
        self.assertEqual(self.call("PATCH", "/api/nursing/requests/999", {"status": "Completed"}).status, 404)
        bad = self.call("POST", "/api/nursing/requests", {"patientId": PATIENT, "item": "X", "department": "Kitchen"})
        self.assertEqual(bad.status, 400)

    # ── Medication round ──

    def test_medication_round(self):
        res = self.call("POST", "/api/nursing/medications",
                        {"patientId": PATIENT, "medication": "Ferrous sulfate", "dose": "325 mg", "dueAt": "08:00"})
        self.assertEqual(res.status, 201, res.data)
        dose = res.data["medication"]
        self.assertEqual((dose["status"], dose["statusBy"]), ("Pending", ""))

        given = self.call("PATCH", f"/api/nursing/medications/{dose['id']}", {"status": "Given"}).data["medication"]
        self.assertEqual((given["status"], given["statusBy"]), ("Given", "Nurse Test"))
        self.assertTrue(given["statusAt"])
        stats = self.overview()["stats"]
        self.assertEqual((stats["givenToday"], stats["dueToday"]), (1, 0))

        undone = self.call("PATCH", f"/api/nursing/medications/{dose['id']}", {"status": "Pending"}).data["medication"]
        self.assertEqual((undone["status"], undone["statusBy"], undone["statusAt"]), ("Pending", "", None))

        self.assertEqual(self.call("DELETE", f"/api/nursing/medications/{dose['id']}").status, 200)
        self.assertEqual(self.overview()["medications"], [])
        self.assertEqual(self.call("DELETE", f"/api/nursing/medications/{dose['id']}").status, 404)

    def test_medication_needs_a_time(self):
        res = self.call("POST", "/api/nursing/medications",
                        {"patientId": PATIENT, "medication": "Paracetamol", "dose": "500 mg", "dueAt": "8am"})
        self.assertEqual(res.status, 400)

    # ── Dashboard ──

    def test_overview_counts_and_doctor_instructions(self):
        doctor_email, doctor_name = self.db.execute(
            "SELECT email, name FROM users WHERE role = 'physician' LIMIT 1").fetchone()
        doctor = self.client.sign_in(doctor_email, STAFF_PASSWORD)
        self.call("POST", "/api/notes", {"body": "Repeat the blood pressure check at 2 pm."}, token=doctor)
        self.call("POST", "/api/notes", {"body": "Nurse handover note."})
        data = self.overview()
        self.assertEqual([n["author"] for n in data["instructions"]], [doctor_name], "only doctors' notes")
        stats = data["stats"]
        self.assertEqual(stats["patients"], len(data["patients"]))
        self.assertEqual(stats["nurses"], 1)
        self.assertEqual(stats["patientsPerNurse"], float(len(data["patients"])))

    def test_only_clinical_staff(self):
        self.assertEqual(self.call("GET", "/api/nursing/overview", token=self.bhw).status, 403)
        self.assertEqual(self.client.request("GET", "/api/nursing/overview").status, 401)
        self.assertEqual(self.call("GET", "/api/nursing/checks", token=self.bhw).status, 403)

    # ── Patient checks ──

    def add_visit_today(self, time="09:30", patient_id=PATIENT, day=None):
        res = self.call("POST", "/api/visits", {
            "patientName": "Maria Santos", "patientId": patient_id, "startsOn": (day or date.today()).isoformat(),
            "startsAt": time, "title": "Prenatal check-up", "room": "Room 2"})
        self.assertEqual(res.status, 201, res.data)
        return res.data["visit"]["id"]

    def checks(self, token=None):
        res = self.call("GET", "/api/nursing/checks", token=token)
        self.assertEqual(res.status, 200, res.data)
        return {item["visitId"]: item for item in res.data["checks"]}

    GOOD_CHECK = {
        "systolic": "118", "diastolic": "76", "pulse": "84", "respiratoryRate": "18", "temperature": "36.7",
        "weightKg": "65.2", "fetalHeartRate": "142", "fundalHeight": "28", "dangerSigns": ["swelling", "headache"],
        "concerns": "Ankles swell in the evening", "note": "Resting before the doctor"}

    def test_patient_check_from_arrival_to_the_doctor(self):
        visit_id = self.add_visit_today()
        item = self.checks()[visit_id]
        self.assertEqual((item["stage"], item["patientId"], item["check"]), ("scheduled", PATIENT, None))

        arrived = self.call("POST", f"/api/nursing/checks/{visit_id}/check-in")
        self.assertEqual(arrived.status, 200, arrived.data)
        self.assertEqual((arrived.data["check"]["stage"], arrived.data["check"]["checkedInBy"]), ("checked_in", "Nurse Test"))

        saved = self.call("POST", f"/api/nursing/checks/{visit_id}", self.GOOD_CHECK)
        self.assertEqual(saved.status, 200, saved.data)
        check = saved.data["check"]
        self.assertEqual(check["stage"], "ready")
        self.assertEqual((check["check"]["systolic"], check["check"]["fetalHeartRate"], check["check"]["fundalHeight"]),
                         (118, 142, 28.0))
        self.assertEqual(check["check"]["dangerSigns"], ["headache", "swelling"], "kept in the order they are asked")
        self.assertEqual(check["check"]["dangerSignLabels"][0], "Severe headache or blurred vision")
        self.assertEqual(check["check"]["checkedBy"], "Nurse Test")

        # The check's vital signs reach the caseload record and the chart.
        patient = self.call("GET", f"/api/patients/{PATIENT}").data["patient"]
        self.assertEqual((patient["bloodPressure"], patient["weight"]), ("118/76", "65.2 kg"))
        self.assertEqual(patient["update"], "Checked by Nurse Test before the doctor")
        self.assertEqual(self.overview()["readings"][PATIENT][-1]["systolic"], 118)

        # Saving again corrects the same reading instead of adding a second one.
        self.call("POST", f"/api/nursing/checks/{visit_id}", {**self.GOOD_CHECK, "systolic": "120"})
        count = self.db.execute("SELECT COUNT(*) FROM nurse_vitals WHERE patient_id = ?", (PATIENT,)).fetchone()[0]
        self.assertEqual(count, 1)
        self.assertEqual(self.call("GET", f"/api/patients/{PATIENT}").data["patient"]["bloodPressure"], "120/76")

        # The doctor sees the check and marks the visit seen.
        doctor_email = self.db.execute("SELECT email FROM users WHERE role = 'physician' LIMIT 1").fetchone()[0]
        doctor = self.client.sign_in(doctor_email, STAFF_PASSWORD)
        self.assertEqual(self.checks(token=doctor)[visit_id]["stage"], "ready")
        stats = self.overview()["stats"]
        self.assertEqual((stats["visitsToday"], stats["readyForDoctor"], stats["toCheck"]), (1, 1, 0))
        res = self.call("PATCH", f"/api/visits/{visit_id}", {"status": "completed"}, token=doctor)
        self.assertEqual(res.status, 200, res.data)
        self.assertEqual(self.checks()[visit_id]["stage"], "seen")
        self.assertEqual(self.call("POST", f"/api/nursing/checks/{visit_id}/check-in").status, 409)

    def test_patient_check_is_checked(self):
        visit_id = self.add_visit_today()
        cases = [
            ({**self.GOOD_CHECK, "systolic": "", "diastolic": ""}, "Enter the blood pressure"),
            ({**self.GOOD_CHECK, "diastolic": ""}, "Enter both numbers"),
            ({**self.GOOD_CHECK, "fetalHeartRate": "1400"}, "Baby's heartbeat must be between 50 and 240"),
            ({**self.GOOD_CHECK, "respiratoryRate": "18.5"}, "whole number"),
            ({**self.GOOD_CHECK, "dangerSigns": []}, "or None of these"),
            ({**self.GOOD_CHECK, "dangerSigns": ["none", "fever"]}, "cannot be ticked together"),
            ({**self.GOOD_CHECK, "dangerSigns": ["dizzy"]}, "listed danger signs"),
            ({**self.GOOD_CHECK, "note": "x" * 501}, "up to 500 characters"),
        ]
        for body, message in cases:
            res = self.call("POST", f"/api/nursing/checks/{visit_id}", body)
            self.assertEqual(res.status, 400, body)
            self.assertIn(message, res.data["error"])
        self.assertEqual(self.call("POST", "/api/nursing/checks/999/check-in").status, 404)
        self.assertEqual(self.call("POST", "/api/nursing/checks/999", self.GOOD_CHECK).status, 404)
        self.assertEqual(self.call("GET", "/api/nursing/checks?date=soon").status, 400)

    def test_a_patient_is_checked_in_on_the_day_of_the_visit(self):
        for day in (date.today() + timedelta(days=1), date.today() - timedelta(days=1)):
            visit_id = self.add_visit_today(day=day)
            for path, body in ((f"/api/nursing/checks/{visit_id}/check-in", None),
                               (f"/api/nursing/checks/{visit_id}", self.GOOD_CHECK)):
                res = self.call("POST", path, body)
                self.assertEqual(res.status, 409, (day, path))
                self.assertIn("on the day of the visit", res.data["error"])

        # A check started on the day can still be corrected afterwards.
        visit_id = self.add_visit_today()
        self.call("POST", f"/api/nursing/checks/{visit_id}/check-in")
        self.db.execute("UPDATE visits SET starts_on = ? WHERE id = ?",
                        ((date.today() - timedelta(days=1)).isoformat(), visit_id))
        self.assertEqual(self.call("POST", f"/api/nursing/checks/{visit_id}", self.GOOD_CHECK).status, 200)

    def test_a_visit_the_mother_booked_herself_reaches_her_record(self):
        mother = self.db.execute("SELECT u.email FROM users u JOIN patients p ON p.user_id = u.id WHERE p.id = ?",
                                 (PATIENT,)).fetchone()[0]
        self.db.execute(
            """INSERT INTO visits (patient_id, patient_name, starts_on, starts_at, title, status, created_by)
               VALUES (NULL, 'Maria Santos', ?, '10:00', 'Blood pressure check', 'scheduled', ?)""",
            (date.today().isoformat(), mother))
        visit_id = self.db.execute("SELECT MAX(id) FROM visits").fetchone()[0]
        self.assertEqual(self.checks()[visit_id]["patientId"], PATIENT)
        res = self.call("POST", f"/api/nursing/checks/{visit_id}", {**self.GOOD_CHECK, "dangerSigns": "none"})
        self.assertEqual(res.status, 200, res.data)
        self.assertEqual(res.data["check"]["check"]["dangerSignLabels"], ["None of these"])
        self.assertEqual(self.call("GET", f"/api/patients/{PATIENT}").data["patient"]["bloodPressure"], "118/76")


if __name__ == "__main__":
    unittest.main()
