/* Demo mode: a pretend spreadsheet kept in this browser. Two open tabs stay in sync. */
(function () {
  'use strict';
  var SHEET_KEY = 'sticky.demo.sheet', HISTORY_KEY = 'sticky.demo.history', memory = {};

  function get(key) {
    try { var v = localStorage.getItem(key); if (v) return JSON.parse(v); } catch (e) { /* fall back */ }
    return memory[key] ? JSON.parse(memory[key]) : null;
  }
  function set(key, value) {
    memory[key] = JSON.stringify(value);
    try { localStorage.setItem(key, memory[key]); } catch (e) { /* memory only */ }
  }

  /* Same content as example/sticky-notes-example.xlsx. Indented lines have their own columns. */
  var SAMPLE = [
    ['Groceries', '', 'Work', '', '', 'Trip to Eilat', '', 'בית', '', ' '],
    ['Weekly shopping', '', 'Sprint 12', '', '', 'January', '', 'משימות לסוף שבוע', '', ''],
    ['Dairy', '', 'Release website', '', '', 'Book hotel', '', 'לתקן ברז במטבח', '', 'This note has no topic'],
    ['', 'Milk', '', 'Test on Chrome', '', 'Pack', '', 'לקנות', '', 'Row 1 holds one space'],
    ['', 'Cheese', '', 'Test on Safari', '', '', 'Swimsuit', '', 'נורות', ''],
    ['Bread', '', '', '', 'iPhone and Mac', '', 'Sunscreen', '', 'סוללות', ''],
    ['Vegetables', '', 'Write guide', '', '', 'Check car tyres', '', 'להשקות עציצים', '', ''],
    ['', '', 'Team meeting', '', '', '', '', '', '', '']
  ];

  window.Demo = {
    reset: function () { set(SHEET_KEY, SAMPLE); set(HISTORY_KEY, []); },
    onExternalChange: function (fn) {
      window.addEventListener('storage', function (e) { if (e.key === SHEET_KEY) fn(); });
    },
    source: function () {
      return {
        read: function () { return Promise.resolve(Core.normalize(get(SHEET_KEY) || SAMPLE)); },
        write: function (before, after, entry) {
          set(SHEET_KEY, after);
          set(HISTORY_KEY, [entry].concat(get(HISTORY_KEY) || []).slice(0, 10));
          return Promise.resolve();
        },
        pruneHistory: function () { return Promise.resolve(); },
        history: function () { return Promise.resolve(get(HISTORY_KEY) || []); },
        pushLog: null
      };
    }
  };
})();
