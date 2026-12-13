"""Nurse workspace: patient checks before the doctor, vital signs, pharmacy and lab requests,
and today's medication round.

These are records only. Nothing here judges a reading, suggests a dose or produces a risk
score: the nurse records what was measured, asked for, answered or given, and the care team
reviews it.
"""
import re
from datetime import date

from common import DATE_RE, query_all, query_one, text

# Clinical staff may use the nurse workspace; the nurse's dashboard is built on it.
NURSING_ROLES = ("nurse", "midwife", "physician", "provider")
DOCTOR_ROLES = ("physician", "provider")

DEPARTMENTS = ("Laboratory", "Pharmacy")
REQUEST_STATUSES = ("Pending", "In progress", "Completed", "Cancelled")
MEDICATION_STATUSES = ("Pending", "Given", "Missed", "Held")

READINGS_PER_PATIENT = 12
TIME_RE = re.compile(r"([01][0-9]|2[0-3]):[0-5][0-9]")

# What a person could plausibly type, to catch typos (a missing or extra digit).
# These are input checks, not clinical thresholds.
LIMITS = {
    "systolic": (50, 260),
    "diastolic": (30, 160),
    "pulse": (30, 220),
    "temperature": (33, 43),
    "weightKg": (25, 250),
    "respiratoryRate": (6, 60),
    "fetalHeartRate": (50, 240),
    "fundalHeight": (5, 50),
}
DECIMAL_KEYS = ("temperature", "weightKg", "fundalHeight")
VITAL_KEYS = ("systolic", "diastolic", "pulse", "temperature", "weightKg")
CHECK_KEYS = ("systolic", "diastolic", "pulse", "respiratoryRate", "temperature", "weightKg",
              "fetalHeartRate", "fundalHeight")
CHECK_COLUMNS = {
    "systolic": "systolic", "diastolic": "diastolic", "pulse": "pulse",
    "respiratoryRate": "respiratory_rate", "temperature": "temperature", "weightKg": "weight_kg",
    "fetalHeartRate": "fetal_heart_rate", "fundalHeight": "fundal_height_cm",
}

# What the nurse asks the mother at each check. Saved as she answered; nothing is scored.
DANGER_SIGNS = (
    ("headache", "Severe headache or blurred vision"),
    ("bleeding", "Bleeding from the vagina"),
    ("swelling", "Swelling of the face or hands"),
    ("fever", "Fever"),
    ("less_movement", "Baby moving less than usual"),
    ("fluid", "Water leaking"),
    ("belly_pain", "Severe belly pain"),
    ("none", "None of these"),
)
DANGER_SIGN_LABELS = dict(DANGER_SIGNS)


def setup_nursing(db):
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS nurse_vitals (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          patient_id   TEXT NOT NULL REFERENCES patients(id),
          systolic     INTEGER,
          diastolic    INTEGER,
          pulse        INTEGER,
          temperature  REAL,
          weight_kg    REAL,
          note         TEXT NOT NULL DEFAULT '',
          recorded_by  TEXT NOT NULL,
          recorded_at  TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS care_requests (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          patient_id    TEXT NOT NULL REFERENCES patients(id),
          item          TEXT NOT NULL,
          department    TEXT NOT NULL CHECK (department IN ('Laboratory', 'Pharmacy')),
          status        TEXT NOT NULL DEFAULT 'Pending'
                        CHECK (status IN ('Pending', 'In progress', 'Completed', 'Cancelled')),
          requested_by  TEXT NOT NULL,
          requested_at  TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS medication_rounds (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          patient_id   TEXT NOT NULL REFERENCES patients(id),
          medication   TEXT NOT NULL,
          dose         TEXT NOT NULL,
          round_date   TEXT NOT NULL,
          due_at       TEXT NOT NULL,
          status       TEXT NOT NULL DEFAULT 'Pending'
                       CHECK (status IN ('Pending', 'Given', 'Missed', 'Held')),
          status_by    TEXT NOT NULL DEFAULT '',
          status_at    TEXT,
          created_by   TEXT NOT NULL,
          created_at   TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    # One check per visit: checked in, then vital signs and danger signs, then ready for the doctor.
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS patient_checks (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          visit_id          INTEGER NOT NULL UNIQUE REFERENCES visits(id) ON DELETE CASCADE,
          stage             TEXT NOT NULL DEFAULT 'checked_in' CHECK (stage IN ('checked_in', 'ready')),
          checked_in_by     TEXT NOT NULL,
          checked_in_at     TEXT NOT NULL DEFAULT (datetime('now')),
          systolic          INTEGER,
          diastolic         INTEGER,
          pulse             INTEGER,
          respiratory_rate  INTEGER,
          temperature       REAL,
          weight_kg         REAL,
          fetal_heart_rate  INTEGER,
          fundal_height_cm  REAL,
          danger_signs      TEXT NOT NULL DEFAULT '',
          concerns          TEXT NOT NULL DEFAULT '',
          note              TEXT NOT NULL DEFAULT '',
          checked_by        TEXT NOT NULL DEFAULT '',
          checked_at        TEXT,
          vitals_id         INTEGER REFERENCES nurse_vitals(id) ON DELETE SET NULL
        )
        """
    )


def today_iso():
    return date.today().isoformat()


def _patient(db, patient_id):
    return query_one(db, "SELECT id, name FROM patients WHERE id = ?", (text(patient_id),))


def _number(body, key, whole=True):
    """Returns (value, problem). A missing value is (None, None)."""
    raw = body.get(key)
    if raw is None or str(raw).strip() == "":
        return None, None
    try:
        value = float(str(raw).strip())
    except ValueError:
        return None, "must be a number"
    if whole:
        if value != int(value):
            return None, "must be a whole number"
        value = int(value)
    low, high = LIMITS[key]
    if not low <= value <= high:
        return None, f"must be between {low} and {high}"
    return value, None


LABELS = {
    "systolic": "Systolic pressure",
    "diastolic": "Diastolic pressure",
    "pulse": "Pulse",
    "temperature": "Temperature",
    "weightKg": "Weight",
    "respiratoryRate": "Breathing rate",
    "fetalHeartRate": "Baby's heartbeat",
    "fundalHeight": "Fundal height",
}


# ── Vital signs ─────────────────────────────────────────────

def record_vitals(db, user, body):
    """Saves a set of vital signs and updates the latest BP and weight on the caseload record.
    Returns {"vitals": ...} or {"status", "error"}."""
    patient = _patient(db, body.get("patientId"))
    if not patient:
        return {"status": 400, "error": "Choose a patient."}
    values, problem = _numbers(body, VITAL_KEYS)
    if problem:
        return problem
    if all(value is None for value in values.values()):
        return {"status": 400, "error": "Enter at least one measurement."}
    note = text(body.get("note"))
    if len(note) > 500:
        return {"status": 400, "error": "Notes can be up to 500 characters."}
    vitals_id = _save_vitals(db, user, patient, values, note, f"Vital signs recorded by {user['name']}")
    row = query_one(db, "SELECT * FROM nurse_vitals WHERE id = ?", (vitals_id,))
    return {"vitals": _vitals_out(row, patient["name"])}


def _numbers(body, keys):
    """Reads and checks the measurements named in keys. Returns (values, None) or (None, error)."""
    values = {}
    for key in keys:
        value, problem = _number(body, key, whole=key not in DECIMAL_KEYS)
        if problem:
            return None, {"status": 400, "error": f"{LABELS[key]} {problem}."}
        values[key] = value
    if "systolic" in keys:
        if (values["systolic"] is None) != (values["diastolic"] is None):
            return None, {"status": 400, "error": "Enter both numbers of the blood pressure, for example 120/80."}
        if values["systolic"] is not None and values["systolic"] <= values["diastolic"]:
            return None, {"status": 400, "error": "The first blood pressure number is usually the larger one. Please check it."}
    return values, None


def _save_vitals(db, user, patient, values, note, update_text, vitals_id=None):
    """Saves vital signs (or corrects the set saved earlier as vitals_id) and shows the latest
    blood pressure and weight on the caseload record. Returns the vital signs id."""
    row = (values.get("systolic"), values.get("diastolic"), values.get("pulse"),
           values.get("temperature"), values.get("weightKg"), note, user["name"])
    if vitals_id and query_one(db, "SELECT id FROM nurse_vitals WHERE id = ?", (vitals_id,)):
        db.execute(
            """UPDATE nurse_vitals SET systolic = ?, diastolic = ?, pulse = ?, temperature = ?, weight_kg = ?,
                      note = ?, recorded_by = ? WHERE id = ?""",
            (*row, vitals_id),
        )
    else:
        vitals_id = db.execute(
            """INSERT INTO nurse_vitals (systolic, diastolic, pulse, temperature, weight_kg, note, recorded_by, patient_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (*row, patient["id"]),
        ).lastrowid
    # A correction to an older set must not replace a newer reading on the record.
    latest = query_one(db, "SELECT MAX(id) AS id FROM nurse_vitals WHERE patient_id = ?", (patient["id"],))["id"]
    if latest != vitals_id:
        return vitals_id
    changes = ["update_text = ?", "updated_at = datetime('now')"]
    params = [update_text]
    if values.get("systolic") is not None:
        changes.append("blood_pressure = ?")
        params.append(f"{values['systolic']}/{values['diastolic']}")
    if values.get("weightKg") is not None:
        changes.append("weight = ?")
        params.append(f"{values['weightKg']:g} kg")
    db.execute(f"UPDATE patients SET {', '.join(changes)} WHERE id = ?", (*params, patient["id"]))
    return vitals_id


def _vitals_out(row, patient_name=""):
    return {
        "id": row["id"],
        "patientId": row["patient_id"],
        "patientName": patient_name,
        "systolic": row["systolic"],
        "diastolic": row["diastolic"],
        "pulse": row["pulse"],
        "temperature": row["temperature"],
        "weightKg": row["weight_kg"],
        "note": row["note"],
        "recordedBy": row["recorded_by"],
        "recordedAt": row["recorded_at"],
        "source": "Care team",
    }


def _readings_by_patient(db):
    """The latest readings per patient, oldest first: the care team's and the mother's own home readings."""
    readings = {}
    for row in query_all(db, "SELECT * FROM nurse_vitals ORDER BY recorded_at, id"):
        readings.setdefault(row["patient_id"], []).append(_vitals_out(row))
    home = query_all(
        db,
        """SELECT p.id AS patient_id, r.id, r.systolic, r.diastolic, r.weight_kg, r.note, r.recorded_at
           FROM patient_readings r JOIN patients p ON p.user_id = r.user_id
           ORDER BY r.recorded_at, r.id""",
    )
    for row in home:
        readings.setdefault(row["patient_id"], []).append({
            "id": f"home-{row['id']}",
            "patientId": row["patient_id"],
            "systolic": row["systolic"],
            "diastolic": row["diastolic"],
            "pulse": None,
            "temperature": None,
            "weightKg": row["weight_kg"],
            "note": row["note"] or "",
            "recordedBy": "Mother (home reading)",
            "recordedAt": row["recorded_at"],
            "source": "Home",
        })
    for patient_id, items in readings.items():
        items.sort(key=lambda item: item["recordedAt"])
        readings[patient_id] = items[-READINGS_PER_PATIENT:]
    return readings


# ── Pharmacy and lab requests ───────────────────────────────

def _request_out(row):
    return {
        "id": row["id"],
        "code": f"REQ-{row['id']:04d}",
        "patientId": row["patient_id"],
        "patientName": row["patient_name"],
        "item": row["item"],
        "department": row["department"],
        "status": row["status"],
        "requestedBy": row["requested_by"],
        "requestedAt": row["requested_at"],
        "updatedAt": row["updated_at"],
    }


REQUEST_SELECT = """SELECT r.*, p.name AS patient_name FROM care_requests r
                    JOIN patients p ON p.id = r.patient_id"""


def create_request(db, user, body):
    patient = _patient(db, body.get("patientId"))
    if not patient:
        return {"status": 400, "error": "Choose a patient."}
    item = text(body.get("item"))
    if not item or len(item) > 120:
        return {"status": 400, "error": "Enter the test or medicine requested (up to 120 characters)."}
    department = text(body.get("department"))
    if department not in DEPARTMENTS:
        return {"status": 400, "error": "Choose Laboratory or Pharmacy."}
    cursor = db.execute(
        "INSERT INTO care_requests (patient_id, item, department, requested_by) VALUES (?, ?, ?, ?)",
        (patient["id"], item, department, user["name"]),
    )
    return {"request": _request_out(query_one(db, REQUEST_SELECT + " WHERE r.id = ?", (cursor.lastrowid,)))}


def update_request_status(db, request_id, status):
    """Returns the request, None if it does not exist, or {"status", "error"} for a bad status."""
    if status not in REQUEST_STATUSES:
        return {"status": 400, "error": "Choose a valid status."}
    cursor = db.execute(
        "UPDATE care_requests SET status = ?, updated_at = datetime('now') WHERE id = ?", (status, request_id)
    )
    if not cursor.rowcount:
        return None
    return {"request": _request_out(query_one(db, REQUEST_SELECT + " WHERE r.id = ?", (request_id,)))}


def list_requests(db, limit=100):
    rows = query_all(db, REQUEST_SELECT + " ORDER BY r.id DESC LIMIT ?", (limit,))
    return [_request_out(row) for row in rows]


# ── Medication round ────────────────────────────────────────

def _medication_out(row):
    return {
        "id": row["id"],
        "patientId": row["patient_id"],
        "patientName": row["patient_name"],
        "medication": row["medication"],
        "dose": row["dose"],
        "roundDate": row["round_date"],
        "dueAt": row["due_at"],
        "status": row["status"],
        "statusBy": row["status_by"],
        "statusAt": row["status_at"],
        "createdBy": row["created_by"],
    }


MEDICATION_SELECT = """SELECT m.*, p.name AS patient_name FROM medication_rounds m
                       JOIN patients p ON p.id = m.patient_id"""


def create_medication(db, user, body, today=None):
    """Adds a dose to today's round, as written on the patient's chart."""
    patient = _patient(db, body.get("patientId"))
    if not patient:
        return {"status": 400, "error": "Choose a patient."}
    medication = text(body.get("medication"))
    if not medication or len(medication) > 120:
        return {"status": 400, "error": "Enter the medication name (up to 120 characters)."}
    dose = text(body.get("dose"))
    if not dose or len(dose) > 60:
        return {"status": 400, "error": "Enter the dose as written on the chart, for example 500 mg."}
    due_at = text(body.get("dueAt"))
    if not TIME_RE.fullmatch(due_at):
        return {"status": 400, "error": "Enter the time it is due, for example 08:00."}
    round_date = (today or date.today()).isoformat()
    cursor = db.execute(
        """INSERT INTO medication_rounds (patient_id, medication, dose, round_date, due_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?)""",
        (patient["id"], medication, dose, round_date, due_at, user["name"]),
    )
    return {"medication": _medication_out(query_one(db, MEDICATION_SELECT + " WHERE m.id = ?", (cursor.lastrowid,)))}


def set_medication_status(db, user, medication_id, status):
    """Marks a dose given, missed, held or back to pending, and records who did it."""
    if status not in MEDICATION_STATUSES:
        return {"status": 400, "error": "Choose a valid status."}
    if status == "Pending":
        cursor = db.execute(
            "UPDATE medication_rounds SET status = 'Pending', status_by = '', status_at = NULL WHERE id = ?",
            (medication_id,),
        )
    else:
        cursor = db.execute(
            "UPDATE medication_rounds SET status = ?, status_by = ?, status_at = datetime('now') WHERE id = ?",
            (status, user["name"], medication_id),
        )
    if not cursor.rowcount:
        return None
    return {"medication": _medication_out(query_one(db, MEDICATION_SELECT + " WHERE m.id = ?", (medication_id,)))}


def delete_medication(db, medication_id):
    return db.execute("DELETE FROM medication_rounds WHERE id = ?", (medication_id,)).rowcount > 0


def list_medications(db, round_date):
    rows = query_all(db, MEDICATION_SELECT + " WHERE m.round_date = ? ORDER BY m.due_at, m.id", (round_date,))
    return [_medication_out(row) for row in rows]


# ── Patient checks ──────────────────────────────────────────
# A mother who comes for a visit is checked in; the nurse takes her vital signs, measures the
# baby, asks about danger signs and sends her to the doctor. The doctor marks the visit seen.

CHECK_SELECT = """
    SELECT v.id AS visit_id, v.patient_id, v.patient_name, v.starts_on, v.starts_at, v.title, v.room,
           v.location, v.status AS visit_status, v.created_by,
           c.id AS check_id, c.stage, c.checked_in_by, c.checked_in_at, c.systolic, c.diastolic, c.pulse,
           c.respiratory_rate, c.temperature, c.weight_kg, c.fetal_heart_rate, c.fundal_height_cm,
           c.danger_signs, c.concerns, c.note, c.checked_by, c.checked_at, c.vitals_id
    FROM visits v LEFT JOIN patient_checks c ON c.visit_id = v.id
"""


def _visit_patient(db, row):
    """The caseload record a visit belongs to: its patient, or the mother who booked it herself."""
    if row["patient_id"]:
        patient = _patient(db, row["patient_id"])
        if patient:
            return patient
    return query_one(
        db,
        "SELECT p.id, p.name FROM patients p JOIN users u ON u.id = p.user_id WHERE u.email = ?",
        (row["created_by"],),
    )


def _check_stage(row):
    if row["visit_status"] == "completed":
        return "seen"
    return row["stage"] or "scheduled"


def _check_out(db, row):
    patient = _visit_patient(db, row)
    display = query_one(db, "SELECT display_id FROM patients WHERE id = ?", (patient["id"],)) if patient else None
    check = None
    if row["checked_at"]:
        signs = [key for key in row["danger_signs"].split(",") if key]
        check = {
            **{key: row[column] for key, column in CHECK_COLUMNS.items()},
            "dangerSigns": signs,
            "dangerSignLabels": [DANGER_SIGN_LABELS.get(key, key) for key in signs],
            "concerns": row["concerns"],
            "note": row["note"],
            "checkedBy": row["checked_by"],
            "checkedAt": row["checked_at"],
        }
    return {
        "visitId": row["visit_id"],
        "date": row["starts_on"],
        "time": row["starts_at"],
        "title": row["title"],
        "room": row["room"],
        "location": row["location"],
        "patientName": patient["name"] if patient else row["patient_name"],
        "patientId": patient["id"] if patient else None,
        "displayId": display["display_id"] if display else "",
        "stage": _check_stage(row),
        "checkedInBy": row["checked_in_by"] or "",
        "checkedInAt": row["checked_in_at"],
        "check": check,
    }


def _check_row(db, visit_id):
    return query_one(db, CHECK_SELECT + " WHERE v.id = ?", (visit_id,))


def list_checks(db, day):
    """Every confirmed visit on a day, in time order, with how far each patient's check has got.
    A mother's request that is still waiting for approval (or was declined) is not on the list."""
    rows = query_all(
        db, CHECK_SELECT + " WHERE v.starts_on = ? AND v.status != 'cancelled' AND v.approval = 'approved'"
        " ORDER BY v.starts_at, v.id", (day,)
    )
    return [_check_out(db, row) for row in rows]


NOT_VISIT_DAY = {"status": 409, "error": "A patient can only be checked in on the day of the visit."}


def check_in(db, user, visit_id):
    """Marks that the patient has arrived. Returns {"check": ...}, None if there is no such visit,
    or {"status", "error"}."""
    row = _check_row(db, visit_id)
    if not row:
        return None
    if row["visit_status"] == "completed":
        return {"status": 409, "error": "The doctor has already seen this patient."}
    if row["check_id"] is None and row["starts_on"] != today_iso():
        return NOT_VISIT_DAY
    db.execute("INSERT OR IGNORE INTO patient_checks (visit_id, checked_in_by) VALUES (?, ?)", (visit_id, user["name"]))
    return {"check": _check_out(db, _check_row(db, visit_id))}


def save_check(db, user, visit_id, body):
    """Saves the nurse's check and sends the patient to the doctor. Saving again corrects it.
    Returns {"check": ...}, None if there is no such visit, or {"status", "error"}."""
    row = _check_row(db, visit_id)
    if not row:
        return None
    if row["check_id"] is None and row["starts_on"] != today_iso():
        return NOT_VISIT_DAY  # a check already started can still be corrected later
    values, problem = _numbers(body, CHECK_KEYS)
    if problem:
        return problem
    if values["systolic"] is None:
        return {"status": 400, "error": "Enter the blood pressure, for example 120/80."}
    raw_signs = body.get("dangerSigns")
    if isinstance(raw_signs, str):
        raw_signs = raw_signs.split(",")
    signs = [text(sign) for sign in (raw_signs or []) if text(sign)]
    if any(sign not in DANGER_SIGN_LABELS for sign in signs):
        return {"status": 400, "error": "Choose from the listed danger signs."}
    if not signs:
        return {"status": 400, "error": "Tick each danger sign the mother has now, or None of these."}
    if "none" in signs and len(signs) > 1:
        return {"status": 400, "error": "None of these cannot be ticked together with a danger sign."}
    signs = [key for key, _ in DANGER_SIGNS if key in signs]  # keep the order they are asked in
    concerns = text(body.get("concerns"))
    note = text(body.get("note"))
    if len(concerns) > 500 or len(note) > 500:
        return {"status": 400, "error": "Concerns and notes can be up to 500 characters each."}

    vitals_id = row["vitals_id"]
    patient = _visit_patient(db, row)
    if patient:
        vitals = {key: values[key] for key in VITAL_KEYS}
        vitals_id = _save_vitals(db, user, patient, vitals, f"Patient check · {row['title']}",
                                 f"Checked by {user['name']} before the doctor", vitals_id)
    db.execute("INSERT OR IGNORE INTO patient_checks (visit_id, checked_in_by) VALUES (?, ?)", (visit_id, user["name"]))
    columns = ", ".join(f"{column} = ?" for column in CHECK_COLUMNS.values())
    db.execute(
        f"""UPDATE patient_checks SET stage = 'ready', {columns}, danger_signs = ?, concerns = ?, note = ?,
                   checked_by = ?, checked_at = datetime('now'), vitals_id = ?
            WHERE visit_id = ?""",
        (*(values[key] for key in CHECK_COLUMNS), ",".join(signs), concerns, note, user["name"], vitals_id, visit_id),
    )
    return {"check": _check_out(db, _check_row(db, visit_id))}


def valid_day(value):
    return isinstance(value, str) and bool(DATE_RE.fullmatch(value))


# ── Dashboard ───────────────────────────────────────────────

def doctor_instructions(db, limit=5):
    """The latest care team notes written by a doctor."""
    placeholders = ",".join("?" for _ in DOCTOR_ROLES)
    return query_all(
        db,
        f"""SELECT n.id, n.author, n.body, n.created_at FROM caseload_notes n
            WHERE n.author IN (SELECT name FROM users WHERE role IN ({placeholders}))
            ORDER BY n.created_at DESC, n.id DESC LIMIT ?""",
        (*DOCTOR_ROLES, limit),
    )


def overview(db, today=None):
    round_date = (today or date.today()).isoformat()
    patients = query_all(
        db,
        """SELECT id, name, display_id, stage, gestation, blood_pressure, weight, appointment, status, flag, updated_at
           FROM patients ORDER BY name""",
    )
    medications = list_medications(db, round_date)
    requests = list_requests(db)
    checks = list_checks(db, round_date)
    nurses = query_one(db, "SELECT COUNT(*) AS n FROM users WHERE role = 'nurse' AND status = 'active'")["n"]
    return {
        "today": round_date,
        "patients": [
            {
                "id": p["id"], "name": p["name"], "displayId": p["display_id"], "stage": p["stage"],
                "gestation": p["gestation"], "bloodPressure": p["blood_pressure"], "weight": p["weight"],
                "appointment": p["appointment"], "status": p["status"], "flag": p["flag"], "updatedAt": p["updated_at"],
            }
            for p in patients
        ],
        "readings": _readings_by_patient(db),
        "requests": requests,
        "medications": medications,
        "instructions": doctor_instructions(db),
        "checks": checks,
        "dangerSigns": [{"key": key, "label": label} for key, label in DANGER_SIGNS],
        "stats": {
            "visitsToday": len(checks),
            "toCheck": sum(1 for c in checks if c["stage"] in ("scheduled", "checked_in")),
            "readyForDoctor": sum(1 for c in checks if c["stage"] == "ready"),
            "patients": len(patients),
            "nurses": nurses,
            "patientsPerNurse": round(len(patients) / nurses, 1) if nurses else None,
            "givenToday": sum(1 for m in medications if m["status"] == "Given"),
            "dueToday": sum(1 for m in medications if m["status"] == "Pending"),
            "openRequests": sum(1 for r in requests if r["status"] in ("Pending", "In progress")),
        },
    }
