"""Healthcare professional module: one patient record shared by the doctor, nurse, midwife and BHW.

It joins the caseload the clinic works from (`patients`) to the community registry (`mothers`),
so a mother a BHW registers is on the doctor's caseload, and a check-up, referral or home visit
recorded by anyone shows on everyone's view of her record.

Tables added here
-----------------
medical_assessments — the doctor's assessment, diagnosis, treatment plan and recommendations
lab_results         — laboratory results; abnormal ones wait for a doctor's review
patient_activity    — the history of every update to a mother's record (who, what, when)
notifications       — in-app notifications for staff and mothers

Columns added to `patients`: mother_id, barangay, contact, address, edd, risk_level,
assigned_midwife_id, assigned_bhw_id, registered_by.

Access rules
------------
- Doctors, nurses and midwives work with every mother at the facility.
- A BHW sees only the mothers assigned to her (the ones she registered, or that a midwife or
  doctor assigned to her), and never assessments or laboratory results.
- What each role may record is listed in PERMISSIONS and checked on every request.
"""

import json
from datetime import date, timedelta

import mothers as mothers_module
import nursing
import referrals as referrals_module
import risk as risk_module
from bookings import update_next_visit
from common import (DATE_RE, TIME_RE, local_today, query_all, query_one, setting, sql_time, table_columns, text,
                    utc_day_start, utc_now)
from db import to_patient

DOCTOR_ROLES = ("physician", "provider")
CLINICAL_ROLES = ("physician", "provider", "nurse", "midwife")
STAFF_ROLES = (*CLINICAL_ROLES, "bhw")
APPROVER_ROLES = CLINICAL_ROLES
REGISTER_ROLES = ("bhw", "midwife", "physician", "provider")
MOTHER_ROLES = ("mother", "patient")
ADMIN_ROLES = ("admin", "sysadmin", "rhu_admin")

ROLE_LABELS = {"physician": "Doctor", "provider": "Doctor", "nurse": "Nurse", "midwife": "Midwife", "bhw": "BHW"}

PERMISSIONS = {
    "physician": {"vitals", "schedule", "checkup", "assessment", "lab", "lab_review", "refer", "remind", "edit", "assign", "risk"},
    "provider": {"vitals", "schedule", "checkup", "assessment", "lab", "lab_review", "refer", "remind", "edit", "assign", "risk"},
    "nurse": {"vitals", "checkup", "lab", "refer", "remind", "edit"},
    "midwife": {"vitals", "schedule", "checkup", "observation", "lab", "refer", "remind", "edit", "assign"},
    "bhw": {"home_visit", "observation", "refer", "remind", "edit"},
    # Administrators manage records (details and who looks after each mother) but record no care.
    "sysadmin": {"edit", "assign"},
    "rhu_admin": {"edit", "assign"},
    "admin": {"edit", "assign"},
}

# Signs a BHW, midwife or nurse asks about. Any of them means the mother should be seen.
WARNING_SIGNS = (
    "Vaginal bleeding",
    "Severe headache or blurred vision",
    "Swelling of face or hands",
    "Fever",
    "Baby moving less",
    "Water broke / leaking fluid",
    "Severe abdominal pain",
    "Convulsions or fainting",
    "Difficulty breathing",
)

REFERRAL_TARGETS = {"physician": "Doctor", "midwife": "Midwife", "nurse": "Nurse"}
HIGH_SYSTOLIC, HIGH_DIASTOLIC = 140, 90
DUE_SOON_DAYS = 30


def _today():
    return local_today()


def _error(status, message):
    return {"status": status, "error": message}


# ── Schema ────────────────────────────────────────────────────────────────────

PATIENT_COLUMNS = {
    "mother_id": "INTEGER",
    "barangay": "TEXT NOT NULL DEFAULT ''",
    "contact": "TEXT NOT NULL DEFAULT ''",
    "address": "TEXT NOT NULL DEFAULT ''",
    "edd": "TEXT NOT NULL DEFAULT ''",
    "risk_level": "TEXT NOT NULL DEFAULT ''",
    "assigned_midwife_id": "INTEGER",
    "assigned_bhw_id": "INTEGER",
    "registered_by": "INTEGER",
}


def setup_care(db):
    existing = table_columns(db, "patients")
    for column, definition in PATIENT_COLUMNS.items():
        if column not in existing:
            db.execute(f"ALTER TABLE patients ADD COLUMN {column} {definition}")
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS medical_assessments (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          patient_id      TEXT NOT NULL REFERENCES patients(id),
          assessment      TEXT NOT NULL,
          diagnosis       TEXT NOT NULL DEFAULT '',
          treatment_plan  TEXT NOT NULL DEFAULT '',
          recommendations TEXT NOT NULL DEFAULT '',
          risk_level      TEXT NOT NULL DEFAULT '',
          created_by      INTEGER NOT NULL,
          created_by_name TEXT NOT NULL,
          created_at      TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS lab_results (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          patient_id       TEXT NOT NULL REFERENCES patients(id),
          test_name        TEXT NOT NULL,
          result           TEXT NOT NULL,
          abnormal         INTEGER NOT NULL DEFAULT 0,
          taken_on         TEXT NOT NULL,
          note             TEXT NOT NULL DEFAULT '',
          recorded_by_name TEXT NOT NULL,
          reviewed_by_name TEXT NOT NULL DEFAULT '',
          reviewed_at      TEXT NOT NULL DEFAULT '',
          review_note      TEXT NOT NULL DEFAULT '',
          created_at       TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS patient_activity (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          patient_id  TEXT NOT NULL,
          actor_id    INTEGER,
          actor_name  TEXT NOT NULL DEFAULT '',
          actor_role  TEXT NOT NULL DEFAULT '',
          action      TEXT NOT NULL,
          detail      TEXT NOT NULL DEFAULT '',
          created_at  TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS notifications (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id     INTEGER NOT NULL REFERENCES users(id),
          kind        TEXT NOT NULL DEFAULT 'info',
          title       TEXT NOT NULL,
          body        TEXT NOT NULL DEFAULT '',
          patient_id  TEXT NOT NULL DEFAULT '',
          dedupe_key  TEXT NOT NULL DEFAULT '',
          created_at  TEXT NOT NULL DEFAULT (datetime('now')),
          read_at     TEXT NOT NULL DEFAULT ''
        )
        """
    )
    db.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS notifications_once ON notifications (user_id, dedupe_key) WHERE dedupe_key <> ''"
    )
    # What the doctor chose to share with the mother: she sees only these on her dashboard.
    for table in ("lab_results", "medical_assessments"):
        if "shared_with_mother" not in table_columns(db, table):
            db.execute(f"ALTER TABLE {table} ADD COLUMN shared_with_mother INTEGER NOT NULL DEFAULT 0")
    db.execute("CREATE INDEX IF NOT EXISTS patient_activity_by_patient ON patient_activity (patient_id, id)")


# ── History and notifications ────────────────────────────────────────────────

def log_activity(db, patient_id, user, action, detail=""):
    db.execute(
        "INSERT INTO patient_activity (patient_id, actor_id, actor_name, actor_role, action, detail) VALUES (?, ?, ?, ?, ?, ?)",
        (patient_id, user.get("id") if user else None, (user or {}).get("name", ""), (user or {}).get("role", ""),
         action, detail[:500]),
    )


def notify_user(db, user_id, kind, title, body="", patient_id="", dedupe=""):
    if not user_id:
        return False
    cursor = db.execute(
        """INSERT OR IGNORE INTO notifications (user_id, kind, title, body, patient_id, dedupe_key)
           VALUES (?, ?, ?, ?, ?, ?)""",
        (user_id, kind, title[:160], body[:500], patient_id or "", dedupe),
    )
    return cursor.rowcount > 0


def notify_roles(db, roles, kind, title, body="", patient_id="", exclude=None, dedupe=""):
    placeholders = ", ".join("?" for _ in roles)
    rows = query_all(db, f"SELECT id FROM users WHERE role IN ({placeholders}) AND status = 'active'", tuple(roles))
    for row in rows:
        if row["id"] != exclude:
            notify_user(db, row["id"], kind, title, body, patient_id, dedupe)


def _mother_user_id(db, patient):
    return patient.get("user_id") if patient else None


def list_notifications(db, user, limit=40):
    _add_due_notifications(db, user)
    items = query_all(
        db,
        """SELECT id, kind, title, body, patient_id AS patientId, created_at AS createdAt, read_at <> '' AS read
           FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?""",
        (user["id"], limit),
    )
    for item in items:
        item["read"] = bool(item["read"])
    unread = query_one(db, "SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at = ''", (user["id"],))["n"]
    return {"notifications": items, "unread": unread}


def mark_notifications_read(db, user, notification_id=None):
    if notification_id is None:
        return db.execute(
            "UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at = ''", (user["id"],)
        ).rowcount
    return db.execute(
        "UPDATE notifications SET read_at = datetime('now') WHERE id = ? AND user_id = ? AND read_at = ''",
        (notification_id, user["id"]),
    ).rowcount


def reminder_days(db):
    """How many days ahead a mother is reminded of a check-up (an administrator setting, 1 to 7)."""
    try:
        return max(1, min(int(setting(db, "reminder_days", "2")), 7))
    except ValueError:
        return 2


def _add_due_notifications(db, user):
    """Reminders that come due by date: a mother's check-up in the next few days (the administrator
    sets how many), and for a BHW, a check-up one of her mothers missed. Each is sent once."""
    today = _today()
    if user["role"] in MOTHER_ROLES:
        patient = query_one(db, "SELECT id, mother_id FROM patients WHERE user_id = ?", (user["id"],))
        last_day = (today + timedelta(days=reminder_days(db))).isoformat()
        rows = query_all(
            db,
            """SELECT id, starts_on, starts_at, title FROM visits
               WHERE (created_by = ? OR patient_id = ?) AND starts_on BETWEEN ? AND ?
                 AND status = 'scheduled' AND approval = 'approved'""",
            (user["email"], patient["id"] if patient else "", today.isoformat(), last_day),
        )
        for row in rows:
            notify_user(db, user["id"], "reminder", "Check-up coming up",
                        f"{row['title']} on {_nice_date(row['starts_on'])} at {_clock(row['starts_at'])}.",
                        dedupe=f"upcoming-{row['id']}")
        # Prenatal and postnatal visits the midwife or BHW arranged in the community registry.
        if patient and patient.get("mother_id"):
            for kind, table in (("prenatal", "prenatal_visits"), ("postnatal", "postnatal_visits")):
                for row in query_all(
                    db,
                    f"""SELECT id, scheduled_for FROM {table} WHERE mother_id = ? AND status = 'scheduled'
                          AND substr(scheduled_for, 1, 10) BETWEEN ? AND ?""",
                    (patient["mother_id"], today.isoformat(), last_day),
                ):
                    notify_user(db, user["id"], "reminder", f"{kind.title()} visit coming up",
                                f"{kind.title()} check-up on {_nice_date(row['scheduled_for'][:10])}.",
                                dedupe=f"upcoming-{kind}-{row['id']}")
    elif user["role"] == "bhw":
        for item in missed_appointments(db, user):
            notify_user(db, user["id"], "missed", f"{item['name']} missed a check-up",
                        f"{item['title']} on {_nice_date(item['date'])}. Please follow her up.",
                        patient_id=item["patientId"], dedupe=f"missed-{item['visitId']}")


# ── Patients and access ──────────────────────────────────────────────────────

def _patient_row(db, patient_id):
    return query_one(db, "SELECT * FROM patients WHERE id = ?", (text(patient_id),))


def can_view(user, row):
    if not row:
        return False
    if user["role"] in CLINICAL_ROLES:
        return True
    return user["role"] == "bhw" and row.get("assigned_bhw_id") == user["id"]


def allowed(user, permission):
    return permission in PERMISSIONS.get(user["role"], set())


def scoped_rows(db, user):
    if user["role"] == "bhw":
        return query_all(db, "SELECT * FROM patients WHERE assigned_bhw_id = ? ORDER BY name", (user["id"],))
    if user["role"] in CLINICAL_ROLES or user["role"] in ADMIN_ROLES:
        return query_all(db, "SELECT * FROM patients ORDER BY name")
    return []


def _user_name(db, user_id):
    row = query_one(db, "SELECT name FROM users WHERE id = ?", (user_id,)) if user_id else None
    return row["name"] if row else ""


def _gestation(edd_text, today=None):
    """Weeks of pregnancy and days to the due date, from the expected delivery date."""
    if not edd_text or not DATE_RE.fullmatch(edd_text):
        return None, None
    today = today or _today()
    days_left = (date.fromisoformat(edd_text) - today).days
    weeks = 40 - (days_left // 7) - (1 if days_left % 7 else 0)
    return max(0, min(weeks, 45)), days_left


def _due_soon(row):
    days_left = _gestation(row.get("edd"))[1]
    return days_left is not None and 0 <= days_left <= DUE_SOON_DAYS and not _is_postpartum(row)


def _is_postpartum(row):
    return "postpartum" in f"{row.get('stage', '')} {row.get('gestation', '')}".lower()


def _is_high_risk(row):
    flag = f"{row.get('flag', '')} {row.get('stage', '')}".lower()
    return row.get("risk_level") == "high" or "high risk" in flag or "elevated" in flag


def patient_out(db, row, detail=False):
    patient = to_patient(row)
    weeks, days_left = _gestation(row.get("edd"))
    patient.update({
        "motherId": row.get("mother_id"),
        "barangay": row.get("barangay") or "",
        "contact": row.get("contact") or "",
        "address": row.get("address") or "",
        "edd": row.get("edd") or "",
        "gestationWeeks": weeks,
        "daysToDue": days_left,
        "riskLevel": row.get("risk_level") or ("high" if _is_high_risk(row) else ""),
        "postpartum": _is_postpartum(row),
        "assignedMidwifeId": row.get("assigned_midwife_id"),
        "assignedBhwId": row.get("assigned_bhw_id"),
        "hasAccount": bool(row.get("user_id")),
    })
    if detail:
        patient["assignedMidwife"] = _user_name(db, row.get("assigned_midwife_id"))
        patient["assignedBhw"] = _user_name(db, row.get("assigned_bhw_id"))
    return patient


def list_patients(db, user):
    return [patient_out(db, row) for row in scoped_rows(db, user)]


def ensure_mother(db, user, row):
    """The community-registry record for a caseload patient, created the first time it is needed
    (a referral, home visit or check-up). Returns the mother id."""
    if row.get("mother_id") and query_one(db, "SELECT id FROM mothers WHERE id = ?", (row["mother_id"],)):
        return row["mother_id"]
    key = mothers_module._make_duplicate_key(row["name"], "caseload:" + row["id"])
    existing = query_one(db, "SELECT id FROM mothers WHERE duplicate_key = ?", (key,))
    if existing:
        mother_id = existing["id"]
    else:
        mother_id = db.execute(
            """INSERT INTO mothers (name, address_area, barangay_id, contact, edd, assigned_bhw_id, status,
                                    duplicate_key, consent_recorded_at, created_by)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (row["name"], row.get("address") or "", row.get("barangay") or "", row.get("contact") or None,
             row.get("edd") or None, row.get("assigned_bhw_id"), "postpartum" if _is_postpartum(row) else "prenatal",
             key, "Caseload record " + sql_time(utc_now()), user["id"]),
        ).lastrowid
    db.execute("UPDATE patients SET mother_id = ? WHERE id = ?", (mother_id, row["id"]))
    row["mother_id"] = mother_id
    return mother_id


def _parse_date(value, label, allow_future=True, allow_past=True):
    value = text(value)
    if not value:
        return "", None
    if not DATE_RE.fullmatch(value):
        return "", _error(400, f"Please enter a valid {label}.")
    try:
        day = date.fromisoformat(value)
    except ValueError:
        return "", _error(400, f"Please enter a valid {label}.")
    if not allow_future and day > _today():
        return "", _error(400, f"The {label} cannot be in the future.")
    if not allow_past and day < _today():
        return "", _error(400, f"The {label} cannot be in the past.")
    return value, None


def keep_risk_mark(row, stage):
    """A stage rewritten from the due date (or on giving birth) keeps the high-risk mark that older
    records carry in their stage text, so editing a due date never clears a mother's risk."""
    old = (row.get("stage") or "").lower()
    if ("high risk" in old or "elevated" in old) and "high risk" not in stage.lower():
        return f"{stage} · High risk"
    return stage


def _stage_text(edd):
    weeks, days_left = _gestation(edd)
    if weeks is None:
        return "Prenatal", ""
    if days_left < -14:
        return "Due date passed", f"Due {edd}"
    return f"{weeks} weeks · Prenatal", f"{weeks} weeks"


def register_mother(db, user, data):
    """A BHW, midwife or doctor registers a pregnant woman. Creates her registry record and her
    caseload record together. Returns {"patient": ...} or {"status", "error"}."""
    name = text(data.get("name"))
    barangay = text(data.get("barangay"))
    contact = text(data.get("contact"))
    address = text(data.get("address"))
    if not name or len(name) > 150:
        return _error(400, "Please enter the mother's full name.")
    if not barangay:
        return _error(400, "Please enter her barangay.")
    if len(contact) > 40 or len(address) > 200 or len(barangay) > 80:
        return _error(400, "Contact, address or barangay is too long.")
    if data.get("consent") is not True:
        return _error(400, "Record her consent before saving her details.")
    dob, problem = _parse_date(data.get("dateOfBirth"), "date of birth", allow_future=False)
    if problem:
        return problem
    edd, problem = _parse_date(data.get("edd"), "expected delivery date")
    if problem:
        return problem
    gravida, para = data.get("gravida"), data.get("para")
    for value, label in ((gravida, "Pregnancies (G)"), (para, "Births (P)")):
        if value not in (None, "") and (not isinstance(value, int) or not 0 <= value <= 20):
            return _error(400, f"{label} must be a number from 0 to 20.")

    bhw_id = user["id"] if user["role"] == "bhw" else _role_user(db, data.get("assignedBhwId"), ("bhw",))
    midwife_id = user["id"] if user["role"] == "midwife" else _role_user(db, data.get("assignedMidwifeId"), ("midwife",))
    result = mothers_module.create_mother(db, user, {
        "name": name, "dateOfBirth": dob, "addressArea": address, "barangayId": barangay, "contact": contact,
        "edd": edd, "assignedBhwId": bhw_id, "consentRecordedAt": sql_time(utc_now()),
    })
    if "mother" not in result:
        return result
    mother_id = result["mother"]["id"]
    if isinstance(gravida, int) and gravida >= 1:
        mothers_module.add_pregnancy_history(db, user, mother_id, {
            "gravida": gravida, "para": para if isinstance(para, int) else 0,
            "previousComplications": text(data.get("complications"))[:300]})

    patient_id = f"MH-{_today().year}-{mother_id:04d}"
    while query_one(db, "SELECT id FROM patients WHERE id = ?", (patient_id,)):
        patient_id += "B"
    stage, gestation = _stage_text(edd)
    history = f"G{gravida}P{para if isinstance(para, int) else 0}" if isinstance(gravida, int) else ""
    db.execute(
        """INSERT INTO patients (id, name, display_id, stage, gestation, update_text, status, flag, history,
                                 mother_id, barangay, contact, address, edd, assigned_bhw_id, assigned_midwife_id,
                                 registered_by)
           VALUES (?, ?, ?, ?, ?, ?, 'Active', 'New registration', ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (patient_id, name, patient_id, stage, gestation, f"Registered by {user['name']}", history, mother_id,
         barangay, contact, address, edd, bhw_id, midwife_id, user["id"]),
    )
    log_activity(db, patient_id, user, "registered", f"Registered in {barangay}" + (f", due {edd}" if edd else ""))
    notify_roles(db, ("midwife",), "registration", "New mother registered",
                 f"{name} · {barangay}. Registered by {user['name']}.", patient_id, exclude=user["id"])
    return {"patient": patient_out(db, _patient_row(db, patient_id), detail=True)}


def _role_user(db, user_id, roles):
    try:
        user_id = int(user_id)
    except (TypeError, ValueError):
        return None
    row = query_one(db, "SELECT id, role FROM users WHERE id = ?", (user_id,))
    return row["id"] if row and row["role"] in roles else None


def update_details(db, user, row, data):
    """Updates contact details, due date, assignments and risk level. Returns the patient."""
    changes, history = {}, []
    for key, column, label, limit in (("contact", "contact", "Contact number", 40), ("address", "address", "Address", 200),
                                      ("barangay", "barangay", "Barangay", 80)):
        if key in data:
            value = text(data.get(key))
            if len(value) > limit:
                return _error(400, f"{label} is too long.")
            if value != (row.get(column) or ""):
                changes[column] = value
                history.append(f"{label} updated")
    if "edd" in data:
        edd, problem = _parse_date(data.get("edd"), "expected delivery date")
        if problem:
            return problem
        if edd != (row.get("edd") or ""):
            changes["edd"] = edd
            if edd and not _is_postpartum(row):
                stage, changes["gestation"] = _stage_text(edd)
                changes["stage"] = keep_risk_mark(row, stage)
            history.append(f"Due date set to {edd or 'unknown'}")
    if "assignedMidwifeId" in data or "assignedBhwId" in data:
        if not allowed(user, "assign"):
            return _error(403, "Only a doctor or midwife can assign mothers.")
        for key, column, roles, label in (("assignedMidwifeId", "assigned_midwife_id", ("midwife",), "midwife"),
                                          ("assignedBhwId", "assigned_bhw_id", ("bhw",), "BHW")):
            if key not in data:
                continue
            new_id = _role_user(db, data.get(key), roles) if data.get(key) not in (None, "") else None
            if data.get(key) not in (None, "") and new_id is None:
                return _error(400, f"Choose a {label} from the list.")
            if new_id != row.get(column):
                changes[column] = new_id
                history.append(f"Assigned {label}: {_user_name(db, new_id) or 'none'}")
                if new_id:
                    notify_user(db, new_id, "assignment", f"{row['name']} was assigned to you",
                                f"Assigned by {user['name']}.", row["id"])
    if "riskLevel" in data:
        if not allowed(user, "risk"):
            return _error(403, "Only a doctor can set the risk level.")
        level = text(data.get("riskLevel"))
        if level not in ("", "low", "high"):
            return _error(400, "Risk level must be low or high.")
        if level != (row.get("risk_level") or ""):
            changes.update(_risk_changes(row, level))
            history.append(f"Risk level set to {level or 'not set'}")
            if level == "high":
                notify_roles(db, ADMIN_ROLES, "risk", f"{row['name']} is a high-risk pregnancy",
                             f"Marked high risk by {user['name']}.", row["id"])
    if not changes:
        return {"patient": patient_out(db, row, detail=True)}
    assignments = ", ".join(f"{column} = ?" for column in changes)
    db.execute(f"UPDATE patients SET {assignments}, updated_at = datetime('now') WHERE id = ?", (*changes.values(), row["id"]))
    if row.get("mother_id"):
        # The community registry keeps the same details, so the BHW's lists stay in step.
        registry = {"contact": "contact", "address": "address_area", "barangay": "barangay_id", "edd": "edd",
                    "assigned_bhw_id": "assigned_bhw_id"}
        for column, registry_column in registry.items():
            if column in changes:
                value = changes[column]
                if column in ("contact", "edd") and not value:
                    value = None
                db.execute(f"UPDATE mothers SET {registry_column} = ?, updated_at = datetime('now') WHERE id = ?",
                           (value, row["mother_id"]))
    log_activity(db, row["id"], user, "details_updated", "; ".join(history))
    return {"patient": patient_out(db, _patient_row(db, row["id"]), detail=True)}


def _risk_changes(row, level):
    changes = {"risk_level": level}
    if level == "high":
        changes["flag"] = "High risk"
    elif (row.get("flag") or "") == "High risk":
        changes["flag"] = ""
    return changes


# ── The patient record ───────────────────────────────────────────────────────

def get_record(db, user, row, full=None):
    """The shared record. `full` adds assessments, laboratory results and vital signs; it defaults to the
    clinical roles. The administrator's read-only view passes full=True."""
    clinical = user["role"] in CLINICAL_ROLES if full is None else full
    patient_id = row["id"]
    record = {
        "patient": patient_out(db, row, detail=True),
        "permissions": sorted(PERMISSIONS.get(user["role"], set())),
        "warningSigns": list(WARNING_SIGNS),
        "visits": query_all(
            db,
            """SELECT id, starts_on AS date, starts_at AS time, title, status, approval, decision_note AS note
               FROM visits WHERE patient_id = ? ORDER BY starts_on DESC, starts_at DESC LIMIT 30""",
            (patient_id,)),
        "checkups": _checkups(db, row, include_notes=clinical),
        "referrals": _referrals(db, row),
        "homeVisits": _home_visits(db, row),
        "history": query_all(
            db,
            """SELECT action, detail, actor_name AS actor, actor_role AS role, created_at AS at
               FROM patient_activity WHERE patient_id = ? ORDER BY id DESC LIMIT 60""",
            (patient_id,)),
    }
    if clinical:
        record["vitals"] = query_all(
            db,
            """SELECT systolic, diastolic, pulse, temperature, weight_kg AS weightKg, note, recorded_by AS recordedBy,
                      recorded_at AS recordedAt FROM nurse_vitals WHERE patient_id = ? ORDER BY id DESC LIMIT 12""",
            (patient_id,))
        record["assessments"] = query_all(
            db,
            """SELECT id, assessment, diagnosis, treatment_plan AS treatmentPlan, recommendations, risk_level AS riskLevel,
                      created_by_name AS doctor, created_at AS createdAt, updated_at AS updatedAt
               FROM medical_assessments WHERE patient_id = ? ORDER BY id DESC""",
            (patient_id,))
        record["labs"] = [_lab_out(lab) for lab in query_all(
            db, "SELECT * FROM lab_results WHERE patient_id = ? ORDER BY taken_on DESC, id DESC", (patient_id,))]
        record["flags"] = query_all(
            db,
            """SELECT observation, status, raised_at AS raisedAt FROM risk_flags WHERE mother_id = ?
               ORDER BY id DESC LIMIT 10""",
            (row.get("mother_id") or -1,))
    return record


def _checkups(db, row, include_notes=True):
    if not row.get("mother_id"):
        return []
    items = []
    for kind, table in (("prenatal", "prenatal_visits"), ("postnatal", "postnatal_visits")):
        for visit in query_all(
            db,
            f"""SELECT v.id, v.scheduled_for AS date, v.status, v.vitals, v.observations, u.name AS recordedBy
                FROM {table} v LEFT JOIN users u ON u.id = COALESCE(v.performed_by, v.created_by)
                WHERE v.mother_id = ?""",
            (row["mother_id"],),
        ):
            visit["kind"] = kind
            visit["vitals"] = json.loads(visit["vitals"] or "{}")
            if not include_notes:
                visit["observations"] = ""
            items.append(visit)
    return sorted(items, key=lambda item: (item["date"], item["id"]), reverse=True)


def _referral_target(value):
    if value.startswith("role:"):
        return REFERRAL_TARGETS.get(value[5:], value[5:])
    return value


def _referrals(db, row):
    if not row.get("mother_id"):
        return []
    items = query_all(
        db,
        """SELECT r.id, r.to_facility_or_user AS target, r.reason, r.status, r.created_at AS createdAt,
                  r.updated_at AS updatedAt, u.name AS referredBy
           FROM referrals r LEFT JOIN users u ON u.id = r.from_user_id
           WHERE r.mother_id = ? ORDER BY r.id DESC""",
        (row["mother_id"],))
    for item in items:
        item["targetLabel"] = _referral_target(item["target"])
    return items


def _home_visits(db, row):
    if not row.get("mother_id"):
        return []
    items = query_all(
        db,
        """SELECT h.id, h.scheduled_for AS date, h.status, h.notes, h.checklist_answers AS answers, u.name AS bhw
           FROM home_visits h LEFT JOIN users u ON u.id = h.bhw_id WHERE h.mother_id = ?
           ORDER BY h.scheduled_for DESC, h.id DESC""",
        (row["mother_id"],))
    for item in items:
        answers = json.loads(item.pop("answers") or "{}")
        item["warningSigns"] = answers.get("warningSigns", []) if isinstance(answers, dict) else []
    return items


def _lab_out(lab):
    return {
        "id": lab["id"], "testName": lab["test_name"], "result": lab["result"], "abnormal": bool(lab["abnormal"]),
        "takenOn": lab["taken_on"], "note": lab["note"], "recordedBy": lab["recorded_by_name"],
        "reviewedBy": lab["reviewed_by_name"], "reviewedAt": lab["reviewed_at"], "reviewNote": lab["review_note"],
        "patientId": lab["patient_id"],
    }


# ── Recording care ───────────────────────────────────────────────────────────

def _measure(data, key, low, high, label, whole=False):
    value = data.get(key)
    if value in (None, ""):
        return None, None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None, _error(400, f"{label} must be a number.")
    if not low <= number <= high:
        return None, _error(400, f"{label} must be between {low} and {high}.")
    return (int(round(number)) if whole else round(number, 1)), None


CHECKUP_MEASURES = (
    ("systolic", 60, 260, "Systolic BP", True), ("diastolic", 30, 160, "Diastolic BP", True),
    ("pulse", 30, 220, "Pulse", True), ("temperature", 33, 43, "Temperature", False),
    ("weightKg", 25, 250, "Weight", False), ("fetalHeartRate", 60, 220, "Fetal heart rate", True),
    ("fundalHeight", 5, 50, "Fundal height", False),
)


def add_checkup(db, user, row, data):
    kind = text(data.get("kind")) or "prenatal"
    if kind not in ("prenatal", "postnatal"):
        return _error(400, "Choose prenatal or postnatal.")
    day, problem = _parse_date(data.get("date") or _today().isoformat(), "check-up date", allow_future=False)
    if problem:
        return problem
    vitals = {}
    for key, low, high, label, whole in CHECKUP_MEASURES:
        value, problem = _measure(data, key, low, high, label, whole)
        if problem:
            return problem
        if value is not None:
            vitals[key] = value
    if ("systolic" in vitals) != ("diastolic" in vitals):
        return _error(400, "Enter both numbers of the blood pressure.")
    notes = text(data.get("notes"))[:1000]
    if not vitals and not notes:
        return _error(400, "Enter at least one measurement or a note.")
    next_date, problem = _parse_date(data.get("nextVisitDate"), "next visit date", allow_past=False)
    if problem:
        return problem
    next_time = text(data.get("nextVisitTime")) or "09:00"
    if next_date and not TIME_RE.fullmatch(next_time):
        return _error(400, "Please enter the next visit time.")

    mother_id = ensure_mother(db, user, row)
    table = "prenatal_visits" if kind == "prenatal" else "postnatal_visits"
    checkup_id = db.execute(
        f"""INSERT INTO {table} (mother_id, scheduled_for, status, performed_by, vitals, observations, created_by)
            VALUES (?, ?, 'completed', ?, ?, ?, ?)""",
        (mother_id, day, user["id"], json.dumps(vitals), notes, user["id"]),
    ).lastrowid
    vital_values = {key: vitals.get(key) for key in nursing.VITAL_KEYS}
    if any(value is not None for value in vital_values.values()):
        nursing._save_vitals(db, user, {"id": row["id"], "name": row["name"]}, vital_values,
                             f"{kind.title()} check-up", f"{kind.title()} check-up by {user['name']}")
    else:
        db.execute("UPDATE patients SET update_text = ?, updated_at = datetime('now') WHERE id = ?",
                   (f"{kind.title()} check-up by {user['name']}", row["id"]))
    summary = _vitals_summary(vitals)
    log_activity(db, row["id"], user, "checkup", f"{kind.title()} check-up on {day}" + (f": {summary}" if summary else ""))

    if vitals.get("systolic", 0) >= HIGH_SYSTOLIC or vitals.get("diastolic", 0) >= HIGH_DIASTOLIC:
        db.execute("UPDATE patients SET flag = 'Elevated BP' WHERE id = ? AND flag IN ('', 'New registration')", (row["id"],))
        _alert_attention(db, user, row, f"Blood pressure {vitals['systolic']}/{vitals['diastolic']} at a {kind} check-up.")
    if next_date:
        _schedule(db, user, row, next_date, next_time, f"{kind.title()} check-up")
    return {"checkup": {"id": checkup_id, "kind": kind, "date": day, "vitals": vitals}}


def _vitals_summary(vitals):
    parts = []
    if "systolic" in vitals:
        parts.append(f"BP {vitals['systolic']}/{vitals['diastolic']}")
    if "weightKg" in vitals:
        parts.append(f"{vitals['weightKg']:g} kg")
    if "fetalHeartRate" in vitals:
        parts.append(f"FHR {vitals['fetalHeartRate']}")
    return ", ".join(parts)


def _alert_attention(db, user, row, reason):
    """Tells the doctors (and the mother's midwife) that she needs medical attention. The administrators
    are told too, for the high-risk monitoring list."""
    notify_roles(db, DOCTOR_ROLES, "attention", f"{row['name']} needs medical attention", reason, row["id"], exclude=user["id"])
    notify_roles(db, ADMIN_ROLES, "attention", f"{row['name']} needs medical attention", reason, row["id"])
    if row.get("assigned_midwife_id") and row["assigned_midwife_id"] != user["id"]:
        notify_user(db, row["assigned_midwife_id"], "attention", f"{row['name']} needs medical attention", reason, row["id"])


def _schedule(db, user, row, day, time, title):
    visit_id = db.execute(
        """INSERT INTO visits (patient_id, patient_name, starts_on, starts_at, title, clinician, location, room, status,
                               created_by, approval, decided_by, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, '', '', 'scheduled', ?, 'approved', ?, datetime('now'))""",
        (row["id"], row["name"], day, time, title, user["name"], user["email"], user["name"]),
    ).lastrowid
    update_next_visit(db, row["id"])
    notify_user(db, _mother_user_id(db, row), "appointment", "New check-up scheduled",
                f"{title} on {_nice_date(day)} at {_clock(time)}, arranged by {user['name']}.", row["id"])
    log_activity(db, row["id"], user, "visit_scheduled", f"{title} on {day} at {time}")
    return visit_id


def add_assessment(db, user, row, data, assessment_id=None):
    fields = {key: text(data.get(key))[:2000] for key in ("assessment", "diagnosis", "treatmentPlan", "recommendations")}
    if not fields["assessment"]:
        return _error(400, "Please write the assessment.")
    level = text(data.get("riskLevel"))
    if level not in ("", "low", "high"):
        return _error(400, "Risk level must be low or high.")
    values = (fields["assessment"], fields["diagnosis"], fields["treatmentPlan"], fields["recommendations"], level)
    if assessment_id:
        current = query_one(db, "SELECT id FROM medical_assessments WHERE id = ? AND patient_id = ?", (assessment_id, row["id"]))
        if not current:
            return _error(404, "Assessment not found.")
        db.execute(
            """UPDATE medical_assessments SET assessment = ?, diagnosis = ?, treatment_plan = ?, recommendations = ?,
                      risk_level = ?, updated_at = datetime('now') WHERE id = ?""",
            (*values, assessment_id))
        log_activity(db, row["id"], user, "assessment_updated", fields["diagnosis"] or fields["assessment"][:120])
    else:
        assessment_id = db.execute(
            """INSERT INTO medical_assessments (patient_id, assessment, diagnosis, treatment_plan, recommendations,
                                                risk_level, created_by, created_by_name)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (row["id"], *values, user["id"], user["name"])).lastrowid
        log_activity(db, row["id"], user, "assessment", fields["diagnosis"] or fields["assessment"][:120])
    if level and level != (row.get("risk_level") or ""):
        changes = _risk_changes(row, level)
        db.execute(f"UPDATE patients SET {', '.join(f'{c} = ?' for c in changes)}, updated_at = datetime('now') WHERE id = ?",
                   (*changes.values(), row["id"]))
        log_activity(db, row["id"], user, "risk", f"Risk level set to {level}")
        if level == "high":
            notify_roles(db, ("midwife", "nurse"), "risk", f"{row['name']} is a high-risk pregnancy",
                         f"Marked high risk by {user['name']}." + (f" {fields['diagnosis']}" if fields["diagnosis"] else ""),
                         row["id"], exclude=user["id"])
            notify_roles(db, ADMIN_ROLES, "risk", f"{row['name']} is a high-risk pregnancy",
                         f"Marked high risk by {user['name']}.", row["id"])
    if data.get("shareWithMother") and fields["recommendations"]:
        db.execute("UPDATE medical_assessments SET shared_with_mother = 1 WHERE id = ?", (assessment_id,))
        notify_user(db, _mother_user_id(db, row), "recommendation", "Advice from your doctor",
                    f"{user['name']}: {fields['recommendations']}", row["id"])
    return {"assessment": {"id": assessment_id}}


def add_lab(db, user, row, data):
    test_name = text(data.get("testName"))[:120]
    result = text(data.get("result"))[:500]
    if not test_name or not result:
        return _error(400, "Enter the test and its result.")
    taken_on, problem = _parse_date(data.get("takenOn") or _today().isoformat(), "test date", allow_future=False)
    if problem:
        return problem
    abnormal = bool(data.get("abnormal"))
    lab_id = db.execute(
        """INSERT INTO lab_results (patient_id, test_name, result, abnormal, taken_on, note, recorded_by_name)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        (row["id"], test_name, result, int(abnormal), taken_on, text(data.get("note"))[:500], user["name"])).lastrowid
    log_activity(db, row["id"], user, "lab", f"{test_name}: {result}" + (" (abnormal)" if abnormal else ""))
    if abnormal:
        notify_roles(db, DOCTOR_ROLES, "lab", f"Abnormal lab result · {row['name']}", f"{test_name}: {result}",
                     row["id"], exclude=user["id"])
    return {"lab": {"id": lab_id}}


def review_lab(db, user, lab_id, data):
    lab = query_one(db, "SELECT * FROM lab_results WHERE id = ?", (lab_id,))
    if not lab:
        return _error(404, "Lab result not found.")
    note = text(data.get("note"))[:500]
    db.execute(
        "UPDATE lab_results SET reviewed_by_name = ?, reviewed_at = datetime('now'), review_note = ? WHERE id = ?",
        (user["name"], note, lab_id))
    row = _patient_row(db, lab["patient_id"])
    log_activity(db, lab["patient_id"], user, "lab_reviewed", f"{lab['test_name']} reviewed" + (f": {note}" if note else ""))
    if data.get("shareWithMother") and row:
        db.execute("UPDATE lab_results SET shared_with_mother = 1 WHERE id = ?", (lab_id,))
        notify_user(db, _mother_user_id(db, row), "lab", "Your lab result was reviewed",
                    f"{lab['test_name']} · {note or 'Reviewed by ' + user['name']}", row["id"])
    return {"lab": _lab_out(query_one(db, "SELECT * FROM lab_results WHERE id = ?", (lab_id,)))}


def _warning_signs(data):
    signs = data.get("warningSigns") or []
    if not isinstance(signs, list):
        return None
    return [sign for sign in signs if sign in WARNING_SIGNS]


def add_home_visit(db, user, row, data):
    day, problem = _parse_date(data.get("date") or _today().isoformat(), "visit date", allow_future=False)
    if problem:
        return problem
    signs = _warning_signs(data)
    if signs is None:
        return _error(400, "Warning signs must be a list.")
    notes = text(data.get("notes"))[:1000]
    if not notes and not signs:
        return _error(400, "Write what you found, or tick a warning sign.")
    mother_id = ensure_mother(db, user, row)
    visit_id = db.execute(
        """INSERT INTO home_visits (mother_id, bhw_id, scheduled_for, status, checklist_answers, notes)
           VALUES (?, ?, ?, 'completed', ?, ?)""",
        (mother_id, user["id"], day, json.dumps({"warningSigns": signs}), notes)).lastrowid
    log_activity(db, row["id"], user, "home_visit",
                 f"Home visit on {day}" + (f"; warning signs: {', '.join(signs)}" if signs else ""))
    if signs:
        _flag_warning_signs(db, user, row, mother_id, signs, notes, visit_id)
    return {"homeVisit": {"id": visit_id, "warningSigns": signs}}


def add_observation(db, user, row, data):
    note = text(data.get("note"))[:1000]
    signs = _warning_signs(data)
    if signs is None:
        return _error(400, "Warning signs must be a list.")
    if not note and not signs:
        return _error(400, "Write the observation, or tick a warning sign.")
    mother_id = ensure_mother(db, user, row)
    if signs:
        _flag_warning_signs(db, user, row, mother_id, signs, note)
    else:
        risk_module.record_observation(db, user, mother_id, {"observation": note})
    log_activity(db, row["id"], user, "observation", note or ", ".join(signs))
    return {"ok": True, "warningSigns": signs}


def _flag_warning_signs(db, user, row, mother_id, signs, note, visit_id=None):
    observation = "Warning signs: " + ", ".join(signs) + (f". {note}" if note else "")
    risk_module.record_observation(db, user, mother_id, {"observation": observation[:1000], "visitId": visit_id})
    db.execute("UPDATE patients SET flag = 'Warning signs', updated_at = datetime('now') WHERE id = ?", (row["id"],))
    _alert_attention(db, user, row, f"Reported by {user['name']}: {', '.join(signs)}.")


def refer(db, user, row, data):
    target = text(data.get("to"))
    facility = text(data.get("facility"))[:120]
    reason = text(data.get("reason"))[:1000]
    urgent = text(data.get("urgency")) == "urgent"
    if target not in (*REFERRAL_TARGETS, "facility"):
        return _error(400, "Choose who to refer her to.")
    if target == "facility" and not facility:
        return _error(400, "Enter the facility's name.")
    if not reason:
        return _error(400, "Write the reason for the referral.")
    mother_id = ensure_mother(db, user, row)
    due_by = sql_time(utc_now() + timedelta(hours=24 if urgent else 72))
    result = referrals_module.create_referral(db, user, {
        "mother_id": mother_id, "to_facility_or_user": facility if target == "facility" else f"role:{target}",
        "reason": ("URGENT · " if urgent else "") + reason, "due_by": due_by})
    if "referral" not in result:
        return result
    label = facility or REFERRAL_TARGETS[target]
    log_activity(db, row["id"], user, "referral", f"Referred to {label}" + (" (urgent)" if urgent else "") + f": {reason}")
    roles = DOCTOR_ROLES if target in ("physician", "facility") else (target,)
    notify_roles(db, roles, "referral", f"{'Urgent referral' if urgent else 'New referral'} · {row['name']}",
                 f"From {user['name']} ({ROLE_LABELS.get(user['role'], user['role'])}): {reason}", row["id"], exclude=user["id"])
    if urgent:
        # Keep a more specific flag (high risk, elevated BP, warning signs) when there is one.
        db.execute("UPDATE patients SET flag = 'Referred', updated_at = datetime('now') WHERE id = ? AND flag IN ('', 'New registration')",
                   (row["id"],))
    return {"referral": {**result["referral"], "targetLabel": label}}


def may_update_referral(user, target):
    """A referral sent to a role is updated by someone in that role; one sent to a facility,
    by a doctor or midwife (or the RHU admin)."""
    role = "physician" if user["role"] == "provider" else user["role"]
    if role == "rhu_admin":
        return True
    if target.startswith("role:"):
        return target == f"role:{role}"
    return role in ("physician", "midwife")


def referral_status_changed(db, user, referral):
    """After a referral moves on, the person who made it and the mother's record hear about it."""
    row = query_one(db, "SELECT * FROM patients WHERE mother_id = ?", (referral["mother_id"],))
    name = row["name"] if row else "A mother"
    notify_user(db, referral["from_user_id"] if referral["from_user_id"] != user["id"] else None, "referral",
                f"Referral {referral['status']} · {name}", f"Updated by {user['name']}.", row["id"] if row else "")
    if row:
        log_activity(db, row["id"], user, "referral_status", f"Referral {referral['status']}")


REMINDER_KINDS = {
    "checkup": "Check-up reminder",
    "education": "Health education",
    "instruction": "Care instructions",
}


def remind(db, user, row, data):
    kind = text(data.get("kind")) or "checkup"
    if kind not in REMINDER_KINDS:
        return _error(400, "Choose the kind of message.")
    message = text(data.get("message"))[:800]
    if not message and kind == "checkup":
        upcoming = query_one(
            db,
            """SELECT starts_on, starts_at, title FROM visits WHERE patient_id = ? AND starts_on >= ?
                 AND status = 'scheduled' AND approval = 'approved' ORDER BY starts_on, starts_at LIMIT 1""",
            (row["id"], _today().isoformat()))
        message = (f"Please come for your {upcoming['title'].lower()} on {_nice_date(upcoming['starts_on'])} "
                   f"at {_clock(upcoming['starts_at'])}." if upcoming
                   else "Please schedule your next check-up with the clinic.")
    if not message:
        return _error(400, "Write the message.")
    delivered = notify_user(db, _mother_user_id(db, row), kind, REMINDER_KINDS[kind], f"{message} — {user['name']}", row["id"])
    log_activity(db, row["id"], user, "reminder",
                 f"{REMINDER_KINDS[kind]}: {message}" + ("" if delivered else " (no app account: tell her in person)"))
    return {"delivered": delivered}


# ── Appointments: a mother's request waits for the care team ────────────────

def pending_requests(db):
    return query_all(
        db,
        """SELECT id, patient_id AS patientId, patient_name AS name, starts_on AS date, starts_at AS time, title,
                  booked_at AS requestedAt
           FROM visits WHERE approval = 'pending' AND starts_on >= ? ORDER BY starts_on, starts_at""",
        (_today().isoformat(),))


def decide_request(db, user, visit_id, data):
    decision = text(data.get("decision"))
    if decision not in ("approve", "decline"):
        return _error(400, "Choose approve or decline.")
    note = text(data.get("note"))[:300]
    visit = query_one(db, "SELECT * FROM visits WHERE id = ?", (visit_id,))
    if not visit:
        return _error(404, "Appointment request not found.")
    if visit["approval"] != "pending":
        return _error(409, f"This request was already {visit['approval']}.")
    approval = "approved" if decision == "approve" else "declined"
    db.execute(
        """UPDATE visits SET approval = ?, decided_by = ?, decided_at = datetime('now'), decision_note = ?,
                  seen_by_care_team = 1, clinician = CASE WHEN ? = 'approved' THEN ? ELSE clinician END
           WHERE id = ?""",
        (approval, user["name"], note, approval, user["name"], visit_id))
    if visit["patient_id"]:
        update_next_visit(db, visit["patient_id"])
        log_activity(db, visit["patient_id"], user, f"request_{approval}",
                     f"{visit['title']} on {visit['starts_on']} at {visit['starts_at']}" + (f": {note}" if note else ""))
    mother = query_one(db, "SELECT id FROM users WHERE email = ?", (visit["created_by"],))
    when = f"{visit['title']} on {_nice_date(visit['starts_on'])} at {_clock(visit['starts_at'])}"
    if approval == "approved":
        notify_user(db, mother["id"] if mother else None, "appointment", "Check-up confirmed",
                    f"{when} is confirmed by {user['name']}." + (f" {note}" if note else ""), visit["patient_id"] or "")
    else:
        notify_user(db, mother["id"] if mother else None, "appointment", "Check-up request declined",
                    f"{when} could not be confirmed" + (f": {note}" if note else ".") + " Please choose another time.",
                    visit["patient_id"] or "")
    return {"visit": {"id": visit_id, "approval": approval, "note": note, "decidedBy": user["name"]}}


# ── Dashboards ───────────────────────────────────────────────────────────────

def _brief(db, row):
    patient = patient_out(db, row)
    return {key: patient[key] for key in ("id", "name", "displayId", "stage", "gestation", "bloodPressure", "flag",
                                          "barangay", "contact", "edd", "gestationWeeks", "daysToDue", "riskLevel",
                                          "appointment", "postpartum", "hasAccount")}


def missed_appointments(db, user, rows=None):
    rows = rows if rows is not None else scoped_rows(db, user)
    ids = [row["id"] for row in rows]
    if not ids:
        return []
    placeholders = ", ".join("?" for _ in ids)
    return query_all(
        db,
        f"""SELECT id AS visitId, patient_id AS patientId, patient_name AS name, starts_on AS date, starts_at AS time, title
            FROM visits WHERE patient_id IN ({placeholders}) AND starts_on < ? AND status = 'scheduled'
              AND approval = 'approved' ORDER BY starts_on DESC LIMIT 30""",
        (*ids, _today().isoformat()))


def _upcoming(db, ids, days=7):
    if not ids:
        return []
    today = _today()
    placeholders = ", ".join("?" for _ in ids)
    return query_all(
        db,
        f"""SELECT id AS visitId, patient_id AS patientId, patient_name AS name, starts_on AS date, starts_at AS time,
                   title, approval
            FROM visits WHERE patient_id IN ({placeholders}) AND starts_on BETWEEN ? AND ?
              AND status = 'scheduled' AND approval <> 'declined' ORDER BY starts_on, starts_at LIMIT 40""",
        (*ids, today.isoformat(), (today + timedelta(days=days)).isoformat()))


def _open_referrals(db, user, rows):
    mother_ids = [row["mother_id"] for row in rows if row.get("mother_id")]
    if not mother_ids:
        return []
    placeholders = ", ".join("?" for _ in mother_ids)
    params = list(mother_ids)
    where = f"r.mother_id IN ({placeholders}) AND r.status <> 'closed'"
    if user["role"] == "bhw":
        where += " AND r.from_user_id = ?"
        params.append(user["id"])
    elif user["role"] in DOCTOR_ROLES:
        where += " AND (r.to_facility_or_user = 'role:physician' OR r.to_facility_or_user NOT LIKE 'role:%')"
    else:
        where += " AND r.to_facility_or_user = ?"
        params.append(f"role:{user['role']}")
    items = query_all(
        db,
        f"""SELECT r.id, r.reason, r.status, r.created_at AS createdAt, r.to_facility_or_user AS target,
                   p.id AS patientId, p.name, u.name AS referredBy
            FROM referrals r JOIN patients p ON p.mother_id = r.mother_id LEFT JOIN users u ON u.id = r.from_user_id
            WHERE {where} ORDER BY r.id DESC LIMIT 30""",
        tuple(params))
    for item in items:
        item["targetLabel"] = _referral_target(item["target"])
    return items


def dashboard(db, user):
    rows = scoped_rows(db, user)
    ids = [row["id"] for row in rows]
    pregnant = [row for row in rows if not _is_postpartum(row)]
    due_soon = sorted((row for row in pregnant if _due_soon(row)), key=lambda row: row["edd"])
    high_risk = [row for row in rows if _is_high_risk(row)]
    referrals = _open_referrals(db, user, rows)
    result = {
        "role": user["role"],
        "stats": {
            "mothers": len(rows), "pregnant": len(pregnant), "postpartum": len(rows) - len(pregnant),
            "highRisk": len(high_risk), "dueSoon": len(due_soon), "openReferrals": len(referrals),
        },
        "highRisk": [_brief(db, row) for row in high_risk][:20],
        "dueSoon": [_brief(db, row) for row in due_soon][:20],
        "upcoming": _upcoming(db, ids),
        "referrals": referrals,
        "missed": missed_appointments(db, user, rows),
    }
    result["stats"]["missed"] = len(result["missed"])
    if user["role"] in APPROVER_ROLES:
        result["pending"] = pending_requests(db)
        result["stats"]["pendingRequests"] = len(result["pending"])
    if user["role"] in DOCTOR_ROLES:
        labs = query_all(
            db,
            """SELECT l.*, p.name FROM lab_results l JOIN patients p ON p.id = l.patient_id
               WHERE l.reviewed_at = '' ORDER BY l.abnormal DESC, l.taken_on DESC LIMIT 30""")
        result["labsToReview"] = [{**_lab_out(lab), "name": lab["name"]} for lab in labs]
        result["stats"]["labsToReview"] = len(labs)
        attention = [{"patientId": r["patientId"], "name": r["name"], "reason": f"Referral: {r['reason']}",
                      "kind": "referral", "at": r["createdAt"]} for r in referrals]
        attention += [{"patientId": lab["patientId"], "name": lab["name"], "kind": "lab", "at": lab["takenOn"],
                       "reason": f"Abnormal {lab['testName']}: {lab['result']}"}
                      for lab in result["labsToReview"] if lab["abnormal"]]
        listed = {item["patientId"] for item in attention}
        attention += [{"patientId": row["id"], "name": row["name"], "kind": "flag", "at": row["updated_at"],
                       "reason": row["flag"]} for row in rows
                      if row["id"] not in listed and row.get("flag") in ("Elevated BP", "Warning signs", "Referred")]
        result["attention"] = attention[:30]
    if user["role"] == "midwife":
        result["myMothers"] = [_brief(db, row) for row in rows if row.get("assigned_midwife_id") == user["id"]]
    if user["role"] == "bhw":
        result["mothers"] = [_brief(db, row) for row in rows]
    return result


def staff_directory(db, roles=("midwife", "bhw")):
    placeholders = ", ".join("?" for _ in roles)
    return query_all(db, f"SELECT id, name, role FROM users WHERE role IN ({placeholders}) AND status = 'active' ORDER BY name",
                     tuple(roles))


# ── Community report ─────────────────────────────────────────────────────────

def community_report(db, user, month=None):
    today = _today()
    month = text(month) or today.strftime("%Y-%m")
    try:
        start = date.fromisoformat(month + "-01")
    except ValueError:
        return _error(400, "Choose a month.")
    end = (start.replace(day=28) + timedelta(days=4)).replace(day=1)
    rows = scoped_rows(db, user)
    ids = [row["id"] for row in rows]
    mother_ids = [row["mother_id"] for row in rows if row.get("mother_id")]

    def count(sql, keys, extra=()):
        if not keys:
            return 0
        placeholders = ", ".join("?" for _ in keys)
        return query_one(db, sql.format(ids=placeholders), (*keys, *extra))["n"]

    span = (start.isoformat(), end.isoformat())
    stamp = (utc_day_start(start), utc_day_start(end))
    barangays = {}
    for row in rows:
        entry = barangays.setdefault(row.get("barangay") or "Not recorded", {"mothers": 0, "highRisk": 0, "postpartum": 0})
        entry["mothers"] += 1
        entry["highRisk"] += int(_is_high_risk(row))
        entry["postpartum"] += int(_is_postpartum(row))
    pregnant = [row for row in rows if not _is_postpartum(row)]
    return {
        "month": month,
        "scope": "Your assigned mothers" if user["role"] == "bhw" else "All mothers at the facility",
        "totals": {
            "mothers": len(rows),
            "registered": count("SELECT COUNT(*) AS n FROM patient_activity WHERE patient_id IN ({ids}) AND action = 'registered' "
                                "AND created_at >= ? AND created_at < ?", ids, stamp),
            "pregnant": len(pregnant),
            "postpartum": len(rows) - len(pregnant),
            "highRisk": sum(1 for row in rows if _is_high_risk(row)),
            "dueNext30Days": sum(1 for row in pregnant if _due_soon(row)),
            "homeVisits": count("SELECT COUNT(*) AS n FROM home_visits WHERE mother_id IN ({ids}) AND status = 'completed' "
                                "AND scheduled_for >= ? AND scheduled_for < ?", mother_ids, span),
            "checkups": count("SELECT COUNT(*) AS n FROM prenatal_visits WHERE mother_id IN ({ids}) AND status = 'completed' "
                              "AND scheduled_for >= ? AND scheduled_for < ?", mother_ids, span)
            + count("SELECT COUNT(*) AS n FROM postnatal_visits WHERE mother_id IN ({ids}) AND status = 'completed' "
                    "AND scheduled_for >= ? AND scheduled_for < ?", mother_ids, span),
            "missedAppointments": count("SELECT COUNT(*) AS n FROM visits WHERE patient_id IN ({ids}) AND status = 'scheduled' "
                                        "AND approval = 'approved' AND starts_on >= ? AND starts_on < ? AND starts_on < ?",
                                        ids, (*span, today.isoformat())),
            "referralsMade": count("SELECT COUNT(*) AS n FROM referrals WHERE mother_id IN ({ids}) AND created_at >= ? "
                                   "AND created_at < ?", mother_ids, stamp),
            "referralsOpen": count("SELECT COUNT(*) AS n FROM referrals WHERE mother_id IN ({ids}) AND status <> 'closed'",
                                   mother_ids),
            "warningSigns": count("SELECT COUNT(*) AS n FROM risk_flags WHERE mother_id IN ({ids}) AND raised_at >= ? "
                                  "AND raised_at < ?", mother_ids, stamp),
            "remindersSent": count("SELECT COUNT(*) AS n FROM patient_activity WHERE patient_id IN ({ids}) AND action = 'reminder' "
                                   "AND created_at >= ? AND created_at < ?", ids, stamp),
        },
        "barangays": [{"barangay": name, **values} for name, values in sorted(barangays.items())],
    }


# ── Small formatting helpers ─────────────────────────────────────────────────

def _nice_date(iso):
    try:
        day = date.fromisoformat(iso)
    except (TypeError, ValueError):
        return iso
    return f"{day.strftime('%a')} {day.day} {day.strftime('%b')}"


def _clock(value):
    try:
        hour, minute = (int(part) for part in str(value).split(":"))
    except ValueError:
        return value
    return f"{(hour % 12) or 12}:{minute:02d} {'AM' if hour < 12 else 'PM'}"
