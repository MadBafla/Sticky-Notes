/* Error log: saved in this browser first, then copied to the spreadsheet's _log tab. */
(function () {
  'use strict';
  var KEY = 'sticky.log', LIMIT = 500, memory = [];

  function all() {
    try { return JSON.parse(localStorage.getItem(KEY)) || memory; } catch (e) { return memory; }
  }
  function save(list) {
    memory = list.slice(-LIMIT);
    try { localStorage.setItem(KEY, JSON.stringify(memory)); } catch (e) { /* storage full or blocked */ }
  }

  /* Local date and time with the UTC offset, e.g. 2026-12-03 14:11:05 +02:00 */
  function timestamp(date) {
    var d = date || new Date();
    function two(n) { return (n < 10 ? '0' : '') + n; }
    var off = -d.getTimezoneOffset(), abs = Math.abs(off);
    return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' +
      two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()) + ' ' +
      (off >= 0 ? '+' : '-') + two(Math.floor(abs / 60)) + ':' + two(abs % 60);
  }

  window.Log = {
    timestamp: timestamp,
    all: all,
    clear: function () { save([]); },
    add: function (context, message, user, sheetId) {
      var entry = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        ts: timestamp(), context: context, message: message,
        user: user || '', sheetId: sheetId || null, sent: false
      };
      save(all().concat(entry));
      return entry;
    },
    /* Entries not yet copied that belong to this spreadsheet (or to none, e.g. sign-in errors). */
    unsent: function (sheetId) {
      return all().filter(function (e) { return !e.sent && (!e.sheetId || e.sheetId === sheetId); });
    },
    markSent: function (entries) {
      var ids = entries.map(function (e) { return e.id; });
      save(all().map(function (e) { if (ids.indexOf(e.id) >= 0) e.sent = true; return e; }));
    }
  };
})();
