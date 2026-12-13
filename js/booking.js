/**
 * booking.js
 * Patient appointment booking on the dashboard. Shows which times are taken on a day,
 * and books a free time. Other patients' names are never shown: the server sends only statuses.
 */

'use strict';

let _bookingSelectedTime = null;

function _bookingText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function _bookingMessage(text, isError) {
  const el = document.getElementById('bookingMessage');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-error', !!isError);
}

function _localDateString(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function _nextWeekdayString() {
  const day = new Date();
  while (day.getDay() === 0 || day.getDay() === 6) day.setDate(day.getDate() + 1);
  return _localDateString(day);
}

async function loadBookingDay() {
  const input = document.getElementById('bookingDate');
  const grid = document.getElementById('bookingSlots');
  if (!input || !grid) return;
  _bookingSelectedTime = null;
  _bookingMessage('');
  const confirmBtn = document.getElementById('bookingConfirm');
  if (confirmBtn) confirmBtn.disabled = true;
  if (!input.value) return;

  grid.replaceChildren(Object.assign(document.createElement('p'), { className: 'booking-empty', textContent: 'Loading times…' }));
  try {
    const response = await fetch('/api/bookings/availability?date=' + encodeURIComponent(input.value), { cache: 'no-store' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      grid.replaceChildren(Object.assign(document.createElement('p'), { className: 'booking-empty', textContent: data.error || 'Could not load times.' }));
      return;
    }
    grid.replaceChildren(...data.slots.map(slot => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'booking-slot is-' + slot.status;
      button.dataset.time = slot.time;
      const time = document.createElement('span');
      time.className = 'booking-slot-time';
      time.textContent = slot.time;
      const label = document.createElement('span');
      label.className = 'booking-slot-label';
      label.textContent = slot.status === 'free' ? 'Free' : slot.status === 'yours' ? 'Your visit' : 'Taken';
      button.append(time, label);
      if (slot.status === 'free') {
        button.addEventListener('click', () => selectBookingSlot(slot.time, button));
      } else {
        button.disabled = true;
      }
      return button;
    }));
  } catch (error) {
    grid.replaceChildren(Object.assign(document.createElement('p'), { className: 'booking-empty', textContent: "Couldn't load times. Check that the server is running." }));
  }
}

function selectBookingSlot(time, button) {
  _bookingSelectedTime = time;
  document.querySelectorAll('.booking-slot.is-free').forEach(btn => {
    const selected = btn === button;
    btn.classList.toggle('is-selected', selected);
    btn.setAttribute('aria-pressed', String(selected));
  });
  const confirmBtn = document.getElementById('bookingConfirm');
  if (confirmBtn) confirmBtn.disabled = false;
  _bookingMessage('');
}

async function confirmBooking() {
  const date = document.getElementById('bookingDate').value;
  const visitType = document.getElementById('bookingType').value;
  if (!date || !_bookingSelectedTime) {
    _bookingMessage('Choose a day and a free time first.', true);
    return;
  }
  const confirmBtn = document.getElementById('bookingConfirm');
  confirmBtn.disabled = true;
  try {
    const response = await fetch('/api/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date, time: _bookingSelectedTime, visitType }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      // Reload the times first: reloading clears the message.
      await loadBookingDay();
      _bookingMessage(data.error || 'Could not schedule this time.', true);
      return;
    }
    const sent = `Request sent: ${visitType} on ${date} at ${_bookingSelectedTime}. It is waiting for the care team to confirm; you will get a notification.`;
    await loadBookingDay();
    await loadMyBookings();
    if (typeof cmLoadMotherNextVisit === 'function') cmLoadMotherNextVisit();
    _bookingMessage(sent);
  } catch (error) {
    _bookingMessage("Couldn't schedule this time. Check that the server is running.", true);
    confirmBtn.disabled = false;
  }
}

async function loadMyBookings() {
  const list = document.getElementById('bookingMine');
  if (!list) return;
  try {
    const response = await fetch('/api/bookings/mine', { cache: 'no-store' });
    if (!response.ok) throw new Error();
    const { bookings } = await response.json();
    if (!bookings.length) {
      list.replaceChildren(Object.assign(document.createElement('p'), { className: 'booking-empty', textContent: 'No upcoming check-ups or requests yet.' }));
      return;
    }
    list.replaceChildren(...bookings.map(b => {
      const row = document.createElement('div');
      row.className = 'booking-mine-row';
      const when = document.createElement('strong');
      when.textContent = `${b.starts_on} · ${b.starts_at}`;
      const what = document.createElement('span');
      what.textContent = `${b.title} · ${b.location}`;
      // A request waits for the care team: show whether it is confirmed, waiting or declined.
      const state = { pending: ['Waiting for confirmation', 'is-pending'], approved: ['Confirmed', 'is-confirmed'], declined: ['Declined', 'is-declined'] }[b.approval || 'approved'];
      const status = document.createElement('em');
      status.className = 'booking-status ' + state[1];
      status.textContent = state[0] + (b.approval === 'approved' && b.decided_by ? ` by ${b.decided_by}` : '');
      row.append(when, what, status);
      if (b.approval === 'declined' && b.decision_note) {
        const note = document.createElement('small');
        note.className = 'booking-status-note';
        note.textContent = b.decision_note + ' Please choose another time.';
        row.append(note);
      }
      return row;
    }));
  } catch (error) {
    list.replaceChildren(Object.assign(document.createElement('p'), { className: 'booking-empty', textContent: "Couldn't load your visits." }));
  }
}

function initBooking() {
  const input = document.getElementById('bookingDate');
  if (!input) return;
  input.min = _localDateString(new Date());
  if (!input.value) input.value = _nextWeekdayString();
  loadBookingDay();
  loadMyBookings();
}

function openBookingCard() {
  const card = document.getElementById('bookingCard');
  if (card) card.scrollIntoView({ block: 'start' });
}

window.initBooking = initBooking;
window.loadBookingDay = loadBookingDay;
window.confirmBooking = confirmBooking;
window.openBookingCard = openBookingCard;
