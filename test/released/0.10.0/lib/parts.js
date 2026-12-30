'use strict';

// What the person can switch on and off, on each computer for itself, and which items belong to it.
const { kindOf } = require('./merge');

const PARTS = {
  notes: { on: true, kinds: ['nb', 'pg', 'day'] },
  cards: { on: true, kinds: ['deck', 'prog', 'log'] },
  exams: { on: true, kinds: ['exam'], asks: true, needs: 'exams.write' },
  reader: { on: true, kinds: ['doc'], asks: true, needs: 'documents.write' },
  tasks: { on: true, kinds: ['task'] },
  starred: { on: true, kinds: ['star'], asks: true, needs: 'stars.set' },
  calendars: { on: true, kinds: ['cal'], asks: true, needs: 'calendars.write' },
  today: { on: true, kinds: ['today', 'sticky', 'widget', 'timetable'] },
  kip: { on: true, kinds: ['kip'], asks: true, needs: 'kip.write' },
  settings: { on: false, kinds: ['set'], asks: true, needs: 'preferences.write' },
  addons: { on: false, kinds: [] }, // which ones are here (a list in each computer's head) and what they saved (ad: items)
};
/** Decks PolyKit makes from notes. */
const FROM_NOTES = /^(?:deck|prog):(?:nb_[a-f0-9]{16}|journal|unfiled)$/;

const has = (api, path) => typeof path.split('.').reduce((o, k) => o?.[k], api) === 'function';
/** Which parts this PolyKit can do. An older one lacks what `needs` names; the rest works there as ever. */
const able = (api) => Object.keys(PARTS).filter((part) => !PARTS[part].needs || has(api, PARTS[part].needs));

/**
 * The person's choices with everything they never touched as it is at first. `agreed` lists the parts that say `asks` and
 * that the person has read about, true for all: somebody who connected before a part was there starts with it off.
 * `can` lists what this PolyKit can do.
 */
const choices = (chosen = {}, { agreed = true, can = Object.keys(PARTS) } = {}) => ({
  ...Object.fromEntries(Object.entries(PARTS).map(([part, { on, asks }]) => [part, can.includes(part) && (typeof chosen?.[part] === 'boolean' ? chosen[part] : on && (!asks || agreed === true || agreed.includes(part)))])),
  without: (Array.isArray(chosen?.without) ? chosen.without : []).map(String).sort(), // addons that are left out
});

function isOn(on, key) {
  // The questions inside a note belong to the note. How well they are known needs the notes and the flashcards.
  if (FROM_NOTES.test(key)) return on.notes && (kindOf(key) === 'deck' || on.cards);
  // The results of a deck's exams go where the deck goes.
  if (kindOf(key) === 'exam') return on.exams && isOn(on, `deck:${key.slice(5)}`);
  const part = Object.keys(PARTS).find((name) => PARTS[name].kinds.includes(kindOf(key)));
  return Boolean(part && on[part]);
}

module.exports = { PARTS, choices, able, has, isOn };
