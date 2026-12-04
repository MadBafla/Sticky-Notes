/* Pure logic: spreadsheet grid <-> sticky notes. No browser or Google code here. */
(function (root) {
  'use strict';

  function ConflictError(message) {
    var e = new Error(message);
    e.name = 'ConflictError';
    return e;
  }

  /* The Sheets API returns ragged rows. Make a rectangle of strings. */
  function normalize(grid) {
    var width = 0;
    (grid || []).forEach(function (r) { width = Math.max(width, (r || []).length); });
    return (grid || []).map(function (r) {
      var row = [];
      for (var c = 0; c < width; c++) {
        var v = r ? r[c] : '';
        row.push(v === undefined || v === null ? '' : String(v));
      }
      return row;
    });
  }

  function toColumns(grid) {
    var g = normalize(grid), cols = [];
    var width = g.length ? g[0].length : 0;
    for (var c = 0; c < width; c++) cols.push(g.map(function (r) { return r[c]; }));
    return cols;
  }

  function fromColumns(cols) {
    var height = 0;
    cols.forEach(function (col) { height = Math.max(height, col.length); });
    var grid = [];
    for (var r = 0; r < height; r++) {
      grid.push(cols.map(function (col) { return col[r] || ''; }));
    }
    return grid;
  }

  function hasContent(col) { return col.some(function (v) { return v !== ''; }); }

  /*
   * A column with something in row 1 (even a space) starts a note.
   * Columns to its right with an empty row 1 are its indent levels.
   */
  function parse(grid) {
    var cols = toColumns(grid), notes = [], warnings = [], current = null;

    cols.forEach(function (col, c) {
      if (col[0] !== '') {
        current = { col: c, width: 1 };
        notes.push(current);
      } else if (hasContent(col)) {
        if (current) current.width = c - current.col + 1;
        else warnings.push('Column ' + columnName(c) + ' has text but no topic column to its left, so it is not shown.');
      }
    });

    notes.forEach(function (note) {
      var block = cols.slice(note.col, note.col + note.width);
      var name = columnName(note.col);
      note.title = block[0][0];
      note.subtitle = block[0][1] || '';
      note.items = [];
      note.warnings = [];

      /* Text in row 2 of an indent column has no defined meaning: keep it, but say so. */
      for (var i = 1; i < block.length; i++) {
        if (block[i][1]) {
          note.items.push({ level: i, text: block[i][1] });
          note.warnings.push('Indented text in row 2 (note in column ' + name + ').');
        }
      }

      var rows = block[0].length;
      for (var r = 2; r < rows; r++) {
        var found = [];
        for (var level = 0; level < block.length; level++) {
          if (block[level][r]) found.push({ level: level, text: block[level][r] });
        }
        if (!found.length) note.items.push({ level: 0, text: '' }); /* spacing line */
        else Array.prototype.push.apply(note.items, found);
        if (found.length > 1) {
          note.warnings.push('Row ' + (r + 1) + ' has text in more than one column of the note in column ' + name + '.');
        }
      }
      trimGaps(note.items);
      Array.prototype.push.apply(warnings, note.warnings);
    });

    return { notes: notes, warnings: warnings };
  }

  function trimGaps(items) {
    while (items.length && items[items.length - 1].text === '') items.pop();
  }

  /* A note back into its columns. */
  function serialize(note) {
    var items = note.items.map(function (it) {
      return { level: it.text === '' ? 0 : Math.max(0, it.level | 0), text: String(it.text) };
    });
    trimGaps(items);
    var width = 1;
    items.forEach(function (it) { width = Math.max(width, it.level + 1); });
    var cols = [];
    for (var c = 0; c < width; c++) {
      var col = [];
      for (var r = 0; r < items.length + 2; r++) col.push('');
      cols.push(col);
    }
    cols[0][0] = note.title === '' ? ' ' : note.title; /* a topic is never truly empty */
    cols[0][1] = note.subtitle || '';
    items.forEach(function (it, i) { cols[it.level][i + 2] = it.text; });
    return cols;
  }

  function signature(note) {
    return JSON.stringify([note.title, note.subtitle, note.items.map(function (i) { return [i.level, i.text]; })]);
  }

  /* Find the note the user was looking at in a freshly read grid. */
  function findNote(notes, base) {
    var wanted = signature(base);
    var same = notes.filter(function (n) { return signature(n) === wanted; });
    var exact = same.filter(function (n) { return n.col === base.col; })[0];
    if (exact) return exact;
    if (same.length === 1) return same[0];
    throw ConflictError('The sticky note "' + base.title.trim() + '" was changed or removed in the spreadsheet by someone else.');
  }

  function updateNote(grid, base, edited) {
    var cols = toColumns(grid);
    var target = findNote(parse(grid).notes, base);
    Array.prototype.splice.apply(cols, [target.col, target.width].concat(serialize(edited)));
    return fromColumns(cols);
  }

  function deleteNote(grid, base) {
    var cols = toColumns(grid);
    var target = findNote(parse(grid).notes, base);
    cols.splice(target.col, target.width);
    return fromColumns(cols);
  }

  function addNote(grid, note) {
    var cols = toColumns(grid);
    while (cols.length && !hasContent(cols[cols.length - 1])) cols.pop();
    return fromColumns(cols.concat(serialize(note)));
  }

  /* Move note `base` to where note `anchor` is now. */
  function moveNote(grid, base, anchor) {
    var cols = toColumns(grid);
    var notes = parse(grid).notes;
    var from = findNote(notes, base);
    var to = findNote(notes, anchor);
    if (from.col === to.col) return fromColumns(cols);
    var block = cols.splice(from.col, from.width);
    var at = from.col < to.col ? to.col + to.width - from.width : to.col;
    Array.prototype.splice.apply(cols, [at, 0].concat(block));
    return fromColumns(cols);
  }

  /* Cells that differ, grouped into horizontal runs. An empty string means "clear". */
  function diff(before, after) {
    var a = normalize(before), b = normalize(after);
    var height = Math.max(a.length, b.length);
    var width = Math.max(a.length ? a[0].length : 0, b.length ? b[0].length : 0);
    var runs = [], count = 0;
    for (var r = 0; r < height; r++) {
      var run = null;
      for (var c = 0; c < width; c++) {
        var x = (a[r] && a[r][c]) || '', y = (b[r] && b[r][c]) || '';
        if (x === y) { run = null; continue; }
        if (!run) { run = { row: r, col: c, values: [] }; runs.push(run); }
        run.values.push(y);
        count++;
      }
    }
    return { runs: runs, count: count, height: height, width: width };
  }

  function columnName(index) {
    var s = '';
    for (var n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
      s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    }
    return s;
  }

  function parseSheetLink(text) {
    var value = String(text || '').trim();
    var m = value.match(/\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})/);
    var id = m ? m[1] : (/^[A-Za-z0-9_-]{20,}$/.test(value) ? value : null);
    if (!id) return null;
    var g = value.match(/[#?&]gid=(\d+)/);
    return { id: id, gid: g ? Number(g[1]) : null };
  }

  var api = {
    normalize: normalize, parse: parse, serialize: serialize, signature: signature,
    findNote: findNote, updateNote: updateNote, deleteNote: deleteNote, addNote: addNote,
    moveNote: moveNote, diff: diff, columnName: columnName, parseSheetLink: parseSheetLink,
    ConflictError: ConflictError
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Core = api;
})(this);
