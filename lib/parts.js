'use strict';

// What the person can switch on and off, on each computer for itself, and which items belong to it.
const { kindOf } = require('./merge');

const PARTS = {
  notes: { on: true, kinds: ['nb', 'pg', 'day'] },
  cards: { on: true, kinds: ['deck', 'prog', 'log'] },
  tasks: { on: true, kinds: ['task'] },
  today: { on: true, kinds: ['today', 'sticky', 'widget', 'timetable'] },
  addons: { on: false, kinds: [] }, // which ones are here (a list in each computer's head) and what they saved (ad: items)
};
/** Decks PolyKit makes from notes. */
const FROM_NOTES = /^(?:deck|prog):(?:nb_[a-f0-9]{16}|journal|unfiled)$/;

/** The person's choices with everything they never touched as it is at first. */
const choices = (chosen = {}) => ({
  ...Object.fromEntries(Object.entries(PARTS).map(([part, { on }]) => [part, typeof chosen?.[part] === 'boolean' ? chosen[part] : on])),
  without: (Array.isArray(chosen?.without) ? chosen.without : []).map(String).sort(), // addons that are left out
});

function isOn(on, key) {
  // The questions inside a note belong to the note. How well they are known needs the notes and the flashcards.
  if (FROM_NOTES.test(key)) return on.notes && (kindOf(key) === 'deck' || on.cards);
  const part = Object.keys(PARTS).find((name) => PARTS[name].kinds.includes(kindOf(key)));
  return Boolean(part && on[part]);
}

module.exports = { PARTS, choices, isOn };
