(() => {
  'use strict';

  const deckEl = document.getElementById('deck');
  const actionsRowEl = document.getElementById('actionsRow');
  const organizeRowEl = document.getElementById('organizeRow');
  const detailsSheetEl = document.getElementById('detailsSheet');
  const detailsListEl = document.getElementById('detailsList');
  const detailsStatusEl = document.getElementById('detailsStatus');
  const detailsCopyPathBtn = document.getElementById('detailsCopyPath');
  const detailsRevealBtn = document.getElementById('detailsReveal');
  const detailsCloseBtn = document.getElementById('detailsClose');
  const detailsBackdrop = document.getElementById('detailsBackdrop');
  const detailsLink = document.getElementById('detailsLink');
  const progressFillEl = document.getElementById('progressFill');
  const statsLineEl = document.getElementById('statsLine');
  const appTitleEl = document.getElementById('appTitle');
  const sourceLabelEl = document.getElementById('sourceLabel');
  const rescanLink = document.getElementById('rescanLink');
  const emptyTrashLink = document.getElementById('emptyTrashLink');
  const settingsLink = document.getElementById('settingsLink');
  const playlistLink = document.getElementById('playlistLink');
  const playlistModal = document.getElementById('playlistModal');
  const playlistModalTitleEl = document.getElementById('playlistModalTitle');
  const playlistNavidromeLink = document.getElementById('playlistNavidromeLink');
  const playlistCloseBtn = document.getElementById('playlistClose');
  const playlistPlayerEl = document.getElementById('playlistPlayer');
  const playlistNowEl = document.getElementById('playlistNow');
  const playlistPrevBtn = document.getElementById('playlistPrev');
  const playlistPlayAllBtn = document.getElementById('playlistPlayAll');
  const playlistNextBtn = document.getElementById('playlistNext');
  const playlistAudioEl = document.getElementById('playlistAudio');
  const playlistStatusEl = document.getElementById('playlistStatus');
  const playlistListEl = document.getElementById('playlistList');
  const shortcutsLink = document.getElementById('shortcutsLink');
  const shortcutsModal = document.getElementById('shortcutsModal');
  const shortcutsClose = document.getElementById('shortcutsClose');
  const shortcutListEl = document.getElementById('shortcutList');
  const liveRegionEl = document.getElementById('liveRegion');
  const filterBarEl = document.getElementById('filterBar');
  const filterInputEl = document.getElementById('filterInput');
  const filterPresetsEl = document.getElementById('filterPresets');
  const filterSubmitEl = document.getElementById('filterSubmit');
  const filterChipsEl = document.getElementById('filterChips');
  const filterClearEl = document.getElementById('filterClear');
  const noteRowEl = document.getElementById('noteRow');
  const cardNoteEl = document.getElementById('cardNote');
  let presetsKey = '';
  let playlistTracks = [];
  let playlistPlayingIdx = -1;

  const I18N = {
    en: {
      details: 'Details',
      undo: 'Undo',
      all: 'All',
      filter: 'Filter',
      clear: 'Clear',
      filterPlaceholder: 'Search title, author, category, cookbook…',
      reviewed: 'reviewed',
      done: 'Done',
      left: 'Left',
      total: 'Total',
      loadingAudio: 'Loading audio…',
      play: 'Play',
      pause: 'Pause',
      back10: '−10s',
      fwd10: '+10s',
      audioError: 'Could not load audio',
      allDone: (n) => `All done. ${n} item(s) reviewed.`,
      playlist: 'Playlist',
      playlistEmpty: 'No songs added yet. Swipe right to add your first song.',
      playlistLoading: 'Loading playlist…',
      playAll: 'Play all',
      openNavidrome: 'Open in Navidrome',
      removeTrack: 'Remove from playlist',
      shortcutsTitle: 'Shortcuts',
      detailsTitle: 'Details',
    },
    ru: {
      details: 'Подробнее',
      undo: 'Назад',
      all: 'Все',
      filter: 'Найти',
      clear: 'Сброс',
      filterPlaceholder: 'Поиск по исполнителю или песне…',
      reviewed: 'просмотрено',
      done: 'Готово',
      left: 'Осталось',
      total: 'Всего',
      loadingAudio: 'Загрузка песни…',
      play: 'Играть',
      pause: 'Пауза',
      back10: '−10с',
      fwd10: '+10с',
      audioError: 'Не удалось загрузить песню',
      allDone: (n) => `Готово! Просмотрено песен: ${n}.`,
      playlist: 'Плейлист',
      playlistEmpty: 'В плейлисте пока пусто. Смахните вправо или нажмите «Добавить».',
      playlistLoading: 'Загрузка плейлиста…',
      playAll: 'Слушать всё',
      openNavidrome: 'Открыть в Navidrome',
      removeTrack: 'Убрать из плейлиста',
      shortcutsTitle: 'Управление',
      detailsTitle: 'О песне',
    },
  };

  function tr(key) {
    const loc = state && state.ui && state.ui.locale === 'ru' ? 'ru' : 'en';
    return I18N[loc][key] ?? I18N.en[key];
  }

  const DRAG_THRESHOLD = 110;
  let state = null; // last /api/queue payload
  let dragging = null;
  let busy = false;
  let focusBeforeModal = null;
  let detailsOpen = false;
  let detailsDismissed = false;
  let detailsForId = null;
  let detailsCache = null;
  let prefetchTimer = null;
  const prefetchedThumbs = new Set();
  const deckCleanups = new Set();

  const KEY_LABEL = {
    ArrowLeft: '←',
    ArrowRight: '→',
    ArrowUp: '↑',
    ArrowDown: '↓',
    ' ': 'Space',
  };

  const KEY_SPOKEN = {
    ArrowLeft: 'left arrow',
    ArrowRight: 'right arrow',
    ArrowUp: 'up arrow',
    ArrowDown: 'down arrow',
    ' ': 'space',
  };

  async function api(path, options) {
    const headers = {
      'Content-Type': 'application/json',
      'X-Requested-With': 'SwipeAnything',
      ...((options && options.headers) || {}),
    };
    const res = await fetch(path, {
      ...options,
      headers,
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) {
      window.location.href = '/login';
      throw new Error('Authentication required');
    }
    if (!res.ok) throw new Error(body.error || `Request failed: ${res.status}`);
    return body;
  }

  function fmtMetaBadges(meta) {
    if (!meta) return [];
    const out = [];
    for (const [key, value] of Object.entries(meta)) {
      if (value === undefined || value === null || value === '') continue;
      const v = String(value);
      if (key === 'nightshift') {
        out.push({
          text: v === 'ready' ? 'NightShift Ready' : 'Needs Convert',
          cls: v === 'ready' ? 'badge-good' : 'badge-warn',
        });
      } else if (key === 'photo') {
        out.push({
          text: v === 'dish' ? 'Dish Photo' : 'Cookbook Cover',
          cls: v === 'dish' ? 'badge-good' : '',
        });
      } else if (key === 'ingredients') {
        out.push({ text: `${v} ingredients`, cls: '' });
      } else if (key === 'steps') {
        out.push({ text: `${v} steps`, cls: '' });
      } else if (key === 'page' || key === 'location') {
        out.push({ text: v, cls: 'badge-loc' });
      } else if (key === 'chapter') {
        out.push({ text: v, cls: '' });
      } else if (
        key === 'category' ||
        key === 'format' ||
        key === 'size' ||
        key === 'cookbook' ||
        key === 'yield' ||
        key === 'duration' ||
        key === 'year' ||
        key === 'decade'
      ) {
        out.push({ text: v, cls: '' });
      } else {
        out.push({ text: `${key}: ${v}`, cls: '' });
      }
    }
    return out;
  }

  function isSafeHref(url) {
    if (typeof url !== 'string') return false;
    const s = url.trim();
    return s.startsWith('https://') || s.startsWith('http://') || s.startsWith('/api/source/');
  }

  function cleanActionLabel(label) {
    return String(label || '').replace(/[\u2190-\u2193]/g, '').trim();
  }

  const DOC_HEADING_RE = /^(ABOUT THIS BOOK|CONTENTS|PREVIEW|INGREDIENTS|INSTRUCTIONS|DIRECTIONS|METHOD|NOTES)$/i;

  function renderFormattedText(container, rawText, item) {
    container.textContent = '';
    const normStr = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const normTitle = normStr(item && item.title);
    const normSub = normStr(item && item.subtitle);

    const lines = String(rawText || '').slice(0, 20000).split(/\r?\n/);
    // Skip redundant top header block already shown in split-header
    let idx = 0;
    while (idx < Math.min(lines.length, 5)) {
      const ln = lines[idx].trim();
      if (!ln) {
        idx++;
        continue;
      }
      const nl = normStr(ln);
      if (
        (normTitle && nl === normTitle) ||
        (normSub && (nl === normSub || nl === `by ${normSub}`)) ||
        /^by\s+/i.test(ln) ||
        /^from:\s+/i.test(ln) ||
        /·\s*(epub|pdf|azw3|mobi|djvu)\s*·/i.test(ln)
      ) {
        idx++;
        continue;
      }
      break;
    }

    for (; idx < lines.length; idx++) {
      const ln = lines[idx].trim();
      if (!ln) continue;

      if (DOC_HEADING_RE.test(ln)) {
        const h = document.createElement('div');
        h.className = 'doc-heading';
        h.textContent = ln;
        container.appendChild(h);
        continue;
      }

      if (ln.startsWith('• ') || ln.startsWith('- ')) {
        const b = document.createElement('div');
        b.className = 'doc-bullet';
        b.textContent = ln.slice(2).trim();
        container.appendChild(b);
        continue;
      }

      const stepMatch = ln.match(/^(\d+)\.\s+(.*)$/);
      if (stepMatch) {
        const row = document.createElement('div');
        row.className = 'doc-step';
        const num = document.createElement('span');
        num.className = 'doc-step-num';
        num.textContent = `${stepMatch[1]}.`;
        const txt = document.createElement('span');
        txt.textContent = stepMatch[2];
        row.appendChild(num);
        row.appendChild(txt);
        container.appendChild(row);
        continue;
      }

      if (ln.endsWith(':') && ln.length < 52) {
        const sh = document.createElement('div');
        sh.className = 'doc-subhead';
        sh.textContent = ln;
        container.appendChild(sh);
        continue;
      }

      const p = document.createElement('p');
      p.className = 'doc-para';
      p.textContent = ln;
      container.appendChild(p);
    }

    if (!container.childNodes.length) {
      const p = document.createElement('p');
      p.className = 'doc-loading';
      p.textContent = 'No text preview available.';
      container.appendChild(p);
    }
  }

  function keyGlyph(key) {
    return KEY_LABEL[key] || key;
  }

  function keySpoken(key) {
    return KEY_SPOKEN[key] || key;
  }

  function announce(message) {
    liveRegionEl.textContent = '';
    // re-trigger even if the text is identical to the last announcement
    window.requestAnimationFrame(() => {
      liveRegionEl.textContent = message;
    });
  }

  function renderPreview(item) {
    const wrap = document.createElement('div');
    wrap.className = 'preview';
    const encodedId = encodeURIComponent(item.id);
    const src = `/api/preview/${encodedId}`;
    const thumbSrc = `/api/thumbnail/${encodedId}`;
    switch (item.previewType) {
      case 'image': {
        const img = document.createElement('img');
        img.src = thumbSrc;
        img.alt = item.title;
        img.loading = 'lazy';
        img.decoding = 'async';
        img.draggable = false;
        let triedOriginal = false;
        img.addEventListener(
          'error',
          () => {
            if (!triedOriginal) {
              triedOriginal = true;
              img.src = src; // fall back to the full file if a thumbnail couldn't be made
              return;
            }
            wrap.classList.add('file-icon');
            wrap.textContent = 'preview failed\n(jpg/png/webp work everywhere; HEIC/RAW need macOS Quick Look)';
            wrap.style.fontSize = '12px';
            wrap.style.color = 'var(--sub)';
            wrap.style.whiteSpace = 'pre-line';
            wrap.style.padding = '24px';
          },
          { once: false }
        );
        wrap.appendChild(img);
        break;
      }
      case 'pdf': {
        // First-page Quick Look thumb when available; otherwise in-browser PDF.
        const img = document.createElement('img');
        img.src = thumbSrc;
        img.alt = item.title;
        img.loading = 'lazy';
        img.decoding = 'async';
        img.draggable = false;
        const badge = document.createElement('div');
        badge.className = 'preview-badge';
        badge.textContent = 'PDF';
        wrap.appendChild(badge);
        img.addEventListener(
          'error',
          () => {
            img.remove();
            const frame = document.createElement('iframe');
            frame.className = 'pdf-frame';
            frame.src = src;
            frame.title = item.title;
            wrap.appendChild(frame);
          },
          { once: true }
        );
        wrap.appendChild(img);
        break;
      }
      case 'archive': {
        const pre = document.createElement('pre');
        pre.className = 'archive-listing';
        pre.textContent = 'Listing archive…';
        wrap.appendChild(pre);
        const badge = document.createElement('div');
        badge.className = 'preview-badge';
        badge.textContent = 'ZIP';
        wrap.appendChild(badge);
        fetch(src)
          .then((r) => r.text())
          .then((text) => {
            pre.textContent = text.slice(0, 4000);
          })
          .catch(() => {
            pre.textContent = '(could not list archive)';
          });
        break;
      }
      case 'audio': {
        if (item.browserPlayable === false) {
          const ext = (item.title.split('.').pop() || '').toUpperCase();
          const badge = document.createElement('div');
          badge.className = 'preview-badge';
          badge.textContent = ext ? `AUDIO · ${ext}` : 'AUDIO';
          wrap.appendChild(badge);

          const note = document.createElement('div');
          note.className = 'video-fallback';
          note.textContent =
            "This audio format can't play in the browser. Press i → Reveal in Finder to open it in a player.";
          wrap.appendChild(note);
          break;
        }

        // Custom seek UI (native <audio controls> scrubber fights card swipe /
        // shadow-DOM hit targets and often jumps back to 0:00).
        const audio = document.createElement('audio');
        audio.preload = 'auto';
        wrap.classList.add('audio-preview');
        wrap.style.padding = '24px 16px';
        wrap.style.width = '100%';
        wrap.style.boxSizing = 'border-box';

        const status = document.createElement('div');
        status.className = 'audio-status';
        status.textContent = tr('loadingAudio');

        const timeLabel = document.createElement('div');
        timeLabel.className = 'audio-time';
        timeLabel.textContent = '0:00 / ?:??';

        const seek = document.createElement('input');
        seek.type = 'range';
        seek.min = '0';
        seek.max = '1000';
        seek.value = '0';
        seek.step = '1';
        seek.disabled = true;
        seek.setAttribute('aria-label', 'Seek');
        seek.className = 'audio-seek';

        const btnRow = document.createElement('div');
        btnRow.className = 'audio-btns';
        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.textContent = tr('play');
        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.textContent = tr('back10');
        const fwdBtn = document.createElement('button');
        fwdBtn.type = 'button';
        fwdBtn.textContent = tr('fwd10');
        for (const b of [backBtn, playBtn, fwdBtn]) btnRow.appendChild(b);

        wrap.appendChild(status);
        wrap.appendChild(timeLabel);
        wrap.appendChild(seek);
        wrap.appendChild(btnRow);
        wrap.appendChild(audio);

        // Never let card-swipe steal pointer events from the player.
        for (const evt of ['pointerdown', 'pointermove', 'pointerup', 'click', 'touchstart']) {
          wrap.addEventListener(evt, (e) => e.stopPropagation());
        }

        const fmt = (sec) => {
          if (!Number.isFinite(sec) || sec < 0) return '?:??';
          const s = Math.floor(sec);
          return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
        };

        let objectUrl = null;
        let scrubbing = false;
        const fetchCtrl = new AbortController();
        const revoke = () => {
          if (objectUrl) {
            URL.revokeObjectURL(objectUrl);
            objectUrl = null;
          }
        };
        const endScrub = () => {
          scrubbing = false;
        };
        const syncPlayLabel = () => {
          playBtn.textContent = audio.paused ? tr('play') : tr('pause');
        };
        const cleanupAudio = () => {
          fetchCtrl.abort();
          revoke();
          window.removeEventListener('pointerup', endScrub);
          obs.disconnect();
          deckCleanups.delete(cleanupAudio);
        };
        const obs = new MutationObserver(() => {
          if (!document.body.contains(wrap)) cleanupAudio();
        });
        obs.observe(document.body, { childList: true, subtree: true });
        deckCleanups.add(cleanupAudio);

        const syncLabel = () => {
          timeLabel.textContent = `${fmt(audio.currentTime)} / ${fmt(audio.duration)}`;
        };

        seek.addEventListener('pointerdown', () => {
          scrubbing = true;
        });
        seek.addEventListener('pointerup', endScrub);
        seek.addEventListener('pointercancel', endScrub);
        seek.addEventListener('change', endScrub);
        window.addEventListener('pointerup', endScrub);
        seek.addEventListener('input', () => {
          if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
          audio.currentTime = (Number(seek.value) / 1000) * audio.duration;
          syncLabel();
        });
        audio.addEventListener('timeupdate', () => {
          if (scrubbing) return;
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            seek.value = String(Math.round((audio.currentTime / audio.duration) * 1000));
          }
          syncLabel();
          syncPlayLabel();
        });
        audio.addEventListener('play', syncPlayLabel);
        audio.addEventListener('pause', syncPlayLabel);
        audio.addEventListener('ended', syncPlayLabel);
        audio.addEventListener('loadedmetadata', () => {
          seek.disabled = !Number.isFinite(audio.duration);
          syncLabel();
        });

        playBtn.addEventListener('click', () => {
          if (audio.paused) audio.play().catch(() => {});
          else audio.pause();
        });
        backBtn.addEventListener('click', () => {
          audio.currentTime = Math.max(0, audio.currentTime - 10);
        });
        fwdBtn.addEventListener('click', () => {
          if (Number.isFinite(audio.duration)) {
            audio.currentTime = Math.min(audio.duration, audio.currentTime + 10);
          }
        });

        fetch(src, { signal: fetchCtrl.signal })
          .then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.arrayBuffer().then((buf) => {
              const type = r.headers.get('content-type') || 'audio/mpeg';
              return new Blob([buf], { type });
            });
          })
          .then((blob) => {
            if (!document.body.contains(wrap)) return;
            revoke();
            objectUrl = URL.createObjectURL(blob);
            audio.src = objectUrl;
            status.remove();
            return audio.play().catch(() => {});
          })
          .catch((err) => {
            if (err && err.name === 'AbortError') return;
            status.textContent = `${tr('audioError')} (${err.message || err})`;
          });
        break;
      }
      case 'video': {
        if (item.browserPlayable === false) {
          // Container the browser can't decode (wmv, flv, mpg, ...). Show the
          // ffmpeg poster frame and say where to open it, instead of a Play button.
          const ext = (item.title.split('.').pop() || '').toUpperCase();
          const unplayableBadge = document.createElement('div');
          unplayableBadge.className = 'preview-badge';
          unplayableBadge.textContent = ext ? `VIDEO · ${ext}` : 'VIDEO';
          wrap.appendChild(unplayableBadge);

          const poster = document.createElement('img');
          poster.src = thumbSrc;
          poster.alt = item.title;
          poster.loading = 'lazy';
          poster.decoding = 'async';
          poster.draggable = false;
          poster.addEventListener('error', () => poster.remove(), { once: true });
          wrap.appendChild(poster);

          const note = document.createElement('div');
          note.className = 'video-unplayable';
          note.textContent =
            "This format can't play in the browser. Press i → Reveal in Finder to open it in a player.";
          wrap.appendChild(note);
          break;
        }

        // Lazy-load video: render lightweight poster + Play button first so
        // swiping past large videos never stalls on full-file buffering.
        wrap.classList.add('video-preview');

        const badge = document.createElement('div');
        badge.className = 'preview-badge';
        badge.textContent = 'VIDEO';
        wrap.appendChild(badge);

        let posterLoaded = false;
        let activated = false;

        const posterImg = document.createElement('img');
        posterImg.src = thumbSrc;
        posterImg.alt = item.title;
        posterImg.loading = 'lazy';
        posterImg.decoding = 'async';
        posterImg.draggable = false;
        posterImg.addEventListener('load', () => {
          posterLoaded = true;
        });

        const fallback = document.createElement('div');
        fallback.className = 'video-fallback';
        fallback.textContent = 'Video — click Play (or press p) to load';
        fallback.hidden = true;

        posterImg.addEventListener(
          'error',
          () => {
            posterImg.remove();
            if (!activated) fallback.hidden = false;
          },
          { once: true }
        );

        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'video-play-btn';
        playBtn.title = 'Load and play video (p)';
        playBtn.setAttribute('aria-label', `Play video ${item.title} (p)`);
        playBtn.innerHTML =
          '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M8 5.14v13.72a1 1 0 0 0 1.53.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86A1 1 0 0 0 8 5.14Z"/></svg><span>Play</span>';

        const statusBadge = document.createElement('div');
        statusBadge.className = 'video-loading';
        statusBadge.hidden = true;

        function activateVideo() {
          if (activated) return;
          activated = true;
          playBtn.remove();
          fallback.remove();
          posterImg.remove();
          wrap.classList.add('video-active');

          statusBadge.textContent = 'Loading video…';
          statusBadge.hidden = false;

          const video = document.createElement('video');
          video.controls = true;
          video.loop = true;
          video.playsInline = true;
          video.preload = 'auto';
          if (posterLoaded) video.poster = thumbSrc;

          const hideLoading = () => {
            statusBadge.hidden = true;
          };
          video.addEventListener('canplay', hideLoading, { once: true });
          video.addEventListener('playing', hideLoading);
          video.addEventListener('waiting', () => {
            if (!document.body.contains(video)) return;
            statusBadge.textContent = 'Buffering…';
            statusBadge.hidden = false;
          });
          video.addEventListener(
            'error',
            () => {
              video.remove();
              statusBadge.hidden = true;
              const errEl = document.createElement('div');
              errEl.className = 'video-error';
              errEl.textContent = "Can't play this video in browser — press i to Reveal in Finder";
              wrap.appendChild(errEl);
            },
            { once: true }
          );

          video.src = src;
          wrap.appendChild(video);

          const playPromise = video.play();
          if (playPromise && typeof playPromise.catch === 'function') {
            playPromise.catch(() => {
              // Browser blocked unmuted play; retry muted so playback still starts.
              if (!document.body.contains(video)) return;
              video.muted = true;
              video.play().catch(() => {});
            });
          }
        }

        playBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          activateVideo();
        });
        wrap.addEventListener('click', () => {
          if (!activated) activateVideo();
        });

        wrap.appendChild(posterImg);
        wrap.appendChild(fallback);
        wrap.appendChild(playBtn);
        wrap.appendChild(statusBadge);
        break;
      }
      case 'image-text': {
        wrap.classList.add('image-text-preview');
        const imgPane = document.createElement('div');
        imgPane.className = 'image-text-media';
        const img = document.createElement('img');
        img.src = thumbSrc;
        img.alt = item.title;
        img.loading = 'lazy';
        img.decoding = 'async';
        img.draggable = false;
        img.addEventListener('error', () => {
          imgPane.remove();
          wrap.classList.remove('image-text-preview');
        }, { once: true });
        imgPane.appendChild(img);
        wrap.appendChild(imgPane);

        const pre = document.createElement('pre');
        pre.className = 'image-text-body';
        pre.textContent = 'Loading preview...';
        wrap.appendChild(pre);
        fetch(src)
          .then((r) => r.text())
          .then((text) => {
            pre.textContent = text.slice(0, 4000);
          })
          .catch(() => {
            pre.textContent = '(preview unavailable)';
          });
        break;
      }
      case 'text': {
        const pre = document.createElement('pre');
        pre.textContent = 'Loading preview...';
        wrap.appendChild(pre);
        fetch(src)
          .then((r) => r.text())
          .then((text) => {
            pre.textContent = text.slice(0, 4000);
          })
          .catch(() => {
            pre.textContent = '(preview unavailable)';
          });
        break;
      }
      default: {
        wrap.classList.add('file-icon');
        wrap.setAttribute('aria-hidden', 'true');
        wrap.textContent = '\u{1F4C4}';
      }
    }
    return wrap;
  }

  function renderCard(item, actions, position) {
    const card = document.createElement('div');
    card.className = 'card';
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', `${position.index} of ${position.total}: ${item.title}`);

    const isSplit = item.previewType === 'image-text' || item.previewType === 'text';

    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = item.title;
    title.title = 'Click for details (or press i)';
    title.style.cursor = 'pointer';
    title.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleDetails();
    });

    let subtitleEl = null;
    if (item.subtitle) {
      subtitleEl = document.createElement('div');
      subtitleEl.className = 'subtitle';
      subtitleEl.textContent = item.subtitle;
    }

    let metaRowEl = null;
    const metaBadges = fmtMetaBadges(item.meta);
    const itemLinks = Array.isArray(item.links) ? item.links : [];
    if (metaBadges.length || itemLinks.length) {
      metaRowEl = document.createElement('div');
      metaRowEl.className = 'meta-row';
      for (const b of metaBadges) {
        const badge = document.createElement('span');
        badge.className = b.cls ? `meta-badge ${b.cls}` : 'meta-badge';
        badge.textContent = b.text;
        metaRowEl.appendChild(badge);
      }
      for (const lnk of itemLinks) {
        if (!lnk || !lnk.label || !isSafeHref(lnk.url)) continue;
        const a = document.createElement('a');
        a.className = 'meta-badge badge-link';
        a.href = lnk.url.trim();
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = lnk.label;
        for (const evt of ['pointerdown', 'pointermove', 'pointerup', 'click', 'touchstart']) {
          a.addEventListener(evt, (e) => e.stopPropagation());
        }
        metaRowEl.appendChild(a);
      }
    }

    if (isSplit) {
      card.classList.add('card-split');
      const encodedId = encodeURIComponent(item.id);
      const src = `/api/preview/${encodedId}`;
      const thumbSrc = `/api/thumbnail/${encodedId}`;

      if (item.previewType === 'image-text') {
        const media = document.createElement('div');
        media.className = 'split-media';
        const img = document.createElement('img');
        img.src = thumbSrc;
        img.alt = item.title;
        img.loading = 'eager';
        img.decoding = 'async';
        img.draggable = false;
        img.addEventListener(
          'error',
          () => {
            media.remove();
            card.classList.add('no-media');
          },
          { once: true }
        );
        media.appendChild(img);
        card.appendChild(media);
      } else {
        card.classList.add('no-media');
      }

      const content = document.createElement('div');
      content.className = 'split-content';

      const header = document.createElement('div');
      header.className = 'split-header';
      header.appendChild(title);
      if (subtitleEl) header.appendChild(subtitleEl);
      if (metaRowEl) header.appendChild(metaRowEl);
      content.appendChild(header);

      const body = document.createElement('div');
      body.className = 'split-body';
      const loading = document.createElement('div');
      loading.className = 'doc-loading';
      loading.textContent = 'Loading preview…';
      body.appendChild(loading);
      content.appendChild(body);
      card.appendChild(content);

      fetch(src)
        .then((r) => r.text())
        .then((text) => {
          renderFormattedText(body, text, item);
        })
        .catch(() => {
          body.textContent = '';
          const err = document.createElement('div');
          err.className = 'doc-loading';
          err.textContent = '(preview unavailable)';
          body.appendChild(err);
        });
    } else {
      card.appendChild(renderPreview(item));
      card.appendChild(title);
      if (subtitleEl) card.appendChild(subtitleEl);
      if (metaRowEl) card.appendChild(metaRowEl);
    }

    for (const dir of ['left', 'right']) {
      const action = actions.find((a) => a.direction === dir);
      if (!action) continue;
      const stamp = document.createElement('div');
      stamp.className = `stamp ${dir}`;
      stamp.dataset.direction = dir;
      stamp.textContent = cleanActionLabel(action.label);
      stamp.setAttribute('aria-hidden', 'true');
      card.appendChild(stamp);
    }

    // Audio/video: no card-swipe drag — it steals seek/scrub gestures.
    if (item.previewType !== 'audio' && item.previewType !== 'video') {
      attachDrag(card, actions);
    }
    return card;
  }

  function attachDrag(card, actions) {
    const leftAction = actions.find((a) => a.direction === 'left');
    const rightAction = actions.find((a) => a.direction === 'right');
    const leftStamp = card.querySelector('.stamp.left');
    const rightStamp = card.querySelector('.stamp.right');

    function onPointerDown(e) {
      if (busy) return;
      if (e.target.closest('audio, video, input, textarea, select, button, a, .archive-listing, .split-body')) return;
      dragging = { startX: e.clientX, startY: e.clientY, dx: 0 };
      card.setPointerCapture(e.pointerId);
    }

    function onPointerMove(e) {
      if (!dragging) return;
      dragging.dx = e.clientX - dragging.startX;
      const dy = (e.clientY - dragging.startY) * 0.2;
      const rotate = dragging.dx / 18;
      card.style.transform = `translate(${dragging.dx}px, ${dy}px) rotate(${rotate}deg)`;
      const ratio = Math.min(Math.abs(dragging.dx) / DRAG_THRESHOLD, 1);
      if (dragging.dx > 0 && rightStamp) rightStamp.style.opacity = String(ratio);
      if (dragging.dx < 0 && leftStamp) leftStamp.style.opacity = String(ratio);
    }

    function onPointerUp() {
      if (!dragging) return;
      const dx = dragging.dx;
      dragging = null;
      if (dx > DRAG_THRESHOLD && rightAction) {
        animateAction(rightAction);
      } else if (dx < -DRAG_THRESHOLD && leftAction) {
        animateAction(leftAction);
      } else {
        card.style.transform = '';
        if (leftStamp) leftStamp.style.opacity = '0';
        if (rightStamp) rightStamp.style.opacity = '0';
      }
    }

    card.addEventListener('pointerdown', onPointerDown);
    card.addEventListener('pointermove', onPointerMove);
    card.addEventListener('pointerup', onPointerUp);
    card.addEventListener('pointercancel', onPointerUp);
  }

  /** Show KEEP/REJECT/organize stamp + fling, then commit the action. */
  function animateAction(action) {
    if (busy || !state || !state.current) return;
    const card = deckEl.querySelector('.card');
    if (!card) {
      performAction(action.id);
      return;
    }

    const dir = action.direction === 'right' ? 1 : action.direction === 'left' ? -1 : 0;
    if (action.direction === 'left' || action.direction === 'right') {
      const stamp = card.querySelector(`.stamp.${action.direction}`);
      if (stamp) stamp.style.opacity = '1';
    } else if (action.group === 'organize') {
      let stamp = card.querySelector('.stamp.center');
      if (!stamp) {
        stamp = document.createElement('div');
        stamp.className = 'stamp center';
        stamp.setAttribute('aria-hidden', 'true');
        card.appendChild(stamp);
      }
      stamp.textContent = action.label;
      stamp.style.opacity = '1';
    }

    if (dir === 0 && action.group !== 'organize') {
      performAction(action.id);
      return;
    }

    busy = true;
    card.style.transition = 'transform 0.28s ease-out, opacity 0.28s ease-out';
    if (dir !== 0) {
      card.style.transform = `translate(${dir * 500}px, -40px) rotate(${dir * 25}deg)`;
    } else {
      card.style.transform = 'translate(0, -120px) scale(0.92)';
    }
    card.style.opacity = '0';
    setTimeout(() => {
      performAction(action.id);
    }, 220);
  }

  function triggerAction(actionId) {
    if (busy || !state) return;
    const action = (state.actions || []).find((a) => a.id === actionId);
    if (!action) return;
    if (action.direction === 'left' || action.direction === 'right' || action.group === 'organize') {
      animateAction(action);
    } else {
      performAction(actionId);
    }
  }

  function makeActionButton(action, className) {
    const btn = document.createElement('button');
    btn.className = className;
    btn.type = 'button';
    const displayLabel = cleanActionLabel(action.label);
    btn.title = action.destPath ? `${displayLabel}\n${action.destPath}` : displayLabel;
    btn.setAttribute('aria-label', `${displayLabel}, ${keySpoken(action.key)}`);
    if (action.id === 'keep' || action.direction === 'right') btn.classList.add('keep');
    if (action.isDestructive || action.direction === 'left') btn.classList.add('reject');
    if (action.id === 'skip' || action.direction === 'down') btn.classList.add('skip');

    const label = document.createElement('span');
    label.className = 'action-label';
    label.textContent = displayLabel;
    label.setAttribute('aria-hidden', 'true');

    const key = document.createElement('span');
    key.className = 'action-key';
    key.textContent = keyGlyph(action.key);
    key.setAttribute('aria-hidden', 'true');

    if (action.direction === 'left') {
      btn.appendChild(key);
      btn.appendChild(label);
    } else {
      btn.appendChild(label);
      btn.appendChild(key);
    }
    btn.addEventListener('click', () => triggerAction(action.id));
    return btn;
  }

  function hideDetailsPanel() {
    detailsSheetEl.hidden = true;
    detailsSheetEl.setAttribute('aria-hidden', 'true');
    detailsListEl.innerHTML = '';
    detailsStatusEl.textContent = '';
    detailsCopyPathBtn.hidden = true;
    detailsRevealBtn.hidden = true;
    detailsForId = null;
    detailsCache = null;
  }

  function renderDetailsFields(details) {
    detailsListEl.innerHTML = '';
    for (const field of details.fields || []) {
      const row = document.createElement('div');
      const dt = document.createElement('dt');
      dt.textContent = field.label;
      const dd = document.createElement('dd');
      if (isSafeHref(field.url)) {
        const a = document.createElement('a');
        a.className = 'details-link';
        a.href = field.url.trim();
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = field.value;
        dd.appendChild(a);
      } else {
        dd.textContent = field.value;
      }
      row.appendChild(dt);
      row.appendChild(dd);
      detailsListEl.appendChild(row);
    }
    const canReveal = (details.actions || []).some((a) => a.id === 'reveal');
    detailsRevealBtn.hidden = !canReveal;
    detailsCopyPathBtn.hidden = !details.path;
    detailsCache = details;
  }

  async function loadDetails(itemId, { force } = {}) {
    if (!itemId) return;
    if (!force && detailsForId === itemId && detailsCache) {
      renderDetailsFields(detailsCache);
      return;
    }
    detailsForId = itemId;
    detailsStatusEl.textContent = 'Loading…';
    detailsListEl.innerHTML = '';
    detailsCopyPathBtn.hidden = true;
    detailsRevealBtn.hidden = true;
    try {
      const details = await api(`/api/details/${encodeURIComponent(itemId)}`);
      if (detailsForId !== itemId) return;
      detailsStatusEl.textContent = '';
      renderDetailsFields(details);
    } catch (err) {
      if (detailsForId !== itemId) return;
      detailsStatusEl.textContent = err.message;
    }
  }

  async function showDetailsPanel() {
    if (!state || !state.current) return;
    if (state.ui && state.ui.supportsDetails === false) {
      announce('Details are not available for this adapter.');
      return;
    }
    detailsOpen = true;
    detailsDismissed = false;
    detailsSheetEl.hidden = false;
    detailsSheetEl.setAttribute('aria-hidden', 'false');
    await loadDetails(state.current.id);
    detailsCloseBtn.focus();
    announce('File details shown. Press i to hide.');
  }

  function closeDetailsPanel({ silent } = {}) {
    detailsOpen = false;
    detailsDismissed = true;
    hideDetailsPanel();
    if (!silent) announce('File details hidden.');
  }

  async function toggleDetails() {
    if (detailsOpen) closeDetailsPanel();
    else await showDetailsPanel();
  }

  function renderActionsRow(actions) {
    actionsRowEl.innerHTML = '';
    organizeRowEl.innerHTML = '';

    const primary = (actions || []).filter((a) => a.group !== 'organize');
    const organize = (actions || []).filter((a) => a.group === 'organize');

    // Natural directional order: left (Pass) -> down (Later) -> Undo -> right (Keep/Add/Save)
    const leftActions = primary.filter((a) => a.direction === 'left');
    const midActions = primary.filter((a) => a.direction !== 'left' && a.direction !== 'right');
    const rightActions = primary.filter((a) => a.direction === 'right');

    const undoBtn = document.createElement('button');
    undoBtn.type = 'button';
    undoBtn.className = 'action-btn undo';
    undoBtn.disabled = !state || !state.canUndo;
    undoBtn.setAttribute('aria-label', 'Undo, up arrow');
    const undoLabel = document.createElement('span');
    undoLabel.className = 'action-label';
    undoLabel.textContent = tr('undo');
    undoLabel.setAttribute('aria-hidden', 'true');
    const undoKey = document.createElement('span');
    undoKey.className = 'action-key';
    undoKey.textContent = '↑';
    undoKey.setAttribute('aria-hidden', 'true');
    undoBtn.appendChild(undoLabel);
    undoBtn.appendChild(undoKey);
    undoBtn.addEventListener('click', undo);

    for (const action of leftActions) {
      actionsRowEl.appendChild(makeActionButton(action, 'action-btn'));
    }
    for (const action of midActions) {
      actionsRowEl.appendChild(makeActionButton(action, 'action-btn'));
    }
    actionsRowEl.appendChild(undoBtn);
    for (const action of rightActions) {
      actionsRowEl.appendChild(makeActionButton(action, 'action-btn'));
    }

    if (organize.length) {
      organizeRowEl.hidden = false;
      for (const action of organize) {
        organizeRowEl.appendChild(makeActionButton(action, 'organize-btn'));
      }
    } else {
      organizeRowEl.hidden = true;
    }

    if (detailsLink) {
      detailsLink.disabled = !state || !state.current;
      detailsLink.hidden = Boolean(state && state.ui && state.ui.supportsDetails === false);
    }

    updateShortcutList(organize);
  }

  function updateShortcutList(organizeActions) {
    if (!shortcutListEl) return;
    shortcutListEl.querySelectorAll('[data-organize-shortcut]').forEach((el) => el.remove());
    for (const action of organizeActions || []) {
      const row = document.createElement('div');
      row.dataset.organizeShortcut = '1';
      const dt = document.createElement('dt');
      dt.textContent = action.key;
      const dd = document.createElement('dd');
      dd.textContent = `Move to ${action.label}`;
      row.appendChild(dt);
      row.appendChild(dd);
      shortcutListEl.appendChild(row);
    }
  }

  function applyUiChrome() {
    const ui = (state && state.ui) || {};
    if (ui.appTitle && appTitleEl) {
      appTitleEl.textContent = ui.appTitle;
      document.title = ui.appTitle;
    }
    const locked = Boolean(ui.locked);
    if (settingsLink) settingsLink.hidden = locked;
    if (rescanLink) rescanLink.hidden = locked;
    if (detailsLink) detailsLink.textContent = tr('details');
    if (filterInputEl) filterInputEl.placeholder = tr('filterPlaceholder');
    if (filterSubmitEl) filterSubmitEl.textContent = tr('filter');
    if (filterClearEl) filterClearEl.textContent = tr('clear');
    const detailsTitleEl = document.getElementById('detailsTitle');
    if (detailsTitleEl) detailsTitleEl.textContent = tr('detailsTitle');
    const shortcutsTitleEl = document.getElementById('shortcutsTitle');
    if (shortcutsTitleEl) shortcutsTitleEl.textContent = tr('shortcutsTitle');

    if (playlistLink) {
      playlistLink.hidden = !ui.supportsPlaylist;
      if (ui.supportsPlaylist) {
        const count = Number(ui.playlistCount) || 0;
        playlistLink.textContent = count > 0 ? `${tr('playlist')} (${count})` : tr('playlist');
      }
    }
  }

  function formatCount(n) {
    const loc = state && state.ui && state.ui.locale === 'ru' ? 'ru-RU' : 'en-US';
    return Number(n || 0).toLocaleString(loc);
  }

  function makeStatPill(label, value, variant) {
    const pill = document.createElement('span');
    pill.className = variant ? `stat-pill stat-pill--${variant}` : 'stat-pill';
    const labelEl = document.createElement('span');
    labelEl.className = 'stat-pill-label';
    labelEl.textContent = label;
    const valueEl = document.createElement('strong');
    valueEl.className = 'stat-pill-value';
    valueEl.textContent = value;
    pill.append(labelEl, valueEl);
    return pill;
  }

  function renderStats() {
    if (!state) return;
    applyUiChrome();
    const ui = (state && state.ui) || {};
    const total = Number(state.total) || 0;
    const reviewed = Number(state.reviewed) || 0;
    const left = Math.max(0, total - reviewed);
    const pct = total ? Math.round((reviewed / total) * 100) : 0;
    progressFillEl.style.width = `${pct}%`;
    progressFillEl.setAttribute('aria-valuemax', String(total));
    progressFillEl.setAttribute('aria-valuenow', String(reviewed));

    const rawSource = state.sourceLabel || '';
    if (rawSource && ui.appTitle && rawSource === ui.appTitle) {
      sourceLabelEl.textContent = ui.playlistName || '';
    } else {
      sourceLabelEl.textContent = rawSource;
    }

    statsLineEl.innerHTML = '';
    const summaryGroup = document.createElement('div');
    summaryGroup.className = 'stats-group stats-group--summary';
    summaryGroup.append(
      makeStatPill(tr('done'), `${formatCount(reviewed)} (${pct}%)`, 'done'),
      makeStatPill(tr('left'), formatCount(left), 'left'),
      makeStatPill(tr('total'), formatCount(total), 'total')
    );

    const actionsGroup = document.createElement('div');
    actionsGroup.className = 'stats-group stats-group--actions';
    const counts = state.counts || {};
    const shownIds = new Set();
    for (const action of state.actions || []) {
      if (action.role === 'organize') continue;
      shownIds.add(action.id);
      const n = Number(counts[action.id]) || 0;
      const variant = action.role === 'keep' || action.role === 'reject' || action.role === 'skip' ? action.role : '';
      actionsGroup.append(makeStatPill(action.label || action.id, formatCount(n), variant));
    }
    const labels = Object.fromEntries((state.actions || []).map((a) => [a.id, a.label]));
    for (const [id, n] of Object.entries(counts)) {
      if (shownIds.has(id) || !n) continue;
      actionsGroup.append(makeStatPill(labels[id] || id, formatCount(n), ''));
    }

    statsLineEl.append(summaryGroup);
    if (actionsGroup.childElementCount > 0) statsLineEl.append(actionsGroup);

    renderFilterBar();

    if (!(state.ui && state.ui.locked) && state.trashInfo && state.trashInfo.count > 0) {
      emptyTrashLink.hidden = false;
      emptyTrashLink.textContent = `Empty trash (${state.trashInfo.count})`;
    } else {
      emptyTrashLink.hidden = true;
    }
  }

  function renderFilterBar() {
    const ui = (state && state.ui) || {};
    filterBarEl.hidden = !ui.supportsFilter;
    if (!ui.supportsFilter) {
      if (filterChipsEl) filterChipsEl.hidden = true;
      return;
    }
    const activeFilter = (ui.filter || '').trim();
    if (document.activeElement !== filterInputEl) filterInputEl.value = activeFilter;
    const presets = ui.filterPresets || [];
    const key = JSON.stringify(presets);
    if (key !== presetsKey) {
      presetsKey = key;
      filterPresetsEl.innerHTML = '<option value="">Presets</option>';
      for (const p of presets) {
        const opt = document.createElement('option');
        opt.value = p.query;
        opt.textContent = p.label;
        filterPresetsEl.appendChild(opt);
      }
      filterPresetsEl.hidden = true;
    }
    if (filterChipsEl) {
      filterChipsEl.hidden = presets.length === 0;
      if (presets.length > 0) {
        filterChipsEl.innerHTML = '';
        const allChip = document.createElement('button');
        allChip.type = 'button';
        allChip.className = activeFilter === '' ? 'filter-chip active' : 'filter-chip';
        allChip.textContent = tr('all');
        allChip.addEventListener('click', () => applyFilter(''));
        filterChipsEl.appendChild(allChip);

        for (const p of presets) {
          const chip = document.createElement('button');
          chip.type = 'button';
          const isActive = activeFilter.toLowerCase() === String(p.query || '').trim().toLowerCase();
          chip.className = isActive ? 'filter-chip active' : 'filter-chip';
          chip.textContent = p.label;
          chip.addEventListener('click', () => applyFilter(isActive ? '' : p.query));
          filterChipsEl.appendChild(chip);
        }
      }
    }
  }

  async function applyFilter(query) {
    try {
      state = await api('/api/filter', { method: 'POST', body: JSON.stringify({ filter: query }) });
      if (cardNoteEl) cardNoteEl.value = '';
      render();
      announce(`Filter applied. ${state.total - state.reviewed} cards.`);
    } catch (err) {
      showError(err.message);
    }
  }

  function cleanupDeckMedia() {
    for (const fn of [...deckCleanups]) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
    for (const media of deckEl.querySelectorAll('video, audio')) {
      try {
        media.pause();
        media.removeAttribute('src');
        media.load();
      } catch {
        // ignore
      }
    }
  }

  function prefetchUpcomingThumbnails(upcoming) {
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
    const candidates = (upcoming || [])
      .filter((item) => item && (item.previewType === 'image' || item.previewType === 'image-text' || item.previewType === 'video' || item.previewType === 'pdf'))
      .slice(0, 3);
    if (!candidates.length) return;

    prefetchTimer = setTimeout(() => {
      prefetchTimer = null;
      if (prefetchedThumbs.size > 500) prefetchedThumbs.clear();
      for (const item of candidates) {
        if (prefetchedThumbs.has(item.id)) continue;
        prefetchedThumbs.add(item.id);
        const img = new Image();
        img.decoding = 'async';
        img.src = `/api/thumbnail/${encodeURIComponent(item.id)}`;
      }
    }, 150);
  }

  function renderDeck() {
    cleanupDeckMedia();
    deckEl.innerHTML = '';
    if (!state) return;
    if (!state.current) {
      if (prefetchTimer) {
        clearTimeout(prefetchTimer);
        prefetchTimer = null;
      }
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.appendChild(document.createTextNode(tr('allDone')(state.total)));
      const summary = document.createElement('div');
      summary.className = 'summary';
      const labels = Object.fromEntries((state.actions || []).map((a) => [a.id, a.label]));
      Object.entries(state.counts || {}).forEach(([id, n], idx) => {
        if (idx > 0) summary.appendChild(document.createTextNode(' \u00a0\u00a0 '));
        const strong = document.createElement('strong');
        strong.textContent = String(n);
        summary.appendChild(strong);
        summary.appendChild(document.createTextNode(` ${labels[id] || id}`));
      });
      empty.appendChild(summary);
      deckEl.appendChild(empty);
      if (noteRowEl) noteRowEl.hidden = true;
      renderActionsRow([]);
      closeDetailsPanel({ silent: true });
      announce(`All done. ${state.total} items reviewed.`);
      return;
    }
    const position = { index: state.reviewed + 1, total: state.total };
    const card = renderCard(state.current, state.actions, position);
    deckEl.appendChild(card);
    if (noteRowEl) {
      noteRowEl.hidden = !(state.ui && state.ui.supportsNotes);
    }
    renderActionsRow(state.actions);
    announce(`Item ${position.index} of ${position.total}: ${state.current.title}`);
    prefetchUpcomingThumbnails(state.upcoming);

    const wantDetails =
      detailsOpen || ((state.ui && state.ui.showDetailsByDefault) && !detailsDismissed);
    if (wantDetails) {
      detailsOpen = true;
      detailsSheetEl.hidden = false;
      detailsSheetEl.setAttribute('aria-hidden', 'false');
      loadDetails(state.current.id);
    } else if (!detailsOpen) {
      hideDetailsPanel();
    }
  }

  function render() {
    renderStats();
    renderDeck();
  }

  function showError(message) {
    cleanupDeckMedia();
    deckEl.textContent = '';
    const el = document.createElement('div');
    el.className = 'error-state';
    el.setAttribute('role', 'alert');
    el.textContent = message;
    deckEl.appendChild(el);
  }

  function getFocusable(container) {
    return Array.from(
      container.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
    ).filter((el) => !el.disabled && el.offsetParent !== null);
  }

  function trapFocus(e) {
    if (e.key !== 'Tab') return;
    const focusable = getFocusable(shortcutsModal);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  function openShortcuts() {
    focusBeforeModal = document.activeElement;
    shortcutsModal.hidden = false;
    shortcutsModal.setAttribute('aria-hidden', 'false');
    shortcutsModal.addEventListener('keydown', trapFocus);
    shortcutsClose.focus();
  }

  function closeShortcuts() {
    shortcutsModal.hidden = true;
    shortcutsModal.setAttribute('aria-hidden', 'true');
    shortcutsModal.removeEventListener('keydown', trapFocus);
    if (focusBeforeModal && typeof focusBeforeModal.focus === 'function') {
      focusBeforeModal.focus();
    }
    focusBeforeModal = null;
  }

  function toggleShortcuts() {
    if (shortcutsModal.hidden) openShortcuts();
    else closeShortcuts();
  }

  async function refresh() {
    try {
      state = await api('/api/queue');
      if (cardNoteEl) cardNoteEl.value = '';
      render();
    } catch (err) {
      if (String(err.message).includes('Not configured')) {
        window.location.href = 'settings.html';
        return;
      }
      showError(err.message);
    }
  }

  async function performAction(actionId) {
    if (!state || !state.current) {
      busy = false;
      return;
    }
    busy = true;
    const itemId = state.current.id;
    const note = cardNoteEl ? cardNoteEl.value.trim() : '';
    try {
      const payload = note ? { itemId, actionId, note } : { itemId, actionId };
      state = await api('/api/action', { method: 'POST', body: JSON.stringify(payload) });
      if (cardNoteEl) cardNoteEl.value = '';
      render();
    } catch (err) {
      showError(err.message);
      setTimeout(refresh, 800);
    } finally {
      busy = false;
    }
  }

  async function undo() {
    if (busy) return;
    busy = true;
    try {
      state = await api('/api/undo', { method: 'POST' });
      if (cardNoteEl) cardNoteEl.value = state.restoredNote || '';
      render();
    } catch (err) {
      showError(err.message);
    } finally {
      busy = false;
    }
  }

  rescanLink.addEventListener('click', async () => {
    try {
      state = await api('/api/rescan', { method: 'POST' });
      if (cardNoteEl) cardNoteEl.value = '';
      render();
    } catch (err) {
      showError(err.message);
    }
  });

  emptyTrashLink.addEventListener('click', async () => {
    const count = state && state.trashInfo ? state.trashInfo.count : 0;
    const ok = window.confirm(
      `Permanently delete ${count} item(s) from trash? This cannot be undone.`
    );
    if (!ok) return;
    try {
      state = await api('/api/empty-trash', { method: 'POST' });
      if (cardNoteEl) cardNoteEl.value = '';
      render();
      announce('Trash emptied.');
    } catch (err) {
      showError(err.message);
    }
  });

  filterBarEl.addEventListener('submit', (e) => {
    e.preventDefault();
    filterInputEl.blur();
    applyFilter(filterInputEl.value.trim());
  });
  filterPresetsEl.addEventListener('change', () => {
    if (!filterPresetsEl.value && filterPresetsEl.selectedIndex === 0) return;
    filterInputEl.value = filterPresetsEl.value;
    filterPresetsEl.selectedIndex = 0;
    filterPresetsEl.blur();
    applyFilter(filterInputEl.value.trim());
  });
  filterClearEl.addEventListener('click', () => {
    filterInputEl.value = '';
    applyFilter('');
  });

  if (cardNoteEl) {
    cardNoteEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        const rightAction = state && (state.actions || []).find((a) => a.direction === 'right');
        cardNoteEl.blur();
        if (rightAction) triggerAction(rightAction.id);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        cardNoteEl.blur();
      }
    });
  }

  shortcutsLink.addEventListener('click', () => {
    toggleShortcuts();
  });
  shortcutsClose.addEventListener('click', closeShortcuts);
  shortcutsModal.addEventListener('click', (e) => {
    if (e.target === shortcutsModal) closeShortcuts();
  });

  function pauseDeckAudio() {
    for (const media of deckEl.querySelectorAll('audio, video')) {
      try {
        media.pause();
      } catch {
        // ignore
      }
    }
  }

  function renderPlaylistRows() {
    if (!playlistListEl) return;
    playlistListEl.innerHTML = '';
    if (!playlistTracks.length) {
      if (playlistPlayerEl) playlistPlayerEl.hidden = true;
      if (playlistStatusEl) playlistStatusEl.textContent = tr('playlistEmpty');
      return;
    }
    if (playlistPlayerEl) playlistPlayerEl.hidden = false;
    if (playlistStatusEl) playlistStatusEl.textContent = '';
    playlistTracks.forEach((track, idx) => {
      const li = document.createElement('li');
      li.className = idx === playlistPlayingIdx ? 'playlist-row playing' : 'playlist-row';

      const playRowBtn = document.createElement('button');
      playRowBtn.type = 'button';
      playRowBtn.className = 'playlist-track-btn';
      const titleSpan = document.createElement('span');
      titleSpan.className = 'playlist-track-title';
      titleSpan.textContent = `${idx + 1}. ${track.title}`;
      const subSpan = document.createElement('span');
      subSpan.className = 'playlist-track-sub';
      subSpan.textContent = [track.artist, track.album, track.year].filter(Boolean).join(' · ');
      playRowBtn.appendChild(titleSpan);
      if (subSpan.textContent) playRowBtn.appendChild(subSpan);
      playRowBtn.addEventListener('click', () => playPlaylistIndex(idx));
      li.appendChild(playRowBtn);

      if (track.duration) {
        const durSpan = document.createElement('span');
        durSpan.className = 'playlist-track-dur';
        durSpan.textContent = track.duration;
        li.appendChild(durSpan);
      }

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'playlist-remove';
      rmBtn.title = tr('removeTrack');
      rmBtn.setAttribute('aria-label', `${tr('removeTrack')}: ${track.title}`);
      rmBtn.textContent = '✕';
      rmBtn.addEventListener('click', () => removePlaylistTrack(track.id));
      li.appendChild(rmBtn);

      playlistListEl.appendChild(li);
    });
  }

  function playPlaylistIndex(idx) {
    if (!playlistTracks.length || !playlistAudioEl) return;
    if (idx < 0 || idx >= playlistTracks.length) return;
    playlistPlayingIdx = idx;
    const track = playlistTracks[idx];
    if (playlistNowEl) {
      playlistNowEl.textContent = [track.artist, track.title].filter(Boolean).join(' — ');
    }
    playlistAudioEl.src = `/api/preview/${encodeURIComponent(track.id)}`;
    playlistAudioEl.play().catch(() => {});
    renderPlaylistRows();
  }

  async function removePlaylistTrack(trackId) {
    try {
      const data = await api(`/api/playlist/${encodeURIComponent(trackId)}`, { method: 'DELETE' });
      const wasPlaying = playlistTracks[playlistPlayingIdx];
      playlistTracks = data.tracks || [];
      if (playlistModalTitleEl) {
        playlistModalTitleEl.textContent = `${data.name || tr('playlist')} (${playlistTracks.length})`;
      }
      if (state && state.ui) {
        state.ui.playlistCount = playlistTracks.length;
        applyUiChrome();
      }
      if (wasPlaying && wasPlaying.id === trackId) {
        playlistPlayingIdx = -1;
        if (playlistAudioEl) {
          playlistAudioEl.pause();
          playlistAudioEl.removeAttribute('src');
        }
        if (playlistNowEl) playlistNowEl.textContent = '';
      } else if (wasPlaying) {
        playlistPlayingIdx = playlistTracks.findIndex((t) => t.id === wasPlaying.id);
      }
      renderPlaylistRows();
    } catch (err) {
      if (playlistStatusEl) playlistStatusEl.textContent = err.message;
    }
  }

  async function openPlaylistModal() {
    if (!playlistModal) return;
    pauseDeckAudio();
    playlistModal.hidden = false;
    playlistModal.setAttribute('aria-hidden', 'false');
    if (playlistPlayAllBtn) playlistPlayAllBtn.textContent = tr('playAll');
    if (playlistStatusEl) playlistStatusEl.textContent = tr('playlistLoading');
    if (playlistListEl) playlistListEl.innerHTML = '';
    try {
      const data = await api('/api/playlist');
      playlistTracks = data.tracks || [];
      if (playlistModalTitleEl) {
        playlistModalTitleEl.textContent = `${data.name || tr('playlist')} (${playlistTracks.length})`;
      }
      if (playlistNavidromeLink) {
        if (isSafeHref(data.navidromeUrl)) {
          playlistNavidromeLink.href = data.navidromeUrl;
          playlistNavidromeLink.textContent = tr('openNavidrome');
          playlistNavidromeLink.hidden = false;
        } else {
          playlistNavidromeLink.hidden = true;
        }
      }
      if (state && state.ui) {
        state.ui.playlistCount = playlistTracks.length;
        applyUiChrome();
      }
      renderPlaylistRows();
    } catch (err) {
      if (playlistStatusEl) playlistStatusEl.textContent = err.message;
    }
  }

  function closePlaylistModal() {
    if (!playlistModal) return;
    playlistModal.hidden = true;
    playlistModal.setAttribute('aria-hidden', 'true');
    if (playlistAudioEl) {
      playlistAudioEl.pause();
    }
  }

  if (playlistLink) playlistLink.addEventListener('click', openPlaylistModal);
  if (playlistCloseBtn) playlistCloseBtn.addEventListener('click', closePlaylistModal);
  if (playlistModal) {
    playlistModal.addEventListener('click', (e) => {
      if (e.target === playlistModal) closePlaylistModal();
    });
  }
  if (playlistPlayAllBtn) {
    playlistPlayAllBtn.addEventListener('click', () => {
      if (!playlistTracks.length) return;
      playPlaylistIndex(playlistPlayingIdx >= 0 ? playlistPlayingIdx : 0);
    });
  }
  if (playlistPrevBtn) {
    playlistPrevBtn.addEventListener('click', () => {
      if (!playlistTracks.length) return;
      const nextIdx = playlistPlayingIdx > 0 ? playlistPlayingIdx - 1 : playlistTracks.length - 1;
      playPlaylistIndex(nextIdx);
    });
  }
  if (playlistNextBtn) {
    playlistNextBtn.addEventListener('click', () => {
      if (!playlistTracks.length) return;
      const nextIdx = playlistPlayingIdx + 1 < playlistTracks.length ? playlistPlayingIdx + 1 : 0;
      playPlaylistIndex(nextIdx);
    });
  }
  if (playlistAudioEl) {
    playlistAudioEl.addEventListener('ended', () => {
      if (playlistPlayingIdx >= 0 && playlistPlayingIdx + 1 < playlistTracks.length) {
        playPlaylistIndex(playlistPlayingIdx + 1);
      }
    });
  }

  detailsCloseBtn.addEventListener('click', () => closeDetailsPanel());
  detailsBackdrop.addEventListener('click', () => closeDetailsPanel());
  if (detailsLink) {
    detailsLink.addEventListener('click', () => toggleDetails());
  }
  detailsCopyPathBtn.addEventListener('click', async () => {
    if (!detailsCache || !detailsCache.path) return;
    try {
      await navigator.clipboard.writeText(detailsCache.path);
      detailsStatusEl.textContent = 'Path copied.';
      announce('Path copied to clipboard.');
    } catch (err) {
      detailsStatusEl.textContent = err.message || 'Could not copy path.';
    }
  });
  detailsRevealBtn.addEventListener('click', async () => {
    if (!state || !state.current) return;
    try {
      await api(`/api/reveal/${encodeURIComponent(state.current.id)}`, { method: 'POST' });
      detailsStatusEl.textContent = 'Revealed in Finder.';
    } catch (err) {
      detailsStatusEl.textContent = err.message;
    }
  });

  document.addEventListener('keydown', (e) => {
    // Typing in the filter box (or any field) must not trigger card actions.
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    // Shift+? (Shift+/ on most keyboards) toggles shortcuts help
    if (e.key === '?' || (e.shiftKey && e.key === '/')) {
      e.preventDefault();
      toggleShortcuts();
      return;
    }
    if (e.key === 'Escape' && playlistModal && !playlistModal.hidden) {
      e.preventDefault();
      closePlaylistModal();
      return;
    }
    if (e.key === 'Escape' && !shortcutsModal.hidden) {
      e.preventDefault();
      closeShortcuts();
      return;
    }
    if (e.key === 'Escape' && detailsOpen) {
      e.preventDefault();
      closeDetailsPanel();
      return;
    }
    if (!shortcutsModal.hidden) return;
    if (playlistModal && !playlistModal.hidden) return;
    if (!state) return;

    if (e.key === 'ArrowUp' || ((e.key === 'z' || e.key === 'Z') && (e.metaKey || e.ctrlKey))) {
      e.preventDefault();
      undo();
      return;
    }

    if ((e.key === 'i' || e.key === 'I') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      toggleDetails();
      return;
    }

    if (!state.current || busy) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    // Space is an alias for Skip even if Skip's declared key is ↓.
    if (e.key === ' ') {
      e.preventDefault();
      triggerAction('skip');
      return;
    }

    const action = (state.actions || []).find((a) => a.key === e.key);
    if (action) {
      e.preventDefault();
      triggerAction(action.id);
      return;
    }

    if ((e.key === 'p' || e.key === 'P') && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const playBtn = deckEl.querySelector('.video-play-btn');
      if (playBtn) {
        e.preventDefault();
        playBtn.click();
        return;
      }
      const video = deckEl.querySelector('video');
      if (video) {
        e.preventDefault();
        if (video.paused) video.play().catch(() => {});
        else video.pause();
      }
    }
  });

  refresh();
})();
