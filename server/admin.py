"""Administrator module: oversight of the whole system.

The administrator (sysadmin, rhu_admin, or the older admin role) manages accounts, the registry of
pregnant women, appointments and clinic schedules, high-risk monitoring, reports, settings,
announcements, barangays and facilities, and reads the activity log.

Tables added here
-----------------
barangays          — the barangays the health center serves
facilities         — health facilities (RHU, barangay health stations, hospitals, lying-in clinics)
system_settings    — settings the administrator can change (facility name, hotline, reminders…)
announcements      — health announcements for mothers, staff or everyone
health_schedules   — clinic sessions (prenatal clinic, postnatal clinic, immunization day…)

Columns added to `users`: phone, facility_id, barangay_id.

Every function returns plain data, or {"status", "error"} when the request is refused. The routes
in app.py write the audit log.
"""
import re
import sqlite3
from contextlib import contextmanager
from datetime import date, timedelta

import care
import referrals as referrals_module
from bookings import update_next_visit
from common import DATE_RE, TIME_RE, account_id, query_all, query_one, setting, table_columns, text, utc_day_start
from users import EMAIL_RE

ADMIN_ROLES = ("admin", "sysadmin", "rhu_admin")
MOTHER_ROLES = ("mother", "patient")
STAFF_ROLES = ("bhw", "midwife", "nurse", "physician", "provider", "caretaker")
ASSIGNABLE_ROLES = ("mother", "bhw", "midwife", "nurse", "physician", "rhu_admin", "sysadmin", "caretaker")

SETTINGS = {
    "facility_name": {"label": "Main health facility", "default": "Rural Health Unit", "max": 120},
    "facility_contact": {"label": "Facility contact number", "default": "", "max": 40},
    "emergency_hotline": {"label": "Emergency hotline", "default": "911", "max": 40},
    "clinic_hours": {"label": "Clinic hours", "default": "Monday to Friday, 8:00 AM to 5:00 PM", "max": 120},
    "reminder_days": {"label": "Days before a check-up that mothers get a reminder", "default": "2",
                      "kind": "number", "min": 1, "max": 7},
    "self_registration": {"label": "Mothers can create their own account", "default": "on", "kind": "switch"},
}
# Settings a mother sees on her dashboard (how to reach the facility).
PUBLIC_SETTINGS = ("facility_name", "facility_contact", "emergency_hotline", "clinic_hours")

FACILITY_KINDS = {
    "rhu": "Rural Health Unit", "bhs": "Barangay Health Station", "hospital": "Hospital",
    "lying_in": "Lying-in clinic", "clinic": "Private clinic", "other": "Other",
}
SERVICES = ("Prenatal clinic", "Postnatal clinic", "Immunization", "Family planning", "Laboratory",
            "Health education class", "Other")
SCHEDULE_STATUSES = ("scheduled", "completed", "cancelled")
AUDIENCES = ("all", "mothers", "staff")
PRIORITIES = ("normal", "important", "urgent")
APPOINTMENT_STATUSES = ("scheduled", "completed", "missed", "cancelled")
RECORD_STATUSES = ("Active", "Delivered", "Transferred", "Closed")

PHONE_RE = re.compile(r"^\+?[0-9 ()\-]{7,20}$")

# Activity-log categories, by the action names the routes write.
ACTIVITY_CATEGORIES = {
    "signins": {"login", "login_google", "logout", "login_failed", "login_suspended", "register", "register_google",
                "password_reset_requested", "password_reset_completed"},
    "accounts": {"account_invited", "account_suspended", "account_activated", "account_updated"},
    "settings": {"settings_updated", "announcement_created", "announcement_updated", "barangay_created",
                 "barangay_updated", "facility_created", "facility_updated", "schedule_created", "schedule_updated",
                 "indicator_created", "education_item_created"},
    "reports": {"report_exported", "admin_report_viewed", "community_report_viewed", "monthly_report_viewed"},
}
RECORD_VIEW_ACTIONS = ("patient_view", "mother_view", "caretaker_view", "care_record_view", "admin_mother_view")


def _error(status, message):
    return {"status": status, "error": message}


def _today():
    return care._today()


def _date(value, label, required=False, allow_past=True):
    """Returns (iso date or '', error or None)."""
    value = text(value)
    if not value:
        return "", (_error(400, f"Choose the {label}.") if required else None)
    if not DATE_RE.fullmatch(value):
        return "", _error(400, f"Enter the {label} as YYYY-MM-DD.")
    try:
        day = date.fromisoformat(value)
    except ValueError:
        return "", _error(400, f"Choose a valid {label}.")
    if not allow_past and day < _today():
        return "", _error(400, f"The {label} cannot be in the past.")
    return value, None


def _time(value, label):
    value = text(value)
    if not TIME_RE.fullmatch(value):
        return "", _error(400, f"Choose the {label}.")
    hour, minute = (int(part) for part in value.split(":"))
    if hour > 23 or minute > 59:
        return "", _error(400, f"Choose a valid {label}.")
    return value, None


def _flag(value, default=True):
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    return str(value).lower() in ("1", "true", "yes", "on")


class _Refused(Exception):
    """Carries a refusal out of an all-or-nothing change, so what was written before it is undone."""

    def __init__(self, result):
        super().__init__(result.get("error", ""))
        self.result = result


@contextmanager
def _all_or_nothing(db):
    """The connection commits each statement on its own: a savepoint keeps a change that is refused half
    way (say a valid name, then an unknown midwife) from being saved in part."""
    db.execute("SAVEPOINT admin_change")
    try:
        yield
    except BaseException:
        db.execute("ROLLBACK TO admin_change")
        db.execute("RELEASE admin_change")
        raise
    db.execute("RELEASE admin_change")


def _atomic(db, change, *args):
    """Runs change(db, *args); when it returns a refusal, nothing it wrote is kept."""
    try:
        with _all_or_nothing(db):
            result = change(db, *args)
            if "error" in result:
                raise _Refused(result)
            return result
    except _Refused as refused:
        return refused.result


def _id_or_none(db, table, value):
    """Returns (id or None, ok). An empty value means none; an id that does not exist is not ok."""
    if value in (None, "", 0, "0"):
        return None, True
    try:
        row_id = int(value)
    except (TypeError, ValueError):
        return None, False
    return (row_id, True) if query_one(db, f"SELECT id FROM {table} WHERE id = ?", (row_id,)) else (None, False)


# ── Schema ────────────────────────────────────────────────────────────────────

def setup_admin(db):
    existing = table_columns(db, "users")
    for column, definition in (("phone", "TEXT NOT NULL DEFAULT ''"), ("facility_id", "INTEGER"),
                               ("barangay_id", "INTEGER")):
        if column not in existing:
            db.execute(f"ALTER TABLE users ADD COLUMN {column} {definition}")
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS barangays (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          name            TEXT NOT NULL UNIQUE COLLATE NOCASE,
          municipality    TEXT NOT NULL DEFAULT '',
          population      INTEGER,
          contact_person  TEXT NOT NULL DEFAULT '',
          contact_number  TEXT NOT NULL DEFAULT '',
          active          INTEGER NOT NULL DEFAULT 1,
          created_at      TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS facilities (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          name            TEXT NOT NULL,
          kind            TEXT NOT NULL DEFAULT 'rhu',
          barangay_id     INTEGER REFERENCES barangays(id),
          address         TEXT NOT NULL DEFAULT '',
          contact_number  TEXT NOT NULL DEFAULT '',
          hours           TEXT NOT NULL DEFAULT '',
          active          INTEGER NOT NULL DEFAULT 1,
          created_at      TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS system_settings (
          key         TEXT PRIMARY KEY,
          value       TEXT NOT NULL,
          updated_by  TEXT NOT NULL DEFAULT '',
          updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS announcements (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          title           TEXT NOT NULL,
          body            TEXT NOT NULL,
          audience        TEXT NOT NULL DEFAULT 'all' CHECK (audience IN ('all', 'mothers', 'staff')),
          priority        TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'important', 'urgent')),
          starts_on       TEXT NOT NULL,
          ends_on         TEXT NOT NULL DEFAULT '',
          active          INTEGER NOT NULL DEFAULT 1,
          created_by      INTEGER,
          created_by_name TEXT NOT NULL DEFAULT '',
          created_at      TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    db.execute(
        """
        CREATE TABLE IF NOT EXISTS health_schedules (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          title        TEXT NOT NULL,
          service      TEXT NOT NULL,
          facility_id  INTEGER REFERENCES facilities(id),
          staff_id     INTEGER REFERENCES users(id),
          day          TEXT NOT NULL,
          start_time   TEXT NOT NULL,
          end_time     TEXT NOT NULL,
          notes        TEXT NOT NULL DEFAULT '',
          status       TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'completed', 'cancelled')),
          created_by   INTEGER,
          created_at   TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    db.execute("CREATE INDEX IF NOT EXISTS health_schedules_by_day ON health_schedules (day)")
    # Barangays already named on mothers' records start the list, so nothing has to be typed twice.
    if query_one(db, "SELECT COUNT(*) AS n FROM barangays")["n"] == 0:
        names = query_all(
            db,
            """SELECT DISTINCT TRIM(barangay) AS name FROM patients WHERE TRIM(barangay) <> ''
               UNION SELECT DISTINCT TRIM(barangay_id) FROM mothers WHERE TRIM(COALESCE(barangay_id, '')) <> ''""")
        for row in names:
            db.execute("INSERT OR IGNORE INTO barangays (name) VALUES (?)", (row["name"][:80],))


# ── Settings ──────────────────────────────────────────────────────────────────

def list_settings(db):
    saved = {row["key"]: row for row in query_all(db, "SELECT key, value, updated_by, updated_at FROM system_settings")}
    items = []
    for key, spec in SETTINGS.items():
        row = saved.get(key)
        items.append({
            "key": key, "label": spec["label"], "kind": spec.get("kind", "text"),
            "value": row["value"] if row else spec["default"], "default": spec["default"],
            "min": spec.get("min"), "max": spec.get("max"),
            "updatedBy": row["updated_by"] if row else "", "updatedAt": row["updated_at"] if row else "",
        })
    return items


def public_settings(db):
    return {key: setting(db, key, SETTINGS[key]["default"]) for key in PUBLIC_SETTINGS}


def save_settings(db, user, data):
    values = data.get("settings") if isinstance(data.get("settings"), dict) else data
    changed = []
    clean = {}
    for key, raw in values.items():
        spec = SETTINGS.get(key)
        if not spec:
            return _error(400, f"Unknown setting: {key}.")
        kind = spec.get("kind", "text")
        if kind == "number":
            try:
                number = int(raw)
            except (TypeError, ValueError):
                return _error(400, f"{spec['label']} must be a whole number.")
            if not spec["min"] <= number <= spec["max"]:
                return _error(400, f"{spec['label']} must be from {spec['min']} to {spec['max']}.")
            clean[key] = str(number)
        elif kind == "switch":
            clean[key] = "on" if _flag(raw, default=False) else "off"
        else:
            value = text(raw)
            if len(value) > spec["max"]:
                return _error(400, f"{spec['label']} can be up to {spec['max']} characters.")
            if key == "facility_name" and not value:
                return _error(400, "Enter the facility name.")
            clean[key] = value
    for key, value in clean.items():
        if value != setting(db, key, SETTINGS[key]["default"]):
            changed.append(key)
        db.execute(
            """INSERT INTO system_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, datetime('now'))
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by,
                                              updated_at = excluded.updated_at""",
            (key, value, user["name"]))
    return {"settings": list_settings(db), "changed": changed}


# ── Barangays and facilities ─────────────────────────────────────────────────

def list_barangays(db):
    rows = query_all(db, "SELECT * FROM barangays ORDER BY name COLLATE NOCASE")
    mothers = {row["name"].lower(): row["n"] for row in query_all(
        db, "SELECT TRIM(barangay) AS name, COUNT(*) AS n FROM patients GROUP BY LOWER(TRIM(barangay))")}
    staff = {row["barangay_id"]: row["n"] for row in query_all(
        db, "SELECT barangay_id, COUNT(*) AS n FROM users WHERE barangay_id IS NOT NULL GROUP BY barangay_id")}
    places = {row["barangay_id"]: row["n"] for row in query_all(
        db, "SELECT barangay_id, COUNT(*) AS n FROM facilities WHERE barangay_id IS NOT NULL GROUP BY barangay_id")}
    return [{
        "id": row["id"], "name": row["name"], "municipality": row["municipality"], "population": row["population"],
        "contactPerson": row["contact_person"], "contactNumber": row["contact_number"], "active": bool(row["active"]),
        "mothers": mothers.get(row["name"].lower(), 0), "staff": staff.get(row["id"], 0),
        "facilities": places.get(row["id"], 0), "updatedAt": row["updated_at"],
    } for row in rows]


def save_barangay(db, data, barangay_id=None):
    current = None
    if barangay_id is not None:
        current = query_one(db, "SELECT * FROM barangays WHERE id = ?", (barangay_id,))
        if not current:
            return _error(404, "Barangay not found.")
    name = text(data.get("name", current["name"] if current else ""))
    if not name or len(name) > 80:
        return _error(400, "Enter the barangay name (up to 80 characters).")
    municipality = text(data.get("municipality", current["municipality"] if current else ""))[:80]
    population = data.get("population", current["population"] if current else None)
    if population in ("", None):
        population = None
    else:
        try:
            population = int(population)
        except (TypeError, ValueError):
            return _error(400, "Population must be a whole number.")
        if not 0 <= population <= 10_000_000:
            return _error(400, "Population must be a whole number from 0 up.")
    contact_person = text(data.get("contactPerson", current["contact_person"] if current else ""))[:100]
    contact_number = text(data.get("contactNumber", current["contact_number"] if current else ""))
    if contact_number and not PHONE_RE.fullmatch(contact_number):
        return _error(400, "Enter a valid contact number.")
    active = _flag(data.get("active"), bool(current["active"]) if current else True)
    try:
        if current:
            if name.lower() != current["name"].lower() or name != current["name"]:
                # Mothers' records name the barangay as text: keep them in step with the new name.
                db.execute("UPDATE patients SET barangay = ? WHERE LOWER(TRIM(barangay)) = LOWER(?)", (name, current["name"]))
                db.execute("UPDATE mothers SET barangay_id = ? WHERE LOWER(TRIM(barangay_id)) = LOWER(?)",
                           (name, current["name"]))
            db.execute(
                """UPDATE barangays SET name = ?, municipality = ?, population = ?, contact_person = ?,
                          contact_number = ?, active = ?, updated_at = datetime('now') WHERE id = ?""",
                (name, municipality, population, contact_person, contact_number, int(active), barangay_id))
        else:
            barangay_id = db.execute(
                """INSERT INTO barangays (name, municipality, population, contact_person, contact_number, active)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (name, municipality, population, contact_person, contact_number, int(active))).lastrowid
    except sqlite3.IntegrityError:
        return _error(409, "A barangay with this name is already listed.")
    return {"barangay": next(item for item in list_barangays(db) if item["id"] == barangay_id)}


def list_facilities(db):
    rows = query_all(
        db,
        """SELECT f.*, b.name AS barangay_name,
                  (SELECT COUNT(*) FROM users u WHERE u.facility_id = f.id) AS staff
           FROM facilities f LEFT JOIN barangays b ON b.id = f.barangay_id ORDER BY f.name COLLATE NOCASE""")
    return [{
        "id": row["id"], "name": row["name"], "kind": row["kind"], "kindLabel": FACILITY_KINDS.get(row["kind"], row["kind"]),
        "barangayId": row["barangay_id"], "barangay": row["barangay_name"] or "", "address": row["address"],
        "contactNumber": row["contact_number"], "hours": row["hours"], "active": bool(row["active"]),
        "staff": row["staff"], "updatedAt": row["updated_at"],
    } for row in rows]


def save_facility(db, data, facility_id=None):
    current = None
    if facility_id is not None:
        current = query_one(db, "SELECT * FROM facilities WHERE id = ?", (facility_id,))
        if not current:
            return _error(404, "Facility not found.")

    def value(key, column, default=""):
        return data.get(key, current[column] if current else default)

    name = text(value("name", "name"))
    if not name or len(name) > 120:
        return _error(400, "Enter the facility name (up to 120 characters).")
    kind = text(value("kind", "kind", "rhu"))
    if kind not in FACILITY_KINDS:
        return _error(400, "Choose the type of facility.")
    barangay_id, ok = _id_or_none(db, "barangays", value("barangayId", "barangay_id", None))
    if not ok:
        return _error(400, "Choose a barangay from the list.")
    address = text(value("address", "address"))[:200]
    contact = text(value("contactNumber", "contact_number"))
    if contact and not PHONE_RE.fullmatch(contact):
        return _error(400, "Enter a valid contact number.")
    hours = text(value("hours", "hours"))[:120]
    active = _flag(data.get("active"), bool(current["active"]) if current else True)
    if current:
        db.execute(
            """UPDATE facilities SET name = ?, kind = ?, barangay_id = ?, address = ?, contact_number = ?, hours = ?,
                      active = ?, updated_at = datetime('now') WHERE id = ?""",
            (name, kind, barangay_id, address, contact, hours, int(active), facility_id))
    else:
        facility_id = db.execute(
            """INSERT INTO facilities (name, kind, barangay_id, address, contact_number, hours, active)
               VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (name, kind, barangay_id, address, contact, hours, int(active))).lastrowid
    return {"facility": next(item for item in list_facilities(db) if item["id"] == facility_id)}


# ── Accounts ─────────────────────────────────────────────────────────────────

def _account_out(row):
    return {
        "id": row["id"], "accountId": account_id(row["id"]), "email": row["email"], "name": row["name"],
        "role": row["role"], "status": row["status"], "created_at": row["created_at"],
        "phone": row.get("phone") or "", "facilityId": row.get("facility_id"), "facility": row.get("facility_name") or "",
        "barangayId": row.get("barangay_id"), "barangay": row.get("barangay_name") or "",
        "lastSignIn": row.get("last_sign_in") or "",
    }


ACCOUNT_SQL = """
    SELECT u.id, u.email, u.name, u.role, u.status, u.created_at, u.phone, u.facility_id, u.barangay_id,
           f.name AS facility_name, b.name AS barangay_name,
           (SELECT MAX(a.at) FROM audit_log a WHERE a.user_email = u.email COLLATE NOCASE
              AND a.action IN ('login', 'login_google')) AS last_sign_in
    FROM users u LEFT JOIN facilities f ON f.id = u.facility_id LEFT JOIN barangays b ON b.id = u.barangay_id
"""


def list_accounts(db):
    return [_account_out(row) for row in query_all(db, ACCOUNT_SQL + " ORDER BY u.status = 'pending' DESC, u.created_at, u.id")]


def get_account(db, account_row_id):
    row = query_one(db, ACCOUNT_SQL + " WHERE u.id = ?", (account_row_id,))
    return _account_out(row) if row else None


def update_account(db, actor, account_row_id, data):
    """Edits an account's name, email, role, phone and assignment (facility and barangay)."""
    return _atomic(db, _update_account, actor, account_row_id, data)


def _update_account(db, actor, account_row_id, data):
    row = query_one(db, "SELECT * FROM users WHERE id = ?", (account_row_id,))
    if not row:
        return _error(404, "Account not found.")
    changes, summary = {}, []
    if "name" in data:
        name = text(data.get("name"))
        if not name or len(name) > 100:
            return _error(400, "Enter the person's name.")
        if name != row["name"]:
            changes["name"] = name
            summary.append("name")
    if "email" in data:
        email = text(data.get("email")).lower()
        if not EMAIL_RE.fullmatch(email):
            return _error(400, "Enter a valid email address.")
        if email != row["email"].lower():
            if query_one(db, "SELECT id FROM users WHERE email = ? AND id <> ?", (email, account_row_id)):
                return _error(409, "Another account already uses this email.")
            changes["email"] = email
            summary.append("email")
    if "role" in data and text(data.get("role")) != row["role"]:
        # An older role that is left as it is (admin, provider, patient) is not checked against today's list.
        role = text(data.get("role"))
        if role not in ASSIGNABLE_ROLES:
            return _error(400, "Choose a role from the list.")
        if account_row_id == actor["id"]:
            return _error(400, "You cannot change your own role.")
        if (row["role"] in MOTHER_ROLES) != (role in MOTHER_ROLES):
            return _error(400, "A mother's account cannot become a staff account, or the other way round. "
                               "Create a separate account instead.")
        changes["role"] = role
        summary.append(f"role {row['role']} → {role}")
    if "phone" in data:
        phone = text(data.get("phone"))
        if phone and not PHONE_RE.fullmatch(phone):
            return _error(400, "Enter a valid phone number.")
        if phone != (row.get("phone") or ""):
            changes["phone"] = phone
            summary.append("phone")
    for key, column, table, label in (("facilityId", "facility_id", "facilities", "facility"),
                                      ("barangayId", "barangay_id", "barangays", "barangay")):
        if key in data:
            new_id, ok = _id_or_none(db, table, data.get(key))
            if not ok:
                return _error(400, f"Choose a {label} from the list.")
            if new_id != row.get(column):
                changes[column] = new_id
                summary.append(label)
    if changes:
        assignments = ", ".join(f"{column} = ?" for column in changes)
        db.execute(f"UPDATE users SET {assignments} WHERE id = ?", (*changes.values(), account_row_id))
        if "email" in changes:
            # The audit log and the mother's own bookings are keyed by email: keep her visits linked.
            db.execute("UPDATE visits SET created_by = ? WHERE created_by = ?", (changes["email"], row["email"]))
        if "name" in changes and row["role"] in MOTHER_ROLES:
            db.execute("UPDATE patients SET name = ? WHERE user_id = ?", (changes["name"], account_row_id))
    return {"account": get_account(db, account_row_id), "changes": summary}


# ── Mothers (pregnant women) ─────────────────────────────────────────────────

def _visit_label(visit):
    day = date.fromisoformat(visit["starts_on"])
    label = f"{day.strftime('%a')}, {day.day} {day.strftime('%b')}"
    if visit.get("starts_at"):
        label += f" · {care._clock(visit['starts_at'])}"
    label += f" · {visit['title']}"
    return label + (" · waiting for confirmation" if visit.get("approval") == "pending" else "")


def next_visits(db):
    """Each mother's soonest visit from today on, worked out now: the label kept on her record is only
    refreshed when a visit changes, so as days pass it can name a visit that is already over."""
    rows = query_all(
        db,
        """SELECT COALESCE(v.patient_id, (SELECT p.id FROM patients p JOIN users u ON u.id = p.user_id
                                         WHERE u.email = v.created_by COLLATE NOCASE)) AS pid,
                  v.starts_on, v.starts_at, v.title, v.approval
           FROM visits v
           WHERE v.starts_on >= ? AND LOWER(COALESCE(v.status, 'scheduled')) IN ('scheduled', 'confirmed')
             AND COALESCE(v.approval, 'approved') <> 'declined'
           ORDER BY v.starts_on, v.starts_at""",
        (_today().isoformat(),))
    found = {}
    for row in rows:
        if row["pid"] and row["pid"] not in found:
            found[row["pid"]] = _visit_label(row)
    return found


def list_mothers(db):
    rows = query_all(db, "SELECT * FROM patients ORDER BY name COLLATE NOCASE")
    users = {row["id"]: row for row in query_all(db, "SELECT id, email, status FROM users")}
    names = {row["id"]: row["name"] for row in query_all(db, "SELECT id, name FROM users")}
    upcoming = next_visits(db)
    out = []
    for row in rows:
        patient = care.patient_out(db, row)
        account = users.get(row.get("user_id"))
        patient.update({
            "appointment": upcoming.get(row["id"], ""),
            "assignedMidwife": names.get(row.get("assigned_midwife_id"), ""),
            "assignedBhw": names.get(row.get("assigned_bhw_id"), ""),
            "accountEmail": account["email"] if account else "",
            "accountStatus": account["status"] if account else "",
            "highRisk": care._is_high_risk(row),
            "dueSoon": care._due_soon(row),
        })
        out.append(patient)
    return out


def mother_record(db, user, patient_id):
    row = care._patient_row(db, patient_id)
    if not row:
        return _error(404, "Mother not found.")
    record = care.get_record(db, user, row, full=True)
    account = query_one(db, "SELECT id, email, status FROM users WHERE id = ?", (row.get("user_id"),)) if row.get("user_id") else None
    record["account"] = account or None
    record["profile"] = None
    if account:
        profile = query_one(db, "SELECT * FROM patient_profiles WHERE user_id = ?", (account["id"],))
        if profile:
            record["profile"] = {key: profile[key] for key in profile if key not in ("user_id",)}
    return {"record": record}


def update_mother(db, user, patient_id, data):
    """Admin changes to a mother's record: name and record status here; contact, barangay, due date and
    assignments through the shared care module (the same rules the care team follows). All or nothing."""
    return _atomic(db, _update_mother, user, patient_id, data)


def _update_mother(db, user, patient_id, data):
    row = care._patient_row(db, patient_id)
    if not row:
        return _error(404, "Mother not found.")
    if "riskLevel" in data:
        return _error(403, "Only a doctor can set the risk level.")
    history = []
    if "name" in data:
        name = text(data.get("name"))
        if not name or len(name) > 150:
            return _error(400, "Enter the mother's full name.")
        if name != row["name"]:
            db.execute("UPDATE patients SET name = ?, updated_at = datetime('now') WHERE id = ?", (name, row["id"]))
            if row.get("mother_id"):
                db.execute("UPDATE mothers SET name = ?, updated_at = datetime('now') WHERE id = ?", (name, row["mother_id"]))
            history.append("Name updated")
    if "status" in data:
        status = text(data.get("status"))
        if status not in RECORD_STATUSES:
            return _error(400, "Choose the record status.")
        if status != row.get("status"):
            db.execute("UPDATE patients SET status = ?, updated_at = datetime('now') WHERE id = ?", (status, row["id"]))
            history.append(f"Record status set to {status}")
    if "postpartum" in data:
        postpartum = _flag(data.get("postpartum"), default=False)
        if postpartum != care._is_postpartum(row):
            if postpartum:
                db.execute("UPDATE patients SET stage = ?, gestation = 'Postpartum', updated_at = datetime('now') "
                           "WHERE id = ?", (care.keep_risk_mark(row, "Postpartum"), row["id"]))
                if row.get("mother_id"):
                    db.execute("UPDATE mothers SET status = 'postpartum' WHERE id = ?", (row["mother_id"],))
            else:
                stage, gestation = care._stage_text(row.get("edd") or "")
                db.execute("UPDATE patients SET stage = ?, gestation = ?, updated_at = datetime('now') WHERE id = ?",
                           (care.keep_risk_mark(row, stage), gestation, row["id"]))
                if row.get("mother_id"):
                    db.execute("UPDATE mothers SET status = 'prenatal' WHERE id = ?", (row["mother_id"],))
            history.append("Marked as postpartum" if postpartum else "Marked as pregnant")
    if history:
        care.log_activity(db, row["id"], user, "details_updated", "; ".join(history))
    rest = {key: data[key] for key in ("contact", "address", "barangay", "edd", "assignedMidwifeId", "assignedBhwId")
            if key in data}
    if rest:
        result = care.update_details(db, user, care._patient_row(db, patient_id), rest)
        if "patient" not in result:
            return result
    return {"patient": care.patient_out(db, care._patient_row(db, patient_id), detail=True)}


# ── Appointments ─────────────────────────────────────────────────────────────

def _appointment_out(row):
    return {
        "id": row["id"], "patientId": row["patient_id"] or "", "patientName": row["patient_name"],
        "date": row["starts_on"], "time": row["starts_at"], "title": row["title"], "clinician": row["clinician"],
        "location": row["location"], "room": row["room"], "status": row["status"],
        "approval": row.get("approval") or "approved", "decidedBy": row.get("decided_by") or "",
        "note": row.get("decision_note") or "", "barangay": row.get("barangay") or "",
    }


def list_appointments(db, date_from=None, date_to=None, status=None):
    today = _today()
    start, problem = _date(date_from, "start date")
    if problem:
        return problem
    end, problem = _date(date_to, "end date")
    if problem:
        return problem
    start = start or (today - timedelta(days=7)).isoformat()
    end = end or (today + timedelta(days=60)).isoformat()
    if end < start:
        return _error(400, "The end date must be on or after the start date.")
    sql = """SELECT v.*, p.barangay FROM visits v LEFT JOIN patients p ON p.id = v.patient_id
             WHERE v.starts_on BETWEEN ? AND ?"""
    params = [start, end]
    if status:
        if status == "pending":
            sql += " AND v.approval = 'pending'"
        elif status in APPOINTMENT_STATUSES:
            sql += " AND LOWER(v.status) = ?"
            params.append(status)
        else:
            return _error(400, "Unknown status filter.")
    rows = query_all(db, sql + " ORDER BY v.starts_on, v.starts_at LIMIT 500", tuple(params))
    items = [_appointment_out(row) for row in rows]
    week_end = (today + timedelta(days=6)).isoformat()
    summary = {
        "today": query_one(db, "SELECT COUNT(*) AS n FROM visits WHERE starts_on = ? AND status = 'scheduled' "
                               "AND approval = 'approved'", (today.isoformat(),))["n"],
        "next7Days": query_one(db, "SELECT COUNT(*) AS n FROM visits WHERE starts_on BETWEEN ? AND ? AND status = 'scheduled' "
                                   "AND approval = 'approved'", (today.isoformat(), week_end))["n"],
        "pending": query_one(db, "SELECT COUNT(*) AS n FROM visits WHERE approval = 'pending' AND starts_on >= ?",
                             (today.isoformat(),))["n"],
        "missed": query_one(db, "SELECT COUNT(*) AS n FROM visits WHERE status IN ('scheduled', 'missed') AND approval = 'approved' "
                                "AND starts_on < ? AND starts_on >= ?",
                            (today.isoformat(), (today - timedelta(days=30)).isoformat()))["n"],
    }
    return {"appointments": items, "from": start, "to": end, "summary": summary}


def create_appointment(db, user, data):
    row = care._patient_row(db, data.get("patientId"))
    if not row:
        return _error(400, "Choose the mother from the list.")
    day, problem = _date(data.get("date"), "date", required=True, allow_past=False)
    if problem:
        return problem
    time, problem = _time(data.get("time"), "time")
    if problem:
        return problem
    title = text(data.get("title"))[:80] or "Prenatal check-up"
    clinician = text(data.get("clinician"))[:100]
    location = text(data.get("location"))[:120] or setting(db, "facility_name", SETTINGS["facility_name"]["default"])
    visit_id = db.execute(
        """INSERT INTO visits (patient_id, patient_name, starts_on, starts_at, title, clinician, location, room, status,
                               created_by, approval, decided_by, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, '', 'scheduled', ?, 'approved', ?, datetime('now'))""",
        (row["id"], row["name"], day, time, title, clinician, location, user["email"], user["name"])).lastrowid
    update_next_visit(db, row["id"])
    care.notify_user(db, row.get("user_id"), "appointment", "New check-up scheduled",
                     f"{title} on {care._nice_date(day)} at {care._clock(time)}, {location}.", row["id"])
    care.log_activity(db, row["id"], user, "visit_scheduled", f"{title} on {day} at {time}")
    return {"appointment": _appointment_out(query_one(
        db, "SELECT v.*, p.barangay FROM visits v LEFT JOIN patients p ON p.id = v.patient_id WHERE v.id = ?", (visit_id,)))}


def update_appointment(db, user, visit_id, data):
    visit = query_one(db, "SELECT * FROM visits WHERE id = ?", (visit_id,))
    if not visit:
        return _error(404, "Appointment not found.")
    changes, notes = {}, []
    if "date" in data or "time" in data:
        day, problem = _date(data.get("date", visit["starts_on"]), "date", required=True)
        if problem:
            return problem
        time, problem = _time(data.get("time", visit["starts_at"]), "time")
        if problem:
            return problem
        if (day, time) != (visit["starts_on"], visit["starts_at"]):
            if day < _today().isoformat():
                return _error(400, "Move the appointment to today or a later date.")
            changes.update(starts_on=day, starts_at=time)
            notes.append(f"moved to {care._nice_date(day)} at {care._clock(time)}")
    for key, column, limit in (("title", "title", 80), ("clinician", "clinician", 100), ("location", "location", 120)):
        if key in data:
            value = text(data.get(key))[:limit]
            if key == "title" and not value:
                return _error(400, "Enter what the appointment is for.")
            if value != visit[column]:
                changes[column] = value
    if "status" in data:
        status = text(data.get("status")).lower()
        if status not in APPOINTMENT_STATUSES:
            return _error(400, "Choose the appointment status.")
        if status != (visit["status"] or "").lower():
            changes["status"] = status
            notes.append(status)
    if "approval" in data:
        decision = text(data.get("approval"))
        if decision not in ("approved", "declined"):
            return _error(400, "Approve or decline the request.")
        if decision != visit.get("approval"):
            changes.update(approval=decision, decided_by=user["name"],
                           decision_note=text(data.get("note"))[:300])
            db.execute("UPDATE visits SET decided_at = datetime('now') WHERE id = ?", (visit_id,))
            notes.append("confirmed" if decision == "approved" else "declined")
    if not changes:
        return {"appointment": _appointment_out({**visit, "barangay": ""})}
    assignments = ", ".join(f"{column} = ?" for column in changes)
    db.execute(f"UPDATE visits SET {assignments} WHERE id = ?", (*changes.values(), visit_id))
    row = care._patient_row(db, visit["patient_id"]) if visit["patient_id"] else None
    if not row and visit.get("created_by"):
        row = query_one(db, "SELECT p.* FROM patients p JOIN users u ON u.id = p.user_id WHERE u.email = ?",
                        (visit["created_by"],))
    if row:
        update_next_visit(db, row["id"])
        if notes:
            when = f"{visit['title']} on {care._nice_date(visit['starts_on'])}"
            care.notify_user(db, row.get("user_id"), "appointment", "Your appointment was updated",
                             f"{when}: {', '.join(notes)}." + (f" Note: {changes['decision_note']}"
                                                              if changes.get("decision_note") else ""), row["id"])
            care.log_activity(db, row["id"], user, "visit_updated", f"{when}: {', '.join(notes)}")
    updated = query_one(db, "SELECT v.*, p.barangay FROM visits v LEFT JOIN patients p ON p.id = v.patient_id "
                            "WHERE v.id = ?", (visit_id,))
    return {"appointment": _appointment_out(updated)}


# ── Clinic schedules ─────────────────────────────────────────────────────────

SCHEDULE_SQL = """
    SELECT s.*, f.name AS facility_name, u.name AS staff_name, u.role AS staff_role
    FROM health_schedules s LEFT JOIN facilities f ON f.id = s.facility_id LEFT JOIN users u ON u.id = s.staff_id
"""


def _schedule_out(row):
    return {
        "id": row["id"], "title": row["title"], "service": row["service"], "facilityId": row["facility_id"],
        "facility": row["facility_name"] or "", "staffId": row["staff_id"], "staff": row["staff_name"] or "",
        "staffRole": row["staff_role"] or "", "date": row["day"], "start": row["start_time"], "end": row["end_time"],
        "notes": row["notes"], "status": row["status"],
    }


def list_schedules(db, date_from=None, date_to=None):
    today = _today()
    start, problem = _date(date_from, "start date")
    if problem:
        return problem
    end, problem = _date(date_to, "end date")
    if problem:
        return problem
    start = start or (today - timedelta(days=7)).isoformat()
    end = end or (today + timedelta(days=90)).isoformat()
    rows = query_all(db, SCHEDULE_SQL + " WHERE s.day BETWEEN ? AND ? ORDER BY s.day, s.start_time", (start, end))
    return {"schedules": [_schedule_out(row) for row in rows], "from": start, "to": end, "services": list(SERVICES)}


def save_schedule(db, user, data, schedule_id=None):
    current = None
    if schedule_id is not None:
        current = query_one(db, "SELECT * FROM health_schedules WHERE id = ?", (schedule_id,))
        if not current:
            return _error(404, "Schedule not found.")

    def value(key, column, default=""):
        return data.get(key, current[column] if current else default)

    service = text(value("service", "service", "Prenatal clinic"))
    if service not in SERVICES:
        return _error(400, "Choose the service.")
    title = text(value("title", "title"))[:100] or service
    day, problem = _date(value("date", "day"), "date", required=True, allow_past=bool(current))
    if problem:
        return problem
    start, problem = _time(value("start", "start_time"), "start time")
    if problem:
        return problem
    end, problem = _time(value("end", "end_time"), "end time")
    if problem:
        return problem
    if end <= start:
        return _error(400, "The end time must be after the start time.")
    facility_id, ok = _id_or_none(db, "facilities", value("facilityId", "facility_id", None))
    if not ok:
        return _error(400, "Choose a facility from the list.")
    staff_id, ok = _id_or_none(db, "users", value("staffId", "staff_id", None))
    if not ok:
        return _error(400, "Choose a health worker from the list.")
    if staff_id:
        role = query_one(db, "SELECT role FROM users WHERE id = ?", (staff_id,))["role"]
        if role in MOTHER_ROLES or role in ADMIN_ROLES:
            return _error(400, "Choose a doctor, nurse, midwife or BHW.")
    notes = text(value("notes", "notes"))[:300]
    status = text(value("status", "status", "scheduled"))
    if status not in SCHEDULE_STATUSES:
        return _error(400, "Choose the schedule status.")
    fields = (title, service, facility_id, staff_id, day, start, end, notes, status)
    if current:
        db.execute(
            """UPDATE health_schedules SET title = ?, service = ?, facility_id = ?, staff_id = ?, day = ?, start_time = ?,
                      end_time = ?, notes = ?, status = ?, updated_at = datetime('now') WHERE id = ?""",
            (*fields, schedule_id))
    else:
        schedule_id = db.execute(
            """INSERT INTO health_schedules (title, service, facility_id, staff_id, day, start_time, end_time, notes, status,
                                             created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (*fields, user["id"])).lastrowid
        if staff_id:
            care.notify_user(db, staff_id, "schedule", f"You are scheduled: {title}",
                             f"{care._nice_date(day)}, {care._clock(start)} to {care._clock(end)}.")
    return {"schedule": _schedule_out(query_one(db, SCHEDULE_SQL + " WHERE s.id = ?", (schedule_id,)))}


def upcoming_sessions(db, days=21, services=("Prenatal clinic", "Postnatal clinic", "Immunization",
                                             "Health education class", "Laboratory")):
    today = _today()
    placeholders = ", ".join("?" for _ in services)
    rows = query_all(
        db,
        SCHEDULE_SQL + f""" WHERE s.status = 'scheduled' AND s.day BETWEEN ? AND ? AND s.service IN ({placeholders})
                            ORDER BY s.day, s.start_time LIMIT 12""",
        (today.isoformat(), (today + timedelta(days=days)).isoformat(), *services))
    return [_schedule_out(row) for row in rows]


# ── Announcements ────────────────────────────────────────────────────────────

def _announcement_out(row):
    return {
        "id": row["id"], "title": row["title"], "body": row["body"], "audience": row["audience"],
        "priority": row["priority"], "startsOn": row["starts_on"], "endsOn": row["ends_on"],
        "active": bool(row["active"]), "createdBy": row["created_by_name"], "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def list_announcements(db):
    return [_announcement_out(row) for row in query_all(db, "SELECT * FROM announcements ORDER BY id DESC")]


def _audiences_for(role):
    if role in ADMIN_ROLES:
        return AUDIENCES
    return ("all", "mothers") if role in MOTHER_ROLES else ("all", "staff")


def active_announcements(db, user):
    today = _today().isoformat()
    audiences = _audiences_for(user["role"])
    placeholders = ", ".join("?" for _ in audiences)
    rows = query_all(
        db,
        f"""SELECT * FROM announcements WHERE active = 1 AND starts_on <= ? AND (ends_on = '' OR ends_on >= ?)
              AND audience IN ({placeholders})
            ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'important' THEN 1 ELSE 2 END, id DESC LIMIT 20""",
        (today, today, *audiences))
    return [_announcement_out(row) for row in rows]


def deliver_announcements(db, user):
    """Each active announcement reaches a person's bell once, the first time they check it after it starts."""
    for item in active_announcements(db, user):
        care.notify_user(db, user["id"], "announcement", item["title"], item["body"][:300],
                         dedupe=f"announcement-{item['id']}")


def save_announcement(db, user, data, announcement_id=None):
    current = None
    if announcement_id is not None:
        current = query_one(db, "SELECT * FROM announcements WHERE id = ?", (announcement_id,))
        if not current:
            return _error(404, "Announcement not found.")

    def value(key, column, default=""):
        return data.get(key, current[column] if current else default)

    title = text(value("title", "title"))
    body = text(value("body", "body"))
    if not title or len(title) > 120:
        return _error(400, "Enter a title (up to 120 characters).")
    if not body or len(body) > 2000:
        return _error(400, "Write the announcement (up to 2000 characters).")
    audience = text(value("audience", "audience", "all"))
    if audience not in AUDIENCES:
        return _error(400, "Choose who should see it.")
    priority = text(value("priority", "priority", "normal"))
    if priority not in PRIORITIES:
        return _error(400, "Choose the priority.")
    starts_on, problem = _date(value("startsOn", "starts_on", _today().isoformat()) or _today().isoformat(), "start date")
    if problem:
        return problem
    ends_on, problem = _date(value("endsOn", "ends_on"), "end date")
    if problem:
        return problem
    if ends_on and ends_on < starts_on:
        return _error(400, "The end date must be on or after the start date.")
    active = _flag(data.get("active"), bool(current["active"]) if current else True)
    fields = (title, body, audience, priority, starts_on, ends_on, int(active))
    if current:
        db.execute(
            """UPDATE announcements SET title = ?, body = ?, audience = ?, priority = ?, starts_on = ?, ends_on = ?,
                      active = ?, updated_at = datetime('now') WHERE id = ?""", (*fields, announcement_id))
    else:
        announcement_id = db.execute(
            """INSERT INTO announcements (title, body, audience, priority, starts_on, ends_on, active, created_by,
                                          created_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (*fields, user["id"], user["name"])).lastrowid
    return {"announcement": _announcement_out(query_one(db, "SELECT * FROM announcements WHERE id = ?", (announcement_id,)))}


# ── High-risk monitoring ─────────────────────────────────────────────────────

def _risk_reasons(row):
    reasons = []
    if row.get("risk_level") == "high":
        reasons.append("Marked high risk by a doctor")
    flag = row.get("flag") or ""
    if flag and flag not in ("New registration", "High risk"):
        reasons.append(flag)
    return reasons or ["High risk"]


def high_risk(db):
    today = _today()
    rows = query_all(db, "SELECT * FROM patients ORDER BY name COLLATE NOCASE")
    by_mother = {row["mother_id"]: row for row in rows if row.get("mother_id")}
    names = {row["id"]: row["name"] for row in query_all(db, "SELECT id, name FROM users")}
    upcoming = next_visits(db)
    high = []
    for row in rows:
        if not care._is_high_risk(row):
            continue
        weeks, days_left = care._gestation(row.get("edd"))
        high.append({
            "patientId": row["id"], "name": row["name"], "barangay": row.get("barangay") or "",
            "edd": row.get("edd") or "", "gestationWeeks": weeks, "daysToDue": days_left,
            "postpartum": care._is_postpartum(row), "reasons": _risk_reasons(row),
            "assignedMidwife": names.get(row.get("assigned_midwife_id"), ""),
            "assignedBhw": names.get(row.get("assigned_bhw_id"), ""), "nextVisit": upcoming.get(row["id"], ""),
        })
    flags = []
    for flag in query_all(db, "SELECT * FROM risk_flags WHERE status = 'open' ORDER BY raised_at DESC, id DESC LIMIT 100"):
        patient = by_mother.get(flag["mother_id"])
        mother = query_one(db, "SELECT name, barangay_id FROM mothers WHERE id = ?", (flag["mother_id"],))
        flags.append({
            "id": flag["id"], "patientId": patient["id"] if patient else "",
            "name": patient["name"] if patient else (mother["name"] if mother else "Unknown"),
            "barangay": (patient or {}).get("barangay") or (mother or {}).get("barangay_id") or "",
            "observation": flag["observation"], "raisedAt": flag["raised_at"], "raisedBy": names.get(flag["raised_by"], ""),
        })
    labs = [{**care._lab_out(lab), "name": lab["name"]} for lab in query_all(
        db, """SELECT l.*, p.name FROM lab_results l JOIN patients p ON p.id = l.patient_id
               WHERE l.abnormal = 1 AND l.reviewed_at = '' ORDER BY l.taken_on DESC LIMIT 50""")]
    overdue = []
    for referral in referrals_module.list_overdue_referrals(db):
        patient = by_mother.get(referral.get("mother_id"))
        overdue.append({**referral, "patientId": patient["id"] if patient else "",
                        "name": patient["name"] if patient else "", "targetLabel": care._referral_target(
                            str(referral.get("to_facility_or_user") or ""))})
    missed = query_all(
        db,
        """SELECT v.id AS visitId, v.patient_id AS patientId, v.patient_name AS name, v.starts_on AS date,
                  v.starts_at AS time, v.title FROM visits v
           WHERE v.status IN ('scheduled', 'missed') AND v.approval = 'approved' AND v.starts_on < ? AND v.starts_on >= ?
           ORDER BY v.starts_on DESC LIMIT 50""",
        (today.isoformat(), (today - timedelta(days=30)).isoformat()))
    due_soon = [{"patientId": row["id"], "name": row["name"], "edd": row["edd"], "barangay": row.get("barangay") or "",
                 "daysToDue": care._gestation(row["edd"])[1], "highRisk": care._is_high_risk(row)}
                for row in sorted((r for r in rows if care._due_soon(r)), key=lambda r: r["edd"])]
    return {
        "counts": {"highRisk": len(high), "openFlags": len(flags), "abnormalLabs": len(labs),
                   "overdueReferrals": len(overdue), "missed": len(missed), "dueSoon": len(due_soon)},
        "highRisk": high, "flags": flags, "abnormalLabs": labs, "overdueReferrals": overdue,
        "missed": missed, "dueSoon": due_soon,
        "note": "Flags and lists here organise follow-up. They are not a diagnosis; a qualified health professional reviews each one.",
    }


def notify_admins(db, kind, title, body="", patient_id="", dedupe=""):
    care.notify_roles(db, ADMIN_ROLES, kind, title, body, patient_id, dedupe=dedupe)


# ── Statistics ───────────────────────────────────────────────────────────────

def overview(db):
    today = _today()
    accounts = query_all(db, "SELECT role, status FROM users")
    by_role = {}
    for row in accounts:
        by_role[row["role"]] = by_role.get(row["role"], 0) + 1
    rows = query_all(db, "SELECT * FROM patients")
    pregnant = [row for row in rows if not care._is_postpartum(row)]
    barangays = {}
    for row in rows:
        entry = barangays.setdefault(row.get("barangay") or "Not recorded", {"mothers": 0, "highRisk": 0})
        entry["mothers"] += 1
        entry["highRisk"] += int(care._is_high_risk(row))
    trimesters = {"first": 0, "second": 0, "third": 0, "unknown": 0}
    for row in pregnant:
        weeks = care._gestation(row.get("edd"))[0]
        key = "unknown" if weeks is None else "first" if weeks < 14 else "second" if weeks < 28 else "third"
        trimesters[key] += 1
    appointments = list_appointments(db)["summary"]
    since = utc_day_start(today - timedelta(days=6))
    return {
        "accounts": {"total": len(accounts), "active": sum(1 for a in accounts if a["status"] != "suspended"),
                     "suspended": sum(1 for a in accounts if a["status"] == "suspended"), "byRole": by_role},
        "mothers": {"total": len(rows), "pregnant": len(pregnant), "postpartum": len(rows) - len(pregnant),
                    "highRisk": sum(1 for row in rows if care._is_high_risk(row)),
                    "dueSoon": sum(1 for row in pregnant if care._due_soon(row)),
                    "withAccount": sum(1 for row in rows if row.get("user_id")), "trimesters": trimesters},
        "appointments": appointments,
        "referrals": {"open": query_one(db, "SELECT COUNT(*) AS n FROM referrals WHERE status <> 'closed'")["n"],
                      "overdue": len(referrals_module.list_overdue_referrals(db))},
        "openFlags": query_one(db, "SELECT COUNT(*) AS n FROM risk_flags WHERE status = 'open'")["n"],
        "places": {"barangays": query_one(db, "SELECT COUNT(*) AS n FROM barangays WHERE active = 1")["n"],
                   "facilities": query_one(db, "SELECT COUNT(*) AS n FROM facilities WHERE active = 1")["n"]},
        "announcements": len(active_announcements(db, {"role": "sysadmin"})),
        "signIns": {
            "today": query_one(db, "SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('login', 'login_google') "
                                   "AND at >= ?", (utc_day_start(today),))["n"],
            "failed7Days": query_one(db, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'login_failed' AND at >= ?",
                                     (since,))["n"],
        },
        "byBarangay": [{"barangay": name, **values} for name, values in
                       sorted(barangays.items(), key=lambda item: (-item[1]["mothers"], item[0]))],
    }


# ── Reports ──────────────────────────────────────────────────────────────────

def report(db, user, month=None):
    community = care.community_report(db, user, month)
    if "totals" not in community:
        return community
    start = community["month"] + "-01"
    end = (date.fromisoformat(start).replace(day=28) + timedelta(days=4)).replace(day=1).isoformat()
    appointments = {row["status"].lower(): row["n"] for row in query_all(
        db, """SELECT status, COUNT(*) AS n FROM visits WHERE starts_on >= ? AND starts_on < ? AND approval = 'approved'
               GROUP BY LOWER(status)""", (start, end))}
    appointments["pending"] = query_one(
        db, "SELECT COUNT(*) AS n FROM visits WHERE starts_on >= ? AND starts_on < ? AND approval = 'pending'",
        (start, end))["n"]
    appointments["declined"] = query_one(
        db, "SELECT COUNT(*) AS n FROM visits WHERE starts_on >= ? AND starts_on < ? AND approval = 'declined'",
        (start, end))["n"]
    new_accounts = {row["role"]: row["n"] for row in query_all(
        db, "SELECT role, COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ? GROUP BY role",
        (utc_day_start(date.fromisoformat(start)), utc_day_start(date.fromisoformat(end))))}
    sessions = query_one(db, """SELECT COUNT(*) AS n FROM health_schedules WHERE day >= ? AND day < ?
                                AND status <> 'cancelled'""", (start, end))["n"]
    return {
        **community,
        "scope": "All mothers in the system",
        "facility": setting(db, "facility_name", SETTINGS["facility_name"]["default"]),
        "generatedBy": user["name"],
        "appointments": appointments,
        "newAccounts": new_accounts,
        "clinicSessions": sessions,
        "highRiskList": [{"name": item["name"], "barangay": item["barangay"], "reasons": item["reasons"]}
                         for item in high_risk(db)["highRisk"]],
    }


# ── Activity log ─────────────────────────────────────────────────────────────

def category_of(action):
    for category, actions in ACTIVITY_CATEGORIES.items():
        if action in actions:
            return category
    return "records"


def activity(db, user_email=None, category=None, query=None, date_from=None, date_to=None, limit=300):
    if category and category not in (*ACTIVITY_CATEGORIES, "records"):
        return _error(400, "Unknown category.")
    sql = "SELECT id, at, user_email, role, action, detail FROM audit_log WHERE 1 = 1"
    params = []
    if user_email:
        sql += " AND user_email = ? COLLATE NOCASE"
        params.append(text(user_email))
    start, problem = _date(date_from, "start date")
    if problem:
        return problem
    end, problem = _date(date_to, "end date")
    if problem:
        return problem
    if start:
        sql += " AND at >= ?"
        params.append(utc_day_start(date.fromisoformat(start)))
    if end:
        sql += " AND at < ?"
        params.append(utc_day_start(date.fromisoformat(end) + timedelta(days=1)))
    if query:
        sql += " AND (action LIKE ? OR detail LIKE ? OR user_email LIKE ?)"
        like = f"%{text(query)[:60]}%"
        params += [like, like, like]
    rows = query_all(db, sql + " ORDER BY id DESC LIMIT 3000", tuple(params))
    events = []
    for row in rows:
        row["category"] = category_of(row["action"])
        if category and row["category"] != category:
            continue
        events.append(row)
        if len(events) >= max(1, min(int(limit or 300), 1000)):
            break
    return {"events": events, "summary": access_summary(db)}


def access_summary(db, days=7):
    since = utc_day_start(_today() - timedelta(days=days - 1))

    def count(actions):
        placeholders = ", ".join("?" for _ in actions)
        return query_one(db, f"SELECT COUNT(*) AS n FROM audit_log WHERE at >= ? AND action IN ({placeholders})",
                         (since, *actions))["n"]

    return {
        "days": days,
        "recordViews": count(RECORD_VIEW_ACTIONS),
        "accountChanges": count(tuple(ACTIVITY_CATEGORIES["accounts"])),
        "exports": count(tuple(ACTIVITY_CATEGORIES["reports"])),
        "failedSignIns": count(("login_failed", "login_suspended")),
        "signIns": count(("login", "login_google")),
        "settingsChanges": count(tuple(ACTIVITY_CATEGORIES["settings"])),
    }
