"""The signed-in mother's dashboard: pregnancy progress, weekly updates, her schedule, the health
records her care team shared with her, their advice and reminders, and announcements.

What she sees about her care is limited to what the care team chose to share:
- check-up measurements (blood pressure, weight, fetal heart rate…) without the staff's notes,
- laboratory results a doctor reviewed and shared with her,
- recommendations a doctor shared with her,
- reminders and messages sent to her.
Diagnoses, assessments and staff notes stay with the clinic.
"""
import re
from datetime import date, timedelta

import admin
import care
import pregnancy_weeks
from common import DATE_RE, query_all, query_one, text
from patient_records import save_profile

FULL_TERM_DAYS = 280
CARE_TEAM_KINDS = ("recommendation", "checkup", "education", "instruction", "lab", "appointment", "reminder")


def _error(status, message):
    return {"status": status, "error": message}


def _valid_date(value):
    value = text(value)
    if not DATE_RE.fullmatch(value):
        return None
    try:
        return date.fromisoformat(value)
    except ValueError:
        return None


def _profile(db, user):
    return query_one(db, "SELECT * FROM patient_profiles WHERE user_id = ?", (user["id"],)) or {}


def _patient(db, user):
    return query_one(db, "SELECT * FROM patients WHERE user_id = ?", (user["id"],))


def due_date(profile, patient):
    """(expected due date, who set it). The care team's date comes first; then the one she entered;
    then 280 days from the first day of her last period."""
    clinic = _valid_date((patient or {}).get("edd"))
    own = _valid_date(profile.get("expected_due_date"))
    lmp = _valid_date(profile.get("last_menstrual_period"))
    from_lmp = lmp + timedelta(days=FULL_TERM_DAYS) if lmp else None
    # Her own date is copied to the clinic record when the clinic has none: it is still hers.
    mine = "last period" if own and own == from_lmp else "you"
    if clinic:
        return clinic, (mine if clinic == own else "care team")
    if own:
        return own, mine
    if from_lmp:
        return from_lmp, "last period"
    return None, ""


def progress(edd, today, postpartum=False):
    if postpartum:
        return {"stage": "postpartum", "trimester": "postpartum"}
    if not edd:
        return {"stage": "unknown"}
    days_left = (edd - today).days
    pregnant_days = max(0, FULL_TERM_DAYS - days_left)
    weeks, days = divmod(pregnant_days, 7)
    return {
        "stage": "overdue" if days_left < 0 else "pregnant",
        "weeks": weeks, "days": days,
        "trimester": 1 if weeks < 14 else 2 if weeks < 28 else 3,
        "percent": min(100, round(pregnant_days / FULL_TERM_DAYS * 100)),
        "daysToGo": max(0, days_left), "daysPastDue": max(0, -days_left),
        "weeksToGo": max(0, -(-days_left // 7)) if days_left > 0 else 0,
    }


def _kind_of(title):
    return "postnatal" if re.search(r"postnatal|postpartum|after birth", title or "", re.IGNORECASE) else "prenatal"


def schedule(db, user, patient, today):
    items = []
    for v in query_all(
        db,
        """SELECT id, starts_on, starts_at, title, location, clinician, status, approval, decided_by, decision_note
           FROM visits WHERE created_by = ? OR (patient_id IS NOT NULL AND patient_id = ?)
           ORDER BY starts_on, starts_at""",
        (user["email"], (patient or {}).get("id") or "\u0000"),
    ):
        status = (v["status"] or "scheduled").lower()
        items.append({
            "source": "clinic", "id": v["id"], "kind": _kind_of(v["title"]), "date": v["starts_on"],
            "time": v["starts_at"], "title": v["title"], "location": v["location"] or "",
            "with": v["clinician"] or v["decided_by"] or "", "approval": v["approval"] or "approved",
            "status": "scheduled" if status == "confirmed" else status, "note": v["decision_note"] or "",
        })
    mother_id = (patient or {}).get("mother_id")
    if mother_id:
        for kind, table in (("prenatal", "prenatal_visits"), ("postnatal", "postnatal_visits")):
            for v in query_all(
                db,
                f"""SELECT v.id, v.scheduled_for, v.status, u.name AS staff FROM {table} v
                    LEFT JOIN users u ON u.id = COALESCE(v.performed_by, v.created_by) WHERE v.mother_id = ?""",
                (mother_id,),
            ):
                when = str(v["scheduled_for"] or "")
                items.append({
                    "source": kind, "id": v["id"], "kind": kind, "date": when[:10],
                    "time": when[11:16] if len(when) >= 16 else "", "title": f"{kind.title()} check-up",
                    "location": "", "with": v["staff"] or "", "approval": "approved", "status": v["status"], "note": "",
                })
        for v in query_all(
            db,
            """SELECT h.id, h.scheduled_for, h.status, u.name AS staff FROM home_visits h
               LEFT JOIN users u ON u.id = h.bhw_id WHERE h.mother_id = ?""",
            (mother_id,),
        ):
            items.append({
                "source": "home", "id": v["id"], "kind": "home", "date": str(v["scheduled_for"])[:10], "time": "",
                "title": "Home visit", "location": "At home", "with": v["staff"] or "",
                "approval": "approved", "status": "scheduled" if v["status"] == "planned" else v["status"], "note": "",
            })
    today_iso = today.isoformat()
    upcoming = [i for i in items if i["date"] >= today_iso and i["status"] == "scheduled" and i["approval"] != "declined"]
    past = [i for i in items if i not in upcoming]
    upcoming.sort(key=lambda i: (i["date"], i["time"] or "99:99"))
    past.sort(key=lambda i: (i["date"], i["time"]), reverse=True)
    completed = [i for i in items if i["status"] == "completed" and i["kind"] in ("prenatal", "postnatal")]
    return {
        "upcoming": upcoming, "past": past[:40],
        "completedCheckups": len(completed),
        "completedPrenatal": sum(1 for i in completed if i["kind"] == "prenatal"),
    }


def health_records(db, user, patient):
    readings = query_all(
        db,
        """SELECT systolic, diastolic, weight_kg AS weightKg, fetal_heart_rate AS fetalHeartRate,
                  glucose_mmol AS glucose, bp_status AS bpStatus, recorded_at AS recordedAt
           FROM patient_readings WHERE user_id = ? ORDER BY id DESC LIMIT 20""",
        (user["id"],))
    if not patient:
        return {"checkups": [], "vitals": [], "labs": [], "advice": [], "readings": readings}
    checkups = [{"date": c["date"], "kind": c["kind"], "vitals": c["vitals"], "recordedBy": c["recordedBy"] or ""}
                for c in care._checkups(db, patient, include_notes=False) if c["status"] == "completed"]
    vitals = query_all(
        db,
        """SELECT systolic, diastolic, pulse, temperature, weight_kg AS weightKg, recorded_by AS recordedBy,
                  recorded_at AS recordedAt FROM nurse_vitals WHERE patient_id = ? ORDER BY id DESC LIMIT 12""",
        (patient["id"],))
    labs = query_all(
        db,
        """SELECT test_name AS testName, result, taken_on AS takenOn, reviewed_by_name AS reviewedBy,
                  review_note AS reviewNote FROM lab_results
           WHERE patient_id = ? AND shared_with_mother = 1 ORDER BY taken_on DESC, id DESC""",
        (patient["id"],))
    advice = query_all(
        db,
        """SELECT recommendations AS text, created_by_name AS fromName, updated_at AS at FROM medical_assessments
           WHERE patient_id = ? AND shared_with_mother = 1 AND TRIM(recommendations) <> '' ORDER BY id DESC LIMIT 10""",
        (patient["id"],))
    return {"checkups": checkups[:20], "vitals": vitals, "labs": labs, "advice": advice, "readings": readings}


def care_team(db, user, patient):
    def person(user_id, role_label):
        row = query_one(db, "SELECT name, phone FROM users WHERE id = ? AND status = 'active'", (user_id,)) if user_id else None
        return {"name": row["name"], "phone": row["phone"] or "", "role": role_label} if row else None

    placeholders = ", ".join("?" for _ in CARE_TEAM_KINDS)
    messages = query_all(
        db,
        f"""SELECT id, kind, title, body, created_at AS createdAt, read_at <> '' AS read FROM notifications
            WHERE user_id = ? AND kind IN ({placeholders}) ORDER BY id DESC LIMIT 15""",
        (user["id"], *CARE_TEAM_KINDS))
    for message in messages:
        message["read"] = bool(message["read"])
    team = [p for p in (person((patient or {}).get("assigned_midwife_id"), "Midwife"),
                        person((patient or {}).get("assigned_bhw_id"), "Barangay Health Worker")) if p]
    return {"team": team, "messages": messages}


def dashboard(db, user):
    today = care._today()
    profile = _profile(db, user)
    patient = _patient(db, user)
    postpartum = bool(patient) and care._is_postpartum(patient)
    edd, edd_source = due_date(profile, patient)
    stats = progress(edd, today, postpartum)
    trimester = stats.get("trimester")
    return {
        "name": text(profile.get("full_name")) or user["name"],
        "patientId": (patient or {}).get("display_id") or (patient or {}).get("id") or "",
        "pregnancy": {
            **stats,
            "edd": edd.isoformat() if edd else "",
            "eddSource": edd_source,
            "lmp": profile.get("last_menstrual_period") or "",
            "ownEdd": profile.get("expected_due_date") or "",
            "gravida": profile.get("gravida") or "",
            "para": profile.get("para") or "",
            "riskNoted": bool(patient) and care._is_high_risk(patient),
        },
        "weekly": pregnancy_weeks.week_info(stats.get("weeks")) if stats.get("stage") in ("pregnant", "overdue") else None,
        "tips": pregnancy_weeks.tips_for(trimester) if trimester else pregnancy_weeks.GENERAL_TIPS,
        "checkupAdvice": pregnancy_weeks.CHECKUP_ADVICE,
        "warningSigns": list(pregnancy_weeks.POSTPARTUM_WARNING_SIGNS if postpartum else care.WARNING_SIGNS),
        "schedule": schedule(db, user, patient, today),
        "clinicSessions": admin.upcoming_sessions(db),
        "health": health_records(db, user, patient),
        "careTeam": care_team(db, user, patient),
        "announcements": admin.active_announcements(db, user),
        "facility": admin.public_settings(db),
    }


def save_pregnancy(db, user, data):
    """Saves what she knows about her pregnancy: first day of her last period, due date, and how many
    times she has been pregnant (gravida) and given birth (para)."""
    today = care._today()
    before = _profile(db, user)
    old_lmp = _valid_date(before.get("last_menstrual_period"))
    old_own = _valid_date(before.get("expected_due_date"))
    values = {}
    if "lmp" in data:
        raw = text(data.get("lmp"))
        lmp = _valid_date(raw)
        if raw and not lmp:
            return _error(400, "Enter the first day of your last period as YYYY-MM-DD.")
        if lmp and not today - timedelta(days=308) <= lmp <= today:
            return _error(400, "The first day of your last period must be in the past 44 weeks.")
        values["last_menstrual_period"] = lmp.isoformat() if lmp else ""
    if "edd" in data:
        raw = text(data.get("edd"))
        edd = _valid_date(raw)
        if raw and not edd:
            return _error(400, "Enter your due date as YYYY-MM-DD.")
        if edd and not today - timedelta(days=60) <= edd <= today + timedelta(days=300):
            return _error(400, "Check your due date: it should be within the next 43 weeks.")
        values["expected_due_date"] = edd.isoformat() if edd else ""
    if values.get("last_menstrual_period"):
        # A due date worked out from her last period follows a corrected last period. One she typed in
        # herself (different from the worked-out date) stays.
        worked_out = old_own is not None and old_lmp is not None and old_own == old_lmp + timedelta(days=FULL_TERM_DAYS)
        sent = values.get("expected_due_date")
        if not sent or (worked_out and sent == old_own.isoformat()):
            values["expected_due_date"] = (_valid_date(values["last_menstrual_period"])
                                           + timedelta(days=FULL_TERM_DAYS)).isoformat()
    for key in ("gravida", "para"):
        if key in data:
            raw = text(data.get(key))
            if raw and (not raw.isdigit() or int(raw) > 20):
                return _error(400, f"{'Pregnancies' if key == 'gravida' else 'Births'} must be a number from 0 to 20.")
            values[key] = raw
    if values.get("gravida") and values.get("para") and int(values["para"]) > int(values["gravida"]):
        return _error(400, "Births (para) cannot be more than pregnancies (gravida).")
    if not values:
        return _error(400, "Nothing to save.")
    result = save_profile(db, user, values)
    if "profile" not in result:
        return result
    patient = _patient(db, user)
    if patient:
        detail = []
        clinic = _valid_date(patient.get("edd"))
        # Her date fills the clinic record when the clinic has none, and replaces it when the date there is
        # the one she gave before (she corrected it). A date the care team set stays as it is.
        hers = clinic is None or (old_own is not None and clinic == old_own)
        new_edd = values.get("expected_due_date", "")
        if "expected_due_date" in values and hers and new_edd != (patient.get("edd") or ""):
            stage, gestation = care._stage_text(new_edd)
            if care._is_postpartum(patient):
                stage, gestation = patient.get("stage") or "Postpartum", patient.get("gestation") or "Postpartum"
            db.execute("UPDATE patients SET edd = ?, stage = ?, gestation = ?, updated_at = datetime('now') WHERE id = ?",
                       (new_edd, care.keep_risk_mark(patient, stage), gestation, patient["id"]))
            if patient.get("mother_id"):
                db.execute("UPDATE mothers SET edd = ? WHERE id = ?", (new_edd or None, patient["mother_id"]))
            detail.append(f"Due date {new_edd} (from the mother)" if new_edd else "Due date removed by the mother")
        else:
            detail.append("Pregnancy details updated by the mother")
        care.log_activity(db, patient["id"], user, "details_updated", "; ".join(detail))
    return {"pregnancy": dashboard(db, user)["pregnancy"]}
