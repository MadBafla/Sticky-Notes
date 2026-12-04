(function () {
  'use strict';

  var SETTINGS_KEY = 'sticky.settings';
  var demo = !Google.configured;
  var settings = loadSettings();
  var source = null;        /* the open sheet */
  var grid = [], notes = [];
  var rtl = false;
  var canEdit = false;
  var generation = 0;       /* bumps on every write or sheet change, to drop stale reads */
  var busy = false;
  var timer = null, failures = 0, lastPollError = '';
  var loaded = false;
  var editing = null;       /* { base: note | null, items: [], dirty: bool } */
  var found = null;         /* spreadsheet picked in the setup dialog */
  var rendered = '';
  var dragFrom = null;
  var flushing = false;

  var $ = function (id) { return document.getElementById(id); };

  function el(tag, props, children) {
    var node = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), props[k]);
      else if (k in node) node[k] = props[k];
      else node.setAttribute(k, props[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  function loadSettings() {
    var s = {};
    try { s = JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch (e) { /* defaults */ }
    return { perRow: s.perRow || 0, interval: s.interval || 5, sheet: s.sheet || null, email: s.email || '' };
  }
  function saveSettings() {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch (e) { /* not persisted */ }
  }

  function sheetId() { return !demo && settings.sheet ? settings.sheet.id : null; }
  function userName() { return demo ? 'demo' : settings.email; }

  function open(dialog) { if (!dialog.open) dialog.showModal(); }

  function status(text) { $('status').textContent = text; }

  var idleBanner = null; /* shown when nothing else needs saying (demo mode) */

  function banner(text, button, action) {
    if (!text && idleBanner) { text = idleBanner[0]; button = idleBanner[1]; action = idleBanner[2]; }
    $('banner').hidden = !text;
    $('banner-text').textContent = text || '';
    $('banner-button').hidden = !button;
    $('banner-button').textContent = button || '';
    $('banner-button').onclick = action || null;
  }

  /* ---------- errors ---------- */

  function report(context, error) {
    var message = (error && error.message) || String(error);
    var entry = Log.add(context, message, userName(), sheetId());
    $('error-context').textContent = context;
    $('error-message').textContent = message;
    $('error-time').textContent = entry.ts;
    open($('error'));
    flushLog();
  }

  function flushLog() {
    if (flushing || !source || !source.pushLog || !canEdit || !Google.signedIn()) return;
    var id = sheetId(), entries = Log.unsent(id);
    if (!entries.length) return;
    flushing = true;
    source.pushLog(entries).then(function () { Log.markSent(entries); })
      .catch(function () { /* stays in the browser and is retried later */ })
      .then(function () { flushing = false; });
  }

  /* ---------- board ---------- */

  function perRow() {
    var width = $('board').clientWidth;
    if (settings.perRow) return settings.perRow;
    return Math.max(1, Math.min(6, Math.floor(width / 270)));
  }

  function render(force) {
    var parsed = Core.parse(grid);
    notes = parsed.notes;
    var key = JSON.stringify([notes, parsed.warnings, rtl, canEdit, !!source]);
    if (!force && key === rendered) return;
    rendered = key;

    var warnings = $('warnings');
    warnings.hidden = !parsed.warnings.length;
    warnings.querySelector('summary').textContent = parsed.warnings.length + ' layout warning(s) in the spreadsheet';
    var list = warnings.querySelector('ul');
    list.textContent = '';
    parsed.warnings.forEach(function (w) { list.appendChild(el('li', { textContent: w })); });

    var board = $('board');
    board.textContent = '';
    board.dir = rtl ? 'rtl' : 'ltr';
    notes.forEach(function (note, index) { board.appendChild(noteElement(note, index)); });
    if (!notes.length && loaded) {
      board.appendChild(el('p', { className: 'empty', textContent: 'This tab has no sticky notes yet. Type a topic in cell A1 of the spreadsheet, or press Add note.' }));
    }
    $('add').disabled = $('history-button').disabled = !source || !canEdit;
    layout();
  }

  function noteElement(note, index) {
    var body = el('div', { className: 'note-body', tabIndex: 0 }, [
      el('h2', { dir: 'auto', textContent: note.title }),
      note.subtitle ? el('h3', { dir: 'auto', textContent: note.subtitle }) : null,
      el('ul', {}, note.items.map(function (item) {
        var li = el('li', { dir: 'auto', textContent: item.text, className: item.text ? '' : 'gap' });
        li.style.marginInlineStart = (item.level * 1.2) + 'em';
        return li;
      }))
    ]);

    function arrow(step, symbol, label) {
      var other = notes[index + step];
      return el('button', {
        type: 'button', textContent: symbol, title: label, 'aria-label': label,
        disabled: !other || !canEdit,
        onclick: function () { move(note, other); }
      });
    }

    var tools = el('div', { className: 'note-tools' }, [
      el('span', { className: 'hint' }),
      arrow(-1, rtl ? '▶' : '◀', 'Move note earlier'),
      arrow(1, rtl ? '◀' : '▶', 'Move note later'),
      el('button', { type: 'button', textContent: 'Edit', disabled: !canEdit, onclick: function () { openEditor(note); } })
    ]);
    if (rtl) { var a = tools.children[1]; tools.insertBefore(tools.children[2], a); }

    var card = el('article', { className: 'note', draggable: canEdit }, [body, tools]);
    card.addEventListener('dragstart', function (e) { dragFrom = note; e.dataTransfer.setData('text', String(index)); });
    card.addEventListener('dragend', function () { dragFrom = null; });
    card.addEventListener('dragover', function (e) { if (dragFrom) { e.preventDefault(); card.classList.add('drag-over'); } });
    card.addEventListener('dragleave', function () { card.classList.remove('drag-over'); });
    card.addEventListener('drop', function (e) {
      e.preventDefault();
      card.classList.remove('drag-over');
      if (dragFrom && dragFrom !== note) move(dragFrom, note);
    });
    return card;
  }

  /* Size the notes from the screen width, then check every note still holds its text. */
  function layout() {
    var board = $('board'), count = perRow();
    board.style.gridTemplateColumns = 'repeat(' + count + ', minmax(0, 1fr))';
    var cards = board.querySelectorAll('.note');
    if (!cards.length) return;
    var width = cards[0].clientWidth;
    var height = Math.max(180, Math.min(width * 1.1, window.innerHeight * 0.8));
    var base = Math.max(14, Math.min(28, width / 18));
    for (var i = 0; i < cards.length; i++) {
      cards[i].style.height = height + 'px';
      fit(cards[i], base);
    }
  }

  /* Shrink the font until nothing sticks out. Below the readable minimum, the note scrolls. */
  function fit(card, base) {
    var body = card.querySelector('.note-body'), MIN = 9;
    var hint = card.querySelector('.hint');
    card.classList.remove('too-long');
    hint.textContent = '';
    function fits(size) {
      body.style.fontSize = size + 'px';
      return body.scrollHeight <= body.clientHeight + 1 && body.scrollWidth <= body.clientWidth + 1;
    }
    if (fits(base)) return;
    var low = MIN, high = base;
    for (var i = 0; i < 8; i++) {
      var mid = (low + high) / 2;
      if (fits(mid)) low = mid; else high = mid;
    }
    if (!fits(low)) {
      card.classList.add('too-long');
      hint.textContent = 'Scroll for more';
    }
  }

  /* ---------- synchronization ---------- */

  function schedule(delay) {
    clearTimeout(timer);
    var seconds = demo ? settings.interval : Math.max(3, settings.interval);
    var wait = delay !== undefined ? delay : Math.min(60, seconds * Math.pow(2, failures)) * 1000;
    timer = setTimeout(poll, wait);
  }

  function poll() {
    clearTimeout(timer);
    if (!source || document.hidden) return; /* resumes when the tab is visible again */
    if (busy) return schedule();
    if (!demo && !Google.signedIn()) return needSignIn();
    var mine = generation;
    source.read().then(function (fresh) {
      if (mine !== generation) return;
      grid = fresh;
      loaded = true;
      failures = 0;
      lastPollError = '';
      banner('');
      status((demo ? 'Demo mode. ' : '') + 'In sync, checked ' + new Date().toLocaleTimeString() + (canEdit ? '' : ' (view only)'));
      render();
      checkEditorStale();
      flushLog();
    }).catch(function (e) {
      if (mine !== generation) return;
      if (e.name === 'AuthError') return needSignIn();
      failures = Math.min(failures + 1, 5);
      status('Not in sync. Retrying…');
      if (e.message !== lastPollError) { /* one popup per distinct problem, not one per retry */
        lastPollError = e.message;
        report('Reading the spreadsheet failed. The notes on screen may be out of date.', e);
      }
    }).then(function () { if (mine === generation && (demo || Google.signedIn())) schedule(); });
  }

  function needSignIn() {
    clearTimeout(timer);
    status('Signed out. Sync is paused.');
    banner('Your Google session ended, so syncing is paused.', 'Sign in again', function () {
      Google.signIn({ hint: settings.email }).then(checkAccount).then(function () {
        banner('');
        if (source) poll(); else connect();
      })
        .catch(function (e) { report('Signing in failed.', e); });
    });
  }

  function checkAccount() {
    return Google.currentUser().then(function (email) {
      /* A different account must prove its own access, so reopen from scratch. */
      if (settings.email && settings.email !== email) source = null;
      settings.email = email;
      saveSettings();
    });
  }

  /* Every change goes through here: read fresh, apply, write, remember. */
  function commit(label, change) {
    if (busy) return Promise.reject(new Error('The previous change is still being saved. Try again in a moment.'));
    if (!demo && !Google.signedIn()) { needSignIn(); return Promise.reject(new Error('Sign in again, then repeat the change.')); }
    busy = true;
    generation++;
    var target = source;
    status('Saving…');
    return target.read().then(function (before) {
      var after = change(before);
      if (!Core.diff(before, after).count) return before;
      var entry = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        ts: Log.timestamp(), user: userName(), label: label, before: before
      };
      return target.write(before, after, entry).then(function () {
        target.pruneHistory().catch(function () { /* retried after the next move */ });
        return after;
      });
    }).then(function (result) {
      if (target !== source) return;
      grid = Core.normalize(result);
      render();
    }).finally(function () {
      busy = false;
      generation++;
      schedule(800);
    });
  }

  function shortTitle(note) { return '"' + (note.title.trim() || 'untitled').slice(0, 40) + '"'; }

  function move(from, to) {
    commit('Moved note ' + shortTitle(from), function (g) { return Core.moveNote(g, from, to); })
      .catch(function (e) { report('Moving the note failed.', e); });
  }

  /* ---------- editor ---------- */

  function openEditor(note) {
    editing = {
      base: note,
      items: note ? note.items.map(function (i) { return { level: i.level, text: i.text }; }) : [{ level: 0, text: '' }],
      dirty: false
    };
    $('editor-heading').textContent = note ? 'Edit note' : 'New note';
    $('edit-title').value = note ? note.title.trim() : '';
    $('edit-subtitle').value = note ? note.subtitle : '';
    $('delete-note').hidden = !note;
    $('editor-notice').textContent = '';
    $('save-note').disabled = false;
    renderLines();
    open($('editor'));
  }

  function renderLines(focus) {
    var list = $('edit-items'), items = editing.items;
    list.textContent = '';
    items.forEach(function (item, i) {
      function tool(symbol, label, disabled, action) {
        return el('button', { type: 'button', textContent: symbol, title: label, 'aria-label': label, disabled: disabled,
          onclick: function () { action(); editing.dirty = true; renderLines(); } });
      }
      var input = el('input', { value: item.text, dir: 'auto', 'aria-label': 'Line ' + (i + 1),
        oninput: function () { item.text = input.value; editing.dirty = true; },
        onkeydown: function (e) {
          if (e.key !== 'Enter' || e.isComposing) return;
          e.preventDefault();
          items.splice(i + 1, 0, { level: item.level, text: '' });
          editing.dirty = true;
          renderLines(i + 1);
        } });
      input.style.marginLeft = (item.level * 20) + 'px';
      list.appendChild(el('li', {}, [
        input,
        tool('⇤', 'Less indent', item.level === 0, function () { item.level--; }),
        tool('⇥', 'More indent', item.level >= 5, function () { item.level++; }),
        tool('↑', 'Move line up', i === 0, function () { items.splice(i - 1, 0, items.splice(i, 1)[0]); }),
        tool('↓', 'Move line down', i === items.length - 1, function () { items.splice(i + 1, 0, items.splice(i, 1)[0]); }),
        tool('✕', 'Delete line', false, function () { items.splice(i, 1); })
      ]));
    });
    if (focus !== undefined) list.querySelectorAll('input')[focus].focus();
  }

  function checkEditorStale() {
    if (!editing || !editing.base || busy || !$('editor').open) return;
    try { Core.findNote(notes, editing.base); $('editor-notice').textContent = ''; }
    catch (e) {
      $('editor-notice').textContent = 'This note just changed in the spreadsheet. Copy anything you need, press Cancel, and edit it again.';
    }
  }

  function closeEditor(force) {
    if (!force && editing && editing.dirty && !window.confirm('Discard your changes to this note?')) return;
    editing = null;
    $('editor').close();
  }

  function saveNote() {
    var base = editing.base;
    var note = { title: $('edit-title').value, subtitle: $('edit-subtitle').value, items: editing.items };
    $('save-note').disabled = true;
    var label = (base ? 'Edited note ' : 'Added note ') + shortTitle(note);
    commit(label, function (g) { return base ? Core.updateNote(g, base, note) : Core.addNote(g, note); })
      .then(function () { closeEditor(true); })
      .catch(function (e) { $('save-note').disabled = false; report('Saving the note failed. Your text is still in the editor.', e); });
  }

  function deleteNote() {
    var base = editing.base;
    if (!window.confirm('Delete the note ' + shortTitle(base) + '? You can bring it back from Last moves.')) return;
    commit('Deleted note ' + shortTitle(base), function (g) { return Core.deleteNote(g, base); })
      .then(function () { closeEditor(true); })
      .catch(function (e) { report('Deleting the note failed.', e); });
  }

  /* ---------- history and log ---------- */

  function openHistory() {
    var list = $('history-list');
    list.textContent = '';
    list.appendChild(el('li', { textContent: 'Loading…' }));
    open($('history'));
    source.history().then(function (entries) {
      list.textContent = '';
      if (!entries.length) list.appendChild(el('li', { textContent: 'No moves yet. Changes made on this website appear here.' }));
      entries.forEach(function (entry) {
        list.appendChild(el('li', {}, [
          el('div', {}, [
            el('span', { textContent: entry.label, dir: 'auto' }),
            el('small', { textContent: entry.ts + (entry.user ? ', ' + entry.user : '') })
          ]),
          el('button', { type: 'button', textContent: 'Restore', onclick: function () { restore(entry); } })
        ]));
      });
    }).catch(function (e) {
      $('history').close();
      report('Loading the last moves failed.', e);
    });
  }

  function restore(entry) {
    var cells = Core.diff(grid, entry.before).count;
    if (!window.confirm('Restore the sheet to before "' + entry.label + '"? About ' + cells + ' cell(s) will change.')) return;
    $('history').close();
    commit('Restored to before: ' + entry.label.slice(0, 60), function () { return entry.before; })
      .catch(function (e) { report('Restoring failed.', e); });
  }

  function openLog() {
    var list = $('log-list'), entries = Log.all().slice().reverse();
    list.textContent = '';
    $('log-info').textContent = demo
      ? 'Saved in this browser.'
      : 'Errors from this browser. Copies are also added to the _log tab of the spreadsheet, which holds everyone\'s errors.';
    if (!entries.length) list.appendChild(el('li', { textContent: 'No errors recorded.' }));
    entries.forEach(function (e) {
      list.appendChild(el('li', {}, [el('div', {}, [
        el('span', { textContent: e.context + ' ' + e.message, dir: 'auto' }),
        el('small', { textContent: e.ts + (demo ? '' : e.sent ? ', copied to sheet' : ', not yet copied to sheet') })
      ])]));
    });
    open($('log'));
  }

  function downloadLog() {
    var text = Log.all().map(function (e) { return [e.ts, e.user, e.context, e.message].join('\t'); }).join('\n');
    var url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    var a = el('a', { href: url, download: 'sticky-sheet-errors.txt' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  /* ---------- setup ---------- */

  function openSetup() {
    found = null;
    $('setup-error').textContent = '';
    $('tab-label').hidden = true;
    $('use-tab').hidden = true;
    $('interval').value = String(settings.interval);
    updateSetup();
    open($('setup'));
  }

  function updateSetup() {
    var signed = !demo && Google.signedIn();
    $('account').textContent = demo
      ? 'Demo mode: fill in config.js to connect to Google. The sample notes live only in this browser.'
      : signed ? 'Signed in as ' + settings.email
        : settings.email ? 'Last used: ' + settings.email + '. Sign in to continue.' : 'Sign in with the Google account that can edit your spreadsheet.';
    $('sign-in').hidden = demo || signed;
    $('switch-account').hidden = demo || !settings.email;
    $('choose').disabled = !signed;
    $('choose').hidden = demo;
  }

  function setupFail(context, e) {
    $('setup-error').textContent = e.message;
    report(context, e);
  }

  function signIn(chooseAccount) {
    $('setup-error').textContent = '';
    var previous = settings.email;
    Google.signIn({ chooseAccount: chooseAccount, hint: settings.email })
      .then(function () { return Google.currentUser(); })
      .then(function (email) {
        settings.email = email;
        if (previous && previous !== email) disconnect(); /* never carry a sheet over to another account */
        saveSettings();
        updateSetup();
        if (settings.sheet && !source) { $('setup').close(); return connect(); }
        return null;
      })
      .catch(function (e) { setupFail('Signing in failed.', e); });
  }

  function disconnect() {
    clearTimeout(timer);
    generation++;
    source = null;
    settings.sheet = null;
    grid = [];
    loaded = false;
    canEdit = false;
    $('sheet-name').textContent = 'Sticky Sheet';
    status('No spreadsheet chosen.');
    render();
  }

  function choose(info, preferredGid) {
    if (!info.canEdit) throw new Error('Your account can view this spreadsheet but not edit it. Ask its owner for edit access, or choose another.');
    if (!info.tabs.length) throw new Error('This spreadsheet has no tab to show.');
    found = info;
    var select = $('tab');
    select.textContent = '';
    info.tabs.forEach(function (t) { select.appendChild(el('option', { value: String(t.gid), textContent: t.title })); });
    if (info.tabs.some(function (t) { return t.gid === preferredGid; })) select.value = String(preferredGid);
    $('tab-label').hidden = false;
    $('use-tab').hidden = false;
    open($('setup'));
  }

  /* The Drive chooser cannot appear above a modal dialog, so close it first. */
  function pickFile(fileId) {
    $('setup').close();
    return Google.pick(fileId).then(function (id) {
      open($('setup'));
      return id;
    }, function (e) { open($('setup')); throw e; });
  }

  function pickFromDrive() {
    $('setup-error').textContent = '';
    pickFile().then(function (id) {
      if (!id) return null;
      return Google.describe(id).then(function (info) { choose(info, null); });
    }).catch(function (e) { setupFail('Opening the spreadsheet from Drive failed.', e); });
  }

  function openLink() {
    $('setup-error').textContent = '';
    var link = Core.parseSheetLink($('link').value);
    if (!link) { $('setup-error').textContent = 'That is not a Google Sheets link.'; return; }
    Google.describe(link.id).catch(function (e) {
      if (e.status !== 403 && e.status !== 404) throw e;
      /* Not opened through this site before: Google asks the user to confirm that one file. */
      return pickFile(link.id).then(function (id) { return id ? Google.describe(id) : null; });
    }).then(function (info) {
      if (info) choose(info, link.gid);
    }).catch(function (e) { setupFail('Opening the link failed.', e); });
  }

  function useTab() {
    var gid = Number($('tab').value);
    var tab = found.tabs.filter(function (t) { return t.gid === gid; })[0];
    settings.sheet = { id: found.id, name: found.name, gid: gid, tab: tab.title };
    saveSettings();
    $('setup').close();
    connect();
  }

  function connect() {
    var chosen = settings.sheet;
    clearTimeout(timer);
    generation++;
    var mine = generation;
    source = null;
    grid = [];
    loaded = false;
    render(true);
    status('Opening…');
    return Google.describe(chosen.id).then(function (info) {
      if (mine !== generation) return;
      var tab = info.tabs.filter(function (t) { return t.gid === chosen.gid; })[0];
      if (!tab) throw new Error('The chosen tab no longer exists.');
      canEdit = info.canEdit;
      rtl = tab.rtl;
      source = Google.source(chosen.id, chosen.gid);
      $('sheet-name').textContent = info.name + ' / ' + tab.title;
      banner('');
      poll();
    }).catch(function (e) {
      if (mine !== generation) return;
      if (e.name === 'AuthError') return needSignIn();
      status('Not connected.');
      banner('The spreadsheet could not be opened.', 'Try again', connect);
      report('Opening the saved spreadsheet failed.', e);
    });
  }

  /* ---------- start ---------- */

  function wire() {
    $('per-row').value = String(settings.perRow);
    $('per-row').onchange = function () { settings.perRow = Number(this.value); saveSettings(); layout(); };
    $('interval').onchange = function () { settings.interval = Number(this.value); saveSettings(); if (source) schedule(); };
    $('add').onclick = function () { openEditor(null); };
    $('history-button').onclick = openHistory;
    $('log-button').onclick = openLog;
    $('setup-button').onclick = openSetup;
    $('sign-in').onclick = function () { signIn(false); };
    $('switch-account').onclick = function () { signIn(true); };
    $('pick').onclick = pickFromDrive;
    $('open-link').onclick = openLink;
    $('use-tab').onclick = useTab;
    $('add-line').onclick = function () {
      var last = editing.items[editing.items.length - 1];
      editing.items.push({ level: last ? last.level : 0, text: '' });
      editing.dirty = true;
      renderLines(editing.items.length - 1);
    };
    $('edit-title').oninput = $('edit-subtitle').oninput = function () { editing.dirty = true; };
    $('save-note').onclick = saveNote;
    $('delete-note').onclick = deleteNote;
    $('cancel-edit').onclick = function () { closeEditor(false); };
    $('editor').addEventListener('cancel', function (e) { e.preventDefault(); closeEditor(false); });
    $('log-download').onclick = downloadLog;
    $('log-clear').onclick = function () { Log.clear(); openLog(); };
    Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function (b) {
      b.onclick = function () { b.closest('dialog').close(); };
    });

    var resizing = null;
    window.addEventListener('resize', function () { clearTimeout(resizing); resizing = setTimeout(layout, 120); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) poll(); });
    window.addEventListener('online', poll);
    window.addEventListener('error', function (e) { if (e.message) report('The page hit an unexpected error.', e.message); });
    window.addEventListener('unhandledrejection', function (e) { report('The page hit an unexpected error.', e.reason); });
  }

  function start() {
    if (typeof HTMLDialogElement !== 'function') {
      document.body.textContent = 'Please update your browser. This site needs a current Chrome or Safari.';
      return;
    }
    wire();
    if (demo) {
      source = Demo.source();
      canEdit = true;
      $('sheet-name').textContent = 'Sticky Sheet (demo)';
      idleBanner = ['Demo mode: these are sample notes stored in this browser, not a Google spreadsheet.', 'Reset sample', function () {
        Demo.reset();
        poll();
      }];
      banner('');
      Demo.onExternalChange(poll);
      poll();
      return;
    }
    render(true);
    status('Loading Google sign-in…');
    Google.load().then(function () {
      if (settings.sheet && Google.signedIn()) return connect();
      status(settings.sheet ? 'Signed out.' : 'No spreadsheet chosen.');
      if (settings.sheet) needSignIn(); else openSetup();
      return null;
    }).catch(function (e) { status('Google could not be reached.'); report('Loading Google sign-in failed.', e); });
  }

  start();
})();
