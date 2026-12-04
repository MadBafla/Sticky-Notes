/* Everything that talks to Google. Uses only the non-sensitive drive.file scope. */
(function () {
  'use strict';

  var SCOPE = 'https://www.googleapis.com/auth/drive.file';
  var SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets/';
  var DRIVE = 'https://www.googleapis.com/drive/v3/';
  var SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
  var TOKEN_KEY = 'sticky.token';
  var BACKUP_TAB = '_backup', LOG_TAB = '_log';
  var CHUNK = 45000; /* a cell holds at most 50,000 characters */
  var KEEP_MOVES = 10, KEEP_LOG = 500;

  var cfg = window.STICKY_CONFIG || {};
  var tokenClient = null, pending = null, libraries = null;
  var token = readToken();

  function readToken() {
    try {
      var t = JSON.parse(sessionStorage.getItem(TOKEN_KEY));
      return t && t.expires > Date.now() ? t : null;
    } catch (e) { return null; }
  }

  function AuthError(message) {
    var e = new Error(message);
    e.name = 'AuthError';
    return e;
  }

  function script(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = resolve;
      s.onerror = function () {
        s.remove();
        reject(new Error('Could not load ' + src + '. Check the connection and any content blocker.'));
      };
      document.head.appendChild(s);
    });
  }

  /* Load early, so the sign-in popup opens directly from the click (Safari requires it). */
  function load() {
    if (!libraries) {
      libraries = Promise.all([
        script('https://accounts.google.com/gsi/client'),
        script('https://apis.google.com/js/api.js').then(function () {
          return new Promise(function (resolve, reject) {
            window.gapi.load('picker', { callback: resolve, onerror: reject });
          });
        })
      ]).then(function () {
        tokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: cfg.clientId,
          scope: SCOPE,
          callback: onToken,
          error_callback: function (err) {
            settle(AuthError(err && err.type === 'popup_failed_to_open'
              ? 'The browser blocked the Google sign-in window. Allow pop-ups for this site and try again.'
              : 'The Google sign-in window was closed before sign-in finished.'));
          }
        });
      }).catch(function (e) { libraries = null; throw e; });
    }
    return libraries;
  }

  function settle(error) {
    if (!pending) return;
    var p = pending;
    pending = null;
    if (error) p.reject(error); else p.resolve();
  }

  function onToken(res) {
    if (res.error) return settle(AuthError('Google sign-in failed: ' + res.error));
    if (!window.google.accounts.oauth2.hasGrantedAllScopes(res, SCOPE)) {
      return settle(AuthError('Permission to open your chosen spreadsheet was not granted.'));
    }
    token = { value: res.access_token, expires: Date.now() + (Number(res.expires_in) - 60) * 1000 };
    try { sessionStorage.setItem(TOKEN_KEY, JSON.stringify(token)); } catch (e) { /* memory only */ }
    settle();
  }

  /* Must be called from a click. Google shows its own login page if no one is signed in. */
  function signIn(options) {
    if (!tokenClient) return Promise.reject(AuthError('Google is still loading. Try again in a moment.'));
    return new Promise(function (resolve, reject) {
      pending = { resolve: resolve, reject: reject };
      var request = { prompt: options && options.chooseAccount ? 'select_account' : '' };
      if (options && options.hint && !options.chooseAccount) request.login_hint = options.hint;
      tokenClient.requestAccessToken(request);
    });
  }

  function signedIn() { return !!(token && token.expires > Date.now()); }

  function forget() {
    token = null;
    try { sessionStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignore */ }
  }

  function call(url, body) {
    if (!signedIn()) return Promise.reject(AuthError('Your Google session expired. Sign in again.'));
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, 20000);
    var init = { headers: { Authorization: 'Bearer ' + token.value }, signal: controller.signal, cache: 'no-store' };
    if (body) {
      init.method = 'POST';
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch(url, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.ok) return data;
        if (res.status === 401) { forget(); throw AuthError('Your Google session expired. Sign in again.'); }
        var e = new Error('Google answered ' + res.status + ': ' + ((data.error && data.error.message) || res.statusText));
        e.status = res.status;
        throw e;
      });
    }, function (e) {
      throw new Error(e.name === 'AbortError' ? 'Google did not answer in time.' : 'Network error. Check your connection.');
    }).finally(function () { clearTimeout(timer); });
  }

  function currentUser() {
    return call(DRIVE + 'about?fields=user(emailAddress)').then(function (d) { return d.user.emailAddress; });
  }

  /* Google's own Drive file chooser. With `fileId` it shows just that file, to grant access to a link. */
  function pick(fileId) {
    return new Promise(function (resolve, reject) {
      var p = window.google.picker;
      var views = [];
      function view() {
        var v = new p.DocsView(p.ViewId.SPREADSHEETS).setMimeTypes(SHEET_MIME);
        if (fileId) v.setFileIds(fileId);
        views.push(v);
        return v;
      }
      if (fileId) view();
      else { view().setOwnedByMe(true).setLabel('My spreadsheets'); view().setOwnedByMe(false).setLabel('Shared with me'); }

      var builder = new p.PickerBuilder()
        .setOAuthToken(token.value)
        .setDeveloperKey(cfg.apiKey)
        .setAppId(cfg.appId)
        .setCallback(function (data) {
          if (data.action === p.Action.PICKED) resolve(data.docs[0].id);
          else if (data.action === p.Action.CANCEL) resolve(null);
          else if (data.action === 'error') reject(new Error('The Google Drive chooser reported an error.'));
        });
      views.forEach(function (v) { builder.addView(v); });
      builder.build().setVisible(true);
    });
  }

  function metadata(id) {
    return call(SHEETS + id + '?fields=properties.title,sheets.properties');
  }

  /* Spreadsheet name, whether this user may edit it, and its tabs. */
  function describe(id) {
    return call(DRIVE + 'files/' + id + '?supportsAllDrives=true&fields=name,mimeType,capabilities(canEdit)').then(function (file) {
      if (file.mimeType !== SHEET_MIME) {
        throw new Error('This file is not a Google Sheet. For an Excel file, open it in Google Sheets and use File > Save as Google Sheets.');
      }
      return metadata(id).then(function (meta) {
        var tabs = meta.sheets.map(function (s) { return s.properties; })
          .filter(function (p) { return p.title !== BACKUP_TAB && p.title !== LOG_TAB && p.sheetType !== 'OBJECT'; })
          .map(function (p) { return { gid: p.sheetId, title: p.title, rtl: !!p.rightToLeft }; });
        return { id: id, name: file.name, canEdit: !!(file.capabilities && file.capabilities.canEdit), tabs: tabs };
      });
    });
  }

  function cell(text) { return text === '' ? {} : { userEnteredValue: { stringValue: String(text) } }; }

  /* One open spreadsheet tab. */
  function source(id, gid) {
    var service = {}; /* tab title -> sheetId, for _backup and _log */

    function batch(requests) { return call(SHEETS + id + ':batchUpdate', { requests: requests }); }

    function ensureTab(title, header) {
      return metadata(id).then(function (meta) {
        var found = meta.sheets.filter(function (s) { return s.properties.title === title; })[0];
        if (found) return (service[title] = found.properties.sheetId);
        return batch([{ addSheet: { properties: { title: title } } }]).then(function (res) {
          var newId = res.replies[0].addSheet.properties.sheetId;
          service[title] = newId;
          return batch([{ appendCells: { sheetId: newId, rows: [{ values: header.map(cell) }], fields: 'userEnteredValue' } }])
            .then(function () { return newId; });
        });
      });
    }

    function readTab(title) {
      return call(SHEETS + id + '/values/' + encodeURIComponent(title)).then(function (d) { return d.values || []; });
    }

    function read() {
      return call(SHEETS + id + '/values:batchGetByDataFilter', { dataFilters: [{ gridRange: { sheetId: gid } }] })
        .then(function (d) {
          var range = d.valueRanges && d.valueRanges[0] && d.valueRanges[0].valueRange;
          return Core.normalize((range && range.values) || []);
        });
    }

    /* The note change and its backup row go in ONE atomic request. */
    function write(before, after, entry) {
      var changes = Core.diff(before, after);
      return ensureTab(BACKUP_TAB, ['id', 'time', 'user', 'move', 'tab', 'previous content (do not edit)']).then(function (backupId) {
        return metadata(id).then(function (meta) {
          var sheet = meta.sheets.filter(function (s) { return s.properties.sheetId === gid; })[0];
          if (!sheet) throw new Error('The sticky notes tab no longer exists. Choose the spreadsheet again.');
          var size = sheet.properties.gridProperties;
          var requests = [];
          if (changes.height > size.rowCount) {
            requests.push({ appendDimension: { sheetId: gid, dimension: 'ROWS', length: changes.height - size.rowCount } });
          }
          if (changes.width > size.columnCount) {
            requests.push({ appendDimension: { sheetId: gid, dimension: 'COLUMNS', length: changes.width - size.columnCount } });
          }
          changes.runs.forEach(function (run) {
            requests.push({ updateCells: {
              start: { sheetId: gid, rowIndex: run.row, columnIndex: run.col },
              rows: [{ values: run.values.map(cell) }],
              fields: 'userEnteredValue'
            } });
          });
          var json = JSON.stringify(entry.before);
          var row = [entry.id, entry.ts, entry.user, entry.label, String(gid)];
          for (var i = 0, end; i < json.length; i = end) {
            end = i + CHUNK;
            var code = json.charCodeAt(end - 1);
            if (code >= 0xD800 && code <= 0xDBFF) end--; /* do not split an emoji in two */
            row.push(json.slice(i, end));
          }
          requests.push({ appendCells: { sheetId: backupId, rows: [{ values: row.map(cell) }], fields: 'userEnteredValue' } });
          return batch(requests);
        });
      });
    }

    /* Keep only the newest `keep` rows that match. Row 1 is the header. */
    function prune(title, keep, matches) {
      return readTab(title).then(function (rows) {
        var indexes = [];
        rows.forEach(function (r, i) { if (i > 0 && matches(r)) indexes.push(i); });
        var old = indexes.slice(0, Math.max(0, indexes.length - keep));
        if (!old.length) return null;
        return batch(old.reverse().map(function (i) {
          return { deleteDimension: { range: { sheetId: service[title], dimension: 'ROWS', startIndex: i, endIndex: i + 1 } } };
        }));
      });
    }

    function pruneHistory() {
      return prune(BACKUP_TAB, KEEP_MOVES, function (r) { return r[4] === String(gid); });
    }

    function history() {
      return readTab(BACKUP_TAB).then(function (rows) {
        return rows.slice(1).filter(function (r) { return r[4] === String(gid); }).map(function (r) {
          var before = null;
          try { before = JSON.parse(r.slice(5).join('')); } catch (e) { /* hand-edited row */ }
          return { id: r[0], ts: r[1], user: r[2], label: r[3], before: before };
        }).filter(function (e) { return e.before; }).reverse().slice(0, KEEP_MOVES);
      }, function (e) {
        if (e.status === 400) return []; /* no _backup tab yet */
        throw e;
      });
    }

    function pushLog(entries) {
      return ensureTab(LOG_TAB, ['time', 'user', 'what failed', 'details']).then(function (logId) {
        return batch([{ appendCells: {
          sheetId: logId,
          rows: entries.map(function (e) { return { values: [e.ts, e.user, e.context, e.message].map(cell) }; }),
          fields: 'userEnteredValue'
        } }]);
      }).then(function () {
        return prune(LOG_TAB, KEEP_LOG, function () { return true; });
      });
    }

    return { read: read, write: write, pruneHistory: pruneHistory, history: history, pushLog: pushLog };
  }

  window.Google = {
    configured: !!(cfg.clientId && cfg.apiKey && cfg.appId),
    load: load, signIn: signIn, signedIn: signedIn, forget: forget,
    currentUser: currentUser, pick: pick, describe: describe, source: source
  };
})();
