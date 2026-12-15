/* QR-Čtečka – foto k položce (FR-34)
   ---------------------------------------------------------------------------
   Kapitola C7: fotka se **zmenšuje na klientu** (`<input type="file"
   accept="image/*" capture="environment">` + canvas), teprve pak jde do
   Supabase Storage; v databázi se jen zaeviduje (RPC `attachment_add`).
   Cesta v bucketu je `<firma>/<inventura>/<kus>/<soubor>`, takže Storage
   politiky poznají firmu a data zůstávají izolovaná.

   Čisté funkce (cesta, přípona, kontrola velikosti, výpočet zmenšení)
   testuje tests/unit/foto.test.js. */
'use strict';

(function (global) {
  var BUCKET = 'attachments';
  var MAX_UPLOAD_BYTES = 5242880;      /* 5 MB – limit bucketu i serveru */
  var MAX_SOURCE_BYTES = 25 * 1024 * 1024;
  var TARGET_MAX_PX = 1600;            /* delší strana po zmenšení */
  var JPEG_QUALITY = 0.82;
  var ALLOWED = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'];

  var opts = null;
  var bound = false;
  var state = { item: null, inventory: null, photos: [], selectedFile: null };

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

  function show(sel, visible) {
    var el = $(sel);
    if (el) el.classList.toggle('hidden', !visible);
  }

  function toast(message, ok) {
    if (opts && opts.toast) opts.toast(message, ok);
  }

  function client() { return opts.getClient(); }

  function errorMessage(error) {
    return (error && (error.message || String(error))) || 'Neznámá chyba.';
  }

  /* ------------------- čisté funkce (testované v Node) --------------------- */

  /** Přípona souboru podle typu obsahu (FR-34). */
  function extensionFor(mime) {
    var map = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/heic': 'heic',
      'application/pdf': 'pdf'
    };
    return map[String(mime || '').toLowerCase()] || 'bin';
  }

  function isAllowed(mime) {
    return ALLOWED.indexOf(String(mime || '').toLowerCase()) !== -1;
  }

  function isImage(mime) {
    return String(mime || '').toLowerCase().indexOf('image/') === 0;
  }

  /** Cesta v bucketu: firma / inventura / kus / soubor (FR-34). */
  function buildPath(companyId, inventoryId, itemId, extension) {
    var stamp = Date.now();
    var random = Math.random().toString(16).slice(2, 10);
    return [companyId, inventoryId, itemId, 'foto-' + stamp + '-' + random + '.' +
      (extension || 'jpg')].join('/');
  }

  /** Výpočet zmenšení na delší stranu `maxPx` (zachová poměr, nikdy nezvětšuje). */
  function downscaleTarget(width, height, maxPx) {
    var w = Number(width) || 0;
    var h = Number(height) || 0;
    var limit = Number(maxPx) || TARGET_MAX_PX;

    if (!w || !h) return { width: 0, height: 0, scale: 1, needed: false };
    var longest = Math.max(w, h);
    if (longest <= limit) return { width: w, height: h, scale: 1, needed: false };

    var scale = limit / longest;
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
      scale: scale,
      needed: true
    };
  }

  /** Kontrola souboru před nahráním (typ a velikost). */
  function validateFile(file) {
    var f = file || {};
    var size = Number(f.size || 0);

    if (!isAllowed(f.type)) {
      return { ok: false, error: 'Nepodporovaný typ souboru (' + (f.type || 'neznámý') +
        '). Povolené: JPEG, PNG, WebP, HEIC, PDF.' };
    }
    if (size > MAX_SOURCE_BYTES) {
      return { ok: false, error: 'Soubor je příliš velký (' + humanSize(size) +
        '). Zmenšete ho prosím.' };
    }
    return { ok: true };
  }

  /** Velikost čitelně (FR-34, FR-69). */
  function humanSize(bytes) {
    var value = Number(bytes || 0);
    if (!value) return '0 B';
    if (value < 1024) return value + ' B';
    if (value < 1024 * 1024) return (value / 1024).toFixed(0) + ' kB';
    return (value / 1024 / 1024).toFixed(1) + ' MB';
  }

  /** Popis fotky pro výpis (FR-34). */
  function photoLine(attachment) {
    var a = attachment || {};
    return humanSize(a.size_bytes) + ' • ' + (a.created_by_name || '—') +
      (a.note ? ' • ' + a.note : '');
  }

  /* ----------------------- zmenšení obrázku na klientu -------------------- */

  /**
   * Zmenší obrázek na klientu (FR-34, kapitola C7).
   * PDF se nechává bez zmenšení; když prohlížeč canvas nepodporuje, vrátí
   * původní soubor (raději nahrát originál než nic).
   */
  function shrinkImage(file) {
    return new Promise(function (resolve) {
      if (!isImage(file.type) || typeof document === 'undefined' ||
          typeof Image === 'undefined' || !global.URL || !global.URL.createObjectURL) {
        return resolve({ blob: file, mime: file.type, shrank: false });
      }

      var url = global.URL.createObjectURL(file);
      var img = new Image();

      img.onload = function () {
        var target = downscaleTarget(img.naturalWidth, img.naturalHeight, TARGET_MAX_PX);

        /* Malý obrázek posíláme tak, jak je – zbytečná rekomprese. */
        if (!target.needed) {
          global.URL.revokeObjectURL(url);
          return resolve({ blob: file, mime: file.type, shrank: false });
        }

        var canvas = document.createElement('canvas');
        canvas.width = target.width;
        canvas.height = target.height;
        var ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, target.width, target.height);
        global.URL.revokeObjectURL(url);

        canvas.toBlob(function (blob) {
          if (!blob) return resolve({ blob: file, mime: file.type, shrank: false });
          resolve({ blob: blob, mime: 'image/jpeg', shrank: true, target: target });
        }, 'image/jpeg', JPEG_QUALITY);
      };

      img.onerror = function () {
        global.URL.revokeObjectURL(url);
        resolve({ blob: file, mime: file.type, shrank: false });
      };

      img.src = url;
    });
  }

  /* ----------------------------- práce s daty ---------------------------- */

  function loadPhotos(itemId) {
    return client().rpc('item_attachments', { item_id: itemId })
      .then(function (res) {
        if (res.error) throw res.error;
        state.photos = res.data || [];
        renderPhotos();
        return state.photos;
      });
  }

  /** Přílohy celé inventury (upravaFaziCline.md). */
  function loadInventoryPhotos(invId) {
    return client().rpc('inventory_attachments', { inv_id: invId })
      .then(function (res) {
        if (res.error) throw res.error;
        state.photos = res.data || [];
        renderPhotos();
        return state.photos;
      });
  }

  async function uploadPhoto(file, note) {
    var check = validateFile(file);
    if (!check.ok) throw new Error(check.error);

    var item = state.item;
    var inv = state.inventory;
    if (!item && !inv) throw new Error('Není vybraný kus ani inventura.');

    var shrunk = await shrinkImage(file);
    if (shrunk.blob.size > MAX_UPLOAD_BYTES) {
      throw new Error('Soubor se nepodařilo zmenšit pod 5 MB. Zkuste prosím menší rozlišení.');
    }

    var companyId = item ? item.company_id : inv.company_id;
    var inventoryId = item ? item.inventory_id : inv.id;
    var ownerId = item ? item.id : 'inventura';

    var path = buildPath(companyId, inventoryId, ownerId, extensionFor(shrunk.mime));

    var upload = await client().storage.from(BUCKET).upload(path, shrunk.blob, {
      contentType: shrunk.mime,
      upsert: false
    });
    if (upload.error) throw upload.error;

    var record;
    if (item) {
      record = await client().rpc('attachment_add', {
        item_id: item.id,
        storage_path_in: path,
        mime_type_in: shrunk.mime,
        size_bytes_in: shrunk.blob.size,
        note_in: note || null
      });
    } else {
      record = await client().rpc('inventory_attachment_add', {
        inv_id: inv.id,
        storage_path_in: path,
        mime_type_in: shrunk.mime,
        size_bytes_in: shrunk.blob.size,
        note_in: note || null
      });
    }

    if (record.error) {
      /* Když evidenci nezapíšeme, soubor v úložišti uklidíme – ať nezůstane smetí. */
      await client().storage.from(BUCKET).remove([path]);
      throw record.error;
    }

    return { attachment: record.data, shrank: shrunk.shrank };
  }

  async function removePhoto(attachment) {
    var res = await client().rpc('attachment_remove', { attachment_id: attachment.id });
    if (res.error) throw res.error;

    var path = (res.data && res.data.storage_path) || attachment.storage_path;
    if (path) {
      var removed = await client().storage.from(BUCKET).remove([path]);
      if (removed.error) {
        toast('Záznam smazán, soubor v úložišti se nepodařilo odstranit.', false);
      }
    }
    return res.data;
  }

  /** Náhled přes krátkodobou signed URL (bucket je neveřejný). */
  async function previewUrl(attachment) {
    var res = await client().storage.from(BUCKET)
      .createSignedUrl(attachment.storage_path, 300);
    if (res.error) throw res.error;
    return res.data.signedUrl;
  }

  /* -------------------------------- UI ---------------------------------- */

  function renderPhotos() {
    var box = $('#fotoList');
    if (!box) return;

    if (!state.photos.length) {
      box.innerHTML = '<p class="small muted">Zatím žádná fotka.</p>';
      return;
    }

    box.innerHTML = state.photos.map(function (p) {
      return '<div class="foto-item">' +
        '<div class="foto-thumb" data-thumb="' + esc(p.id) + '">…</div>' +
        '<div class="foto-meta"><strong>' + esc(p.mime_type === 'application/pdf'
          ? 'Dokument (PDF)' : 'Fotka') + '</strong>' +
        '<span class="small muted">' + esc(photoLine(p)) + '</span></div>' +
        '<button type="button" class="btn small ghost" data-foto-del="' + esc(p.id) +
        '">Smazat</button></div>';
    }).join('');

    /* Náhledy dotahujeme až po vykreslení – signed URL má platnost 5 minut. */
    state.photos.forEach(function (p) {
      previewUrl(p).then(function (url) {
        var thumb = box.querySelector('[data-thumb="' + p.id + '"]');
        if (!thumb) return;
        thumb.innerHTML = isImage(p.mime_type)
          ? '<img src="' + esc(url) + '" alt="Fotka kusu" loading="lazy">'
          : '<a class="small" href="' + esc(url) + '" target="_blank" rel="noopener">Otevřít</a>';
      }).catch(function () {
        var thumb = box.querySelector('[data-thumb="' + p.id + '"]');
        if (thumb) thumb.textContent = '—';
      });
    });
  }

  function renderItem() {
    var item = state.item;
    var inv = state.inventory;
    var ready = !!item || !!inv;

    show('#fotoEmpty', !ready);
    show('#fotoBody', ready);

    if (!ready) return;

    if (item) {
      setText('#fotoTargetLabel', 'Kus');
      setText('#fotoItemName', item.name || 'Kus');
      setText('#fotoItemCode', item.code || 'bez kódu');
      setText('#fotoHint', 'Uloženo v úložišti pod ' + item.company_id + '/' +
        item.inventory_id + '/' + item.id + '/…');
    } else {
      setText('#fotoTargetLabel', 'Inventura');
      setText('#fotoItemName', inv.name || 'Inventura');
      setText('#fotoItemCode', inv.prefix ? 'prefix ' + inv.prefix : '');
      setText('#fotoHint', 'Příloha k celé inventuře – uloženo pod ' + inv.company_id +
        '/' + inv.id + '/inventura/…');
    }
  }

  function busy(on, text) {
    var btn = $('#fotoUploadBtn');
    if (btn) btn.disabled = !!on;
    setText('#fotoStatus', text || '');
  }

  /* --------------------------- veřejné rozhraní -------------------------- */

  function init(options) {
    opts = options || opts;
    if (bound) return;
    bound = true;

    var pick = $('#fotoFile');
    if (pick) {
      pick.addEventListener('change', function () {
        state.selectedFile = pick.files && pick.files[0] ? pick.files[0] : null;
        if (state.selectedFile) {
          setText('#fotoFileName', state.selectedFile.name + ' (' +
            humanSize(state.selectedFile.size) + ')');
        } else {
          setText('#fotoFileName', '');
        }
      });
    }

    var upload = $('#fotoUploadBtn');
    if (upload) {
      upload.addEventListener('click', async function () {
        if (!state.selectedFile) return toast('Nejprve vyberte soubor.', false);
        if (!state.item && !state.inventory) {
          return toast('Není vybraný kus ani inventura.', false);
        }

        busy(true, 'Nahrávám…');
        try {
          var res = await uploadPhoto(state.selectedFile, ($('#fotoNote') || {}).value);
          toast(res.shrank ? 'Fotka zmenšena a nahrána.' : 'Soubor nahrán.', true);
          state.selectedFile = null;
          if (pick) pick.value = '';
          setText('#fotoFileName', '');
          var note = $('#fotoNote');
          if (note) note.value = '';
          if (state.item) await loadPhotos(state.item.id);
          else if (state.inventory) await loadInventoryPhotos(state.inventory.id);
        } catch (error) {
          toast('Nahrání selhalo: ' + errorMessage(error), false);
        } finally {
          busy(false, '');
        }
      });
    }

    var list = $('#fotoList');
    if (list) {
      list.addEventListener('click', async function (event) {
        var btn = event.target.closest('[data-foto-del]');
        if (!btn) return;
        var id = btn.getAttribute('data-foto-del');
        var photo = state.photos.filter(function (p) { return p.id === id; })[0];
        if (!photo) return;

        /* Dialog bere objekt s title/text/okLabel (app.js → confirmDialog). */
        var ok = await opts.confirm({
          title: 'Smazat fotku?',
          text: 'Fotka se odstraní z evidence i z úložiště.',
          okLabel: 'Smazat'
        });
        if (!ok) return;

        try {
          await removePhoto(photo);
          toast('Fotka smazána.', true);
          if (state.item) await loadPhotos(state.item.id);
          else if (state.inventory) await loadInventoryPhotos(state.inventory.id);
        } catch (error) {
          toast('Smazání selhalo: ' + errorMessage(error), false);
        }
      });
    }
  }

  /** Přepne kartu na vybraný kus a načte jeho fotky. */
  function setItem(item) {
    state.item = item || null;
    state.photos = [];
    renderItem();
    if (state.item && state.item.id) {
      loadPhotos(state.item.id).catch(function (error) {
        toast('Fotky se nepodařilo načíst: ' + errorMessage(error), false);
      });
    } else {
      renderPhotos();
    }
  }

  function clear() { setItem(null); }

  /** Přepne kartu na celou inventuru (příloha k inventuře – upravaFaziCline.md). */
  function setInventory(companyId, inventoryId) {
    /* Když je vybraný kus ze stejné inventury, výběr kusu neměníme. */
    if (state.item && state.item.inventory_id === inventoryId) return;

    state.item = null;
    state.inventory = inventoryId
      ? { id: inventoryId, company_id: companyId || null }
      : null;
    state.photos = [];
    renderItem();

    if (state.inventory) {
      loadInventoryPhotos(state.inventory.id).catch(function (error) {
        toast('Přílohy se nepodařilo načíst: ' + errorMessage(error), false);
      });
    } else {
      renderPhotos();
    }
  }

  var api = {
    init: init,
    setItem: setItem,
    setInventory: setInventory,
    clear: clear,
    loadPhotos: loadPhotos,
    loadInventoryPhotos: loadInventoryPhotos,
    uploadPhoto: uploadPhoto,
    removePhoto: removePhoto,
    previewUrl: previewUrl,
    /* čisté funkce */
    extensionFor: extensionFor,
    isAllowed: isAllowed,
    isImage: isImage,
    buildPath: buildPath,
    downscaleTarget: downscaleTarget,
    validateFile: validateFile,
    shrinkImage: shrinkImage,
    humanSize: humanSize,
    photoLine: photoLine,
    BUCKET: BUCKET,
    MAX_UPLOAD_BYTES: MAX_UPLOAD_BYTES,
    TARGET_MAX_PX: TARGET_MAX_PX
  };

  global.Foto = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
