/* QR-Čtečka – záloha a obnova firmy (FR-49)
   ---------------------------------------------------------------------------
   Záloha je jeden JSON soubor se všemi daty firmy; obnova umí režim **doplnit**
   (merge – nic nepřepisuje) nebo **nahradit** (replace – nejdřív smaže data
   firmy). Před obnovou se vždy nejdřív zobrazí **náhled**, který se na serveru
   skutečně provede a vrátí zpět, takže ukazuje opravdový výsledek.

   Soubor se nahrává celý do prohlížeče a posílá jako JSON; nic se neukládá do
   `localStorage`. Čisté funkce (název souboru, kontrola obsahu, popis výsledku)
   testuje tests/unit/zaloha.test.js. */
'use strict';

(function (global) {
  var MAX_BYTES = 64 * 1024 * 1024;   /* 64 MB – záloha velké firmy se vejde */

  var opts = null;
  var bound = false;
  var state = { payload: null, fileName: null, busy: false };

  function $(sel) { return document.querySelector(sel); }

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function setText(sel, text) {
    var el = $(sel);
    if (el) el.textContent = text;
  }

  function toast(message, ok) {
    if (opts && opts.toast) opts.toast(message, ok);
  }

  function client() { return opts.getClient(); }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Název souboru zálohy: zaloha-<firma>-<datum>.json */
  function backupFileName(companyName, date) {
    var d = date instanceof Date ? date : new Date();
    var stamp = d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');

    var slug = String(companyName == null ? 'firma' : companyName)
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')   /* bez diakritiky */
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'firma';

    return 'zaloha-' + slug + '-' + stamp + '.json';
  }

  /** Kontrola obsahu souboru před odesláním na server (FR-49). */
  function validatePayload(parsed) {
    var errors = [];

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, errors: ['Soubor neobsahuje JSON objekt se zálohou.'] };
    }
    if (parsed.format !== 'qr-ctecka-backup') {
      errors.push('Soubor není záloha QR-Čtečky (chybí označení formátu).');
    }
    if (Number(parsed.version) > 1) {
      errors.push('Záloha je z novější verze aplikace (verze ' + parsed.version + ').');
    }
    if (!parsed.company || !parsed.company.id) {
      errors.push('V záloze chybí firma.');
    }
    if (!parsed.counts || typeof parsed.counts.items !== 'number') {
      errors.push('V záloze chybí souhrn dat.');
    }

    return { ok: errors.length === 0, errors: errors };
  }

  /** Krátký popis obsahu zálohy (co v ní je). */
  function describeBackup(payload) {
    var c = (payload || {}).counts || {};
    var parts = [
      'kusů: ' + (c.items || 0),
      'inventur: ' + (c.inventories || 0),
      'skupin: ' + (c.qr_groups || 0),
      'skenů: ' + (c.scans || 0)
    ];
    if (c.assets) parts.push('karet majetku: ' + c.assets);
    if (c.loans) parts.push('zápůjček: ' + c.loans);
    if (c.inspection_plans) parts.push('termínů revizí: ' + c.inspection_plans);
    if (c.attachments) parts.push('fotek: ' + c.attachments);
    if (c.profiles) parts.push('členů týmu: ' + c.profiles);

    return 'Záloha firmy „' + (((payload || {}).company || {}).name || '—') + '“ z ' +
      formatDateTime((payload || {}).exported_at) + ' • ' + parts.join(', ') + '.';
  }

  function formatDateTime(value) {
    if (!value) return '—';
    try {
      return new Date(value).toLocaleString('cs-CZ');
    } catch (error) {
      return String(value);
    }
  }

  /** Popis výsledku obnovy (kolik čeho se vložilo). */
  function restoreSummary(result) {
    var r = result || {};
    var ins = r.inserted || {};
    var rows = Object.keys(ins)
      .filter(function (k) { return Number(ins[k]) > 0; })
      .map(function (k) { return LABEL[k] || k; });

    var text = r.message || 'Hotovo.';
    if (rows.length) {
      text += ' Obnoveno: ' + rows.join(', ') + '.';
    }
    if (Number(r.profiles_skipped) > 0) {
      text += ' ' + r.profiles_skipped + ' členů týmu nemá v aplikaci účet – pozvěte je prosím znovu.';
    }
    return text;
  }

  var LABEL = {
    profiles: 'členové týmu',
    inventories: 'inventury',
    qr_groups: 'skupiny',
    items: 'kusy',
    qr_group_members: 'členství ve skupinách',
    scans: 'skeny',
    attachments: 'fotky',
    exports: 'exporty',
    import_profiles: 'profily importu',
    label_templates: 'šablony tisku',
    entities: 'entity',
    assets: 'karty majetku',
    holders: 'osoby pro zápůjčky',
    loans: 'zápůjčky',
    loan_signatures: 'podpisy zápůjček',
    inspection_types: 'druhy revizí',
    inspection_plans: 'termíny revizí',
    inspection_records: 'záznamy revizí',
    notifications: 'oznámení',
    api_keys: 'API klíče',
    audit_log: 'auditní záznamy'
  };

  /* ------------------------------- vykreslení ------------------------------ */

  function renderReport(result) {
    var box = $('#backupReport');
    if (!box) return;

    var r = result || {};
    var before = r.before || {};
    var after = r.after || {};
    var ins = r.inserted || {};

    var rows = Object.keys(LABEL).filter(function (key) {
      return Number(ins[key]) > 0;
    }).map(function (key) {
      return '<tr><td>' + esc(LABEL[key]) + '</td><td>' + esc(ins[key]) + '</td></tr>';
    }).join('');

    box.innerHTML =
      '<p class="small"><strong>' + esc(r.dry_run ? 'Náhled obnovy' : 'Obnova provedena') +
      '</strong> (režim ' + esc(r.mode === 'replace' ? 'nahradit' : 'doplnit') + ')</p>' +
      '<p class="small muted">Před: ' + esc(before.items || 0) + ' kusů, ' +
      esc(before.inventories || 0) + ' inventur. Po: ' + esc(after.items || 0) + ' kusů, ' +
      esc(after.inventories || 0) + ' inventur.</p>' +
      (rows ? '<div class="table-wrap"><table><thead><tr><th>Co</th><th>Vloženo</th></tr>' +
        '</thead><tbody>' + rows + '</tbody></table></div>'
        : '<p class="small muted">Nic nového k vložení – data už v aplikaci jsou.</p>') +
      (Number(r.profiles_skipped) > 0
        ? '<p class="small">Pozor: ' + esc(r.profiles_skipped) +
          ' členů týmu nemá v aplikaci účet – pozvěte je prosím znovu.</p>'
        : '');
  }

  function renderFile() {
    var info = $('#backupFileInfo');
    if (!info) return;

    if (!state.payload) {
      info.textContent = 'Vyberte soubor se zálohou (.json).';
      return;
    }
    info.textContent = state.fileName + ' • ' + describeBackup(state.payload);
  }

  function setBusy(on) {
    state.busy = !!on;
    ['#backupDownload', '#backupRestore'].forEach(function (sel) {
      var el = $(sel);
      if (el) el.disabled = !!on;
    });
  }

  /* --------------------------------- akce ---------------------------------- */

  /** Stáhne zálohu jako soubor (FR-49). */
  async function download() {
    setText('#backupStatus', 'Připravuji zálohu…');
    setBusy(true);

    try {
      var res = await client().rpc('company_backup', {
        cid: opts.companyId(),
        include_audit_in: !!($('#backupIncludeAudit') || {}).checked,
        include_api_keys_in: !!($('#backupIncludeKeys') || {}).checked
      });
      if (res.error) throw res.error;

      var text = JSON.stringify(res.data, null, 2);
      var name = backupFileName(((res.data || {}).company || {}).name, new Date());

      var blob = new global.Blob([text], { type: 'application/json' });
      var url = global.URL.createObjectURL(blob);
      var link = global.document.createElement('a');
      link.href = url;
      link.download = name;
      global.document.body.appendChild(link);
      link.click();
      global.document.body.removeChild(link);
      global.setTimeout(function () { global.URL.revokeObjectURL(url); }, 5000);

      setText('#backupStatus', 'Záloha uložena jako ' + name + ' (' +
        Math.round(text.length / 1024) + ' kB).');
      toast('Záloha stažena do počítače.', true);
    } catch (error) {
      var message = 'Zálohu se nepodařilo vytvořit: ' + errorMessage(error);
      setText('#backupStatus', message);
      toast(message, false);
    } finally {
      setBusy(false);
    }
  }

  /** Nahraje soubor se zálohou a ověří jeho obsah (FR-49). */
  function readFile(file) {
    return new Promise(function (resolve, reject) {
      if (!file) return reject(new Error('Nebyl vybrán žádný soubor.'));
      if (file.size > MAX_BYTES) {
        return reject(new Error('Soubor je příliš velký (' +
          Math.round(file.size / 1024 / 1024) + ' MB); limit je 64 MB.'));
      }

      var reader = new global.FileReader();
      reader.onload = function () {
        var parsed;
        try {
          parsed = JSON.parse(String(reader.result));
        } catch (error) {
          return reject(new Error('Soubor není platný JSON.'));
        }

        var check = validatePayload(parsed);
        if (!check.ok) return reject(new Error(check.errors[0]));
        resolve(parsed);
      };
      reader.onerror = function () { reject(new Error('Soubor se nepodařilo přečíst.')); };
      reader.readAsText(file);
    });
  }

  /** Obnova: nejdřív náhled, po potvrzení ostrý běh (FR-49). */
  async function restore() {
    if (!state.payload) return toast('Nejprve vyberte soubor se zálohou.', false);

    var mode = (($('#backupMode') || {}).value || 'merge').toLowerCase();
    var dryRun = !!($('#backupDryRun') || {}).checked;

    if (!dryRun) {
      var ok = await opts.confirm({
        title: mode === 'replace' ? 'Nahradit data firmy zálohou?' : 'Doplnit data ze zálohy?',
        body: mode === 'replace'
          ? 'Současné kusy, inventury, skupiny, skeny i fotky firmy se smažou a nahradí ' +
            'obsahem zálohy. Akce je nevratná – doporučujeme nejdřív náhled.'
          : 'Do firmy se doplní jen to, co v ní chybí. Existující data zůstanou beze změny.'
      });
      if (!ok) return;
    }

    setText('#backupStatus', dryRun ? 'Počítám náhled…' : 'Obnovuji…');
    setBusy(true);

    try {
      var res = await client().rpc('company_restore', {
        payload: state.payload,
        mode_in: mode,
        dry_run_in: dryRun
      });
      if (res.error) throw res.error;

      renderReport(res.data);
      var message = restoreSummary(res.data);
      setText('#backupStatus', message);
      toast(message, true);

      if (!dryRun && opts.onRestored) opts.onRestored(res.data);
    } catch (error) {
      var text = 'Obnovu se nepodařilo dokončit: ' + errorMessage(error);
      setText('#backupStatus', text);
      toast(text, false);
    } finally {
      setBusy(false);
    }
  }

  function bind() {
    var downloadBtn = $('#backupDownload');
    if (downloadBtn) downloadBtn.addEventListener('click', download);

    var file = $('#backupFile');
    if (file) {
      file.addEventListener('change', async function () {
        var chosen = file.files && file.files[0] ? file.files[0] : null;
        state.payload = null;
        state.fileName = null;

        if (!chosen) return renderFile();

        try {
          state.payload = await readFile(chosen);
          state.fileName = chosen.name;
          setText('#backupStatus', '');
          renderFile();
        } catch (error) {
          renderFile();
          setText('#backupStatus', errorMessage(error));
          toast(errorMessage(error), false);
        }
      });
    }

    var restoreBtn = $('#backupRestore');
    if (restoreBtn) restoreBtn.addEventListener('click', restore);
  }

  function init(options) {
    opts = options || opts;
    if (bound) return;
    bound = true;
    bind();
    renderFile();
  }

  var api = {
    init: init,
    download: download,
    restore: restore,
    readFile: readFile,
    /* čisté funkce */
    backupFileName: backupFileName,
    validatePayload: validatePayload,
    describeBackup: describeBackup,
    restoreSummary: restoreSummary,
    formatDateTime: formatDateTime,
    LABEL: LABEL,
    MAX_BYTES: MAX_BYTES
  };

  global.QrZaloha = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
