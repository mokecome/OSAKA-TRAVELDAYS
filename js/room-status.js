// 「房間狀態」: month calendars with booked nights from the iCal cache. Visitor
// picks check-in / check-out on a free range, sets guests, then sends the request
// to the official LINE (prefilled message) or by email (POST /api/room-inquiries).
//
// Page hooks:
//   monthly.html  RoomStatus.open()                      all monthly rooms (GET /api/monthly/availability)
//   room pages    RoomStatus.open({ roomId, checkin? })  one room (GET /api/room-status/:id)
//   both          RoomStatus.setLang(lang)
// The pure date helpers are also exported for Node tests (module.exports).
(function (root) {
  'use strict';

  var LINE_ID = '@fgk8695x';
  var LINE_ADD_FRIEND = 'https://lin.ee/pGrA7Ej';
  var MONTHS_AHEAD = 5;      // this month + 5

  // ---------- pure date helpers (YYYY-MM-DD strings, local calendar) ----------
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function ymd(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parse(s) { var p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  function addDays(s, n) { var d = parse(s); d.setDate(d.getDate() + n); return ymd(d); }
  function nightsBetween(a, b) { return Math.round((parse(b) - parse(a)) / 86400000); }
  // A night is free when it is today or later and not booked
  function isFreeNight(day, blocked, today) { return day >= today && !blocked.has(day); }
  // [ci, co) must be today-or-later, co after ci, and every night free
  function isValidRange(ci, co, blocked, today) {
    if (!(ci < co) || ci < today) return false;
    for (var d = ci; d < co; d = addDays(d, 1)) if (blocked.has(d)) return false;
    return true;
  }
  // Selection state machine. sel = {ci, co} (co may be null). Returns
  // {sel, error} where error is 'conflict' when a checkout crossed a booked night.
  function pickDay(sel, day, blocked, today) {
    var hasStart = sel && sel.ci && !sel.co;
    if (hasStart && day > sel.ci) {
      if (isValidRange(sel.ci, day, blocked, today)) return { sel: { ci: sel.ci, co: day }, error: null };
      if (isFreeNight(day, blocked, today)) return { sel: { ci: day, co: null }, error: 'conflict' };
      return { sel: sel, error: 'conflict' };
    }
    if (isFreeNight(day, blocked, today)) return { sel: { ci: day, co: null }, error: null };
    return { sel: sel, error: null };
  }
  // Booked cells are not selectable, except the first booked day after a chosen
  // check-in: guests can check out that morning.
  function isCheckoutOnly(day, sel, blocked, today) {
    return !!(sel && sel.ci && !sel.co && day > sel.ci && blocked.has(day) && isValidRange(sel.ci, day, blocked, today));
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ymd: ymd, addDays: addDays, nightsBetween: nightsBetween, isValidRange: isValidRange, pickDay: pickDay, isCheckoutOnly: isCheckoutOnly };
  }
  if (typeof document === 'undefined') return;

  // ---------- strings ----------
  var S = {
    'zh-TW': {
      title: '房間狀態', sub: '看看哪幾天還空著',
      banner: '挑好日期，一鍵用 LINE 問我們', bannerSub: '先點入住日，再點退房日',
      lgFree: '可選', lgBooked: '已訂', lgPast: '已過', lgSel: '已選',
      updated: '約 {n} 分鐘前更新', updatedNow: '剛剛更新',
      perMonth: ' / 月', noCal: '此房間未連動行事曆，可選日期僅供參考，檔期以官方 LINE 確認為準。',
      empty: '目前暫無月租房源，歡迎 LINE 洽詢。', loading: '載入中…', loadErr: '讀取失敗，請稍後再試。',
      pickCheckout: '請選擇退房日', conflict: '這段日期中間有已訂日期，請重新選擇。',
      checkoutOk: '可退房',
      selected: '已選', nights: '{n} 晚', next: '下一步', back: '上一步', close: '關閉',
      resTitle: '確認你的入住需求', room: '房間', dates: '日期', nightsL: '晚數', guests: '人數', guestsN: '{n} 人',
      lineBtn: '傳送到官方 LINE',
      howMobileT: '📱 手機版操作', howMobile: '使用手機開啟本頁面，點擊聯絡按鈕後，系統將自動開啟 LINE 官方帳號，並預先填入詢問訊息。確認內容後，按下「傳送」即可完成聯絡。',
      howPcT: '💻 電腦版操作', howPc: '使用電腦開啟本頁面，請先點擊「複製訊息」，再加入旅行日 LINE 官方好友，將複製的訊息貼上對話視窗，按下「傳送」即可。',
      howFoot: '※ 手機版支援自動開啟 LINE 並帶入訊息；電腦版請依照上述步驟手動複製及傳送。',
      copy: '複製訊息', copied: '已複製！', addFriend: '加官方 LINE 好友', msgLabel: '訊息內容',
      emailToggle: '改用 Email 詢問', emailName: '姓名', emailEmail: 'Email', emailContact: '其他聯絡方式（LINE ID／電話，選填）',
      emailNote: '備註（選填）', emailSend: '送出 Email 詢問', sending: '送出中…',
      errName: '請填寫姓名。', errEmail: '請輸入正確的 Email。', errTaken: '這段日期剛剛被訂走了，請重新選擇日期。',
      errSend: '送出失敗，請稍後再試，或改用 LINE 詢問。',
      okTitle: '已收到你的詢問！', okText: '我們會盡快以 Email 回覆檔期與報價，謝謝。',
      msgHead: '【旅行日・空房詢問】', msgFoot: '（來自網站房間狀態）',
      wd: ['日', '一', '二', '三', '四', '五', '六'], month: '{y}年{m}月'
    },
    'ja': {
      title: '空室状況', sub: '空いている日をチェック',
      banner: '日程を選んで、LINE でかんたんお問い合わせ', bannerSub: 'チェックイン日 → チェックアウト日の順にタップ',
      lgFree: '選択可', lgBooked: '予約済', lgPast: '過去', lgSel: '選択中',
      updated: '約 {n} 分前に更新', updatedNow: 'たった今更新',
      perMonth: ' / 月', noCal: 'この部屋はカレンダー未連携のため、空室は目安です。最終確認は公式 LINE にて行います。',
      empty: '現在マンスリー物件はありません。LINE でお気軽にお問い合わせください。', loading: '読み込み中…', loadErr: '読み込みに失敗しました。時間をおいて再度お試しください。',
      pickCheckout: 'チェックアウト日を選択してください', conflict: '期間内に予約済みの日があります。日付を選び直してください。',
      checkoutOk: '退室可',
      selected: '選択中', nights: '{n} 泊', next: '次へ', back: '戻る', close: '閉じる',
      resTitle: 'ご希望内容の確認', room: '部屋', dates: '日程', nightsL: '泊数', guests: '人数', guestsN: '{n} 名',
      lineBtn: '公式 LINE に送信',
      howMobileT: '📱 スマートフォンの場合', howMobile: 'スマートフォンでこのページを開き、上のボタンを押すと旅行日の LINE 公式アカウントが自動で開き、お問い合わせ内容が入力された状態になります。内容をご確認のうえ「送信」を押せば完了です。',
      howPcT: '💻 パソコンの場合', howPc: 'パソコンでご覧の場合は、まず「メッセージをコピー」を押し、旅行日の LINE 公式アカウントを友だち追加してください。トーク画面にコピーした内容を貼り付けて「送信」を押せば完了です。',
      howFoot: '※ LINE の自動起動とメッセージの自動入力はスマートフォンのみ対応しています。パソコンでは上記の手順でコピーして送信してください。',
      copy: 'メッセージをコピー', copied: 'コピーしました！', addFriend: '公式 LINE を友だち追加', msgLabel: 'メッセージ内容',
      emailToggle: 'メールで問い合わせる', emailName: 'お名前', emailEmail: 'メールアドレス', emailContact: 'その他の連絡先（LINE ID／電話・任意）',
      emailNote: '備考（任意）', emailSend: 'メールで送信', sending: '送信中…',
      errName: 'お名前を入力してください。', errEmail: '正しいメールアドレスを入力してください。', errTaken: 'この日程は先ほど予約が入りました。日付を選び直してください。',
      errSend: '送信に失敗しました。時間をおいて再度お試しいただくか、LINE でお問い合わせください。',
      okTitle: 'お問い合わせを受け付けました！', okText: '空室と料金をメールにて折り返しご連絡いたします。',
      msgHead: '【旅行日・空室のお問い合わせ】', msgFoot: '（ウェブサイトの空室状況より）',
      wd: ['日', '月', '火', '水', '木', '金', '土'], month: '{y}年{m}月'
    },
    'en': {
      title: 'Room Availability', sub: 'See which days are still free',
      banner: 'Pick your dates and ask us on LINE in one tap', bannerSub: 'Tap your check-in day, then your check-out day',
      lgFree: 'Available', lgBooked: 'Booked', lgPast: 'Past', lgSel: 'Selected',
      updated: 'Updated about {n} min ago', updatedNow: 'Just updated',
      perMonth: ' / month', noCal: 'This room has no synced calendar — dates are a guide only; we confirm availability on LINE.',
      empty: 'No monthly stays available right now — contact us on LINE.', loading: 'Loading…', loadErr: 'Could not load. Please try again later.',
      pickCheckout: 'Now choose your check-out day', conflict: 'Some nights in that range are booked. Please choose again.',
      checkoutOk: 'Check-out',
      selected: 'Selected', nights: '{n} nights', next: 'Next', back: 'Back', close: 'Close',
      resTitle: 'Check your stay details', room: 'Room', dates: 'Dates', nightsL: 'Nights', guests: 'Guests', guestsN: '{n}',
      lineBtn: 'Send to official LINE',
      howMobileT: '📱 On your phone', howMobile: 'Open this page on your phone and tap the button above: our official LINE account opens automatically with your inquiry already filled in. Check it, then tap "Send" and you are done.',
      howPcT: '💻 On a computer', howPc: 'Click "Copy message" first, then add Travel Days on LINE as a friend, paste the message into the chat and tap "Send".',
      howFoot: '※ Opening LINE with the message filled in only works on phones; on a computer please copy and send the message as described above.',
      copy: 'Copy message', copied: 'Copied!', addFriend: 'Add official LINE', msgLabel: 'Message',
      emailToggle: 'Ask by email instead', emailName: 'Name', emailEmail: 'Email', emailContact: 'Other contact (LINE ID / phone, optional)',
      emailNote: 'Notes (optional)', emailSend: 'Send email inquiry', sending: 'Sending…',
      errName: 'Please enter your name.', errEmail: 'Please enter a valid email address.', errTaken: 'Those dates were just booked. Please pick other dates.',
      errSend: 'Sending failed. Please try again later or ask us on LINE.',
      okTitle: 'We have received your inquiry!', okText: 'We will reply by email with availability and price soon.',
      msgHead: '[Travel Days · availability inquiry]', msgFoot: '(sent from the website)',
      wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], month: '{m}/{y}'
    }
  };

  // ---------- state ----------
  var lang = 'zh-TW';
  var MONTHLY_SRC = '/api/monthly/availability';
  var src = null;         // API url of the current view: MONTHLY_SRC or /api/room-status/<id>
  var cache = {};         // src -> API response, so the two modes don't overwrite each other
  var loadFailed = false; // "loading" = no cache[src] yet and not failed
  var pendingCheckin = null;
  var monthOffset = 0;
  var roomId = null, sel = null; // selection
  var view = 'calendar';  // calendar | result | done
  var guests = 2, emailOpen = false, hint = '';
  var modal = null;

  function T(key, vars) {
    var s = (S[lang] || S['zh-TW'])[key];
    if (vars) for (var k in vars) s = s.split('{' + k + '}').join(vars[k]);
    return s;
  }
  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function loc(v) {
    if (v && typeof v === 'string' && v.charAt(0) === '{') { try { v = JSON.parse(v); } catch (e) {} }
    if (v && typeof v === 'object') return v[lang] || v['zh-TW'] || v.en || '';
    return v || '';
  }
  function money(n) { return Number(n || 0).toLocaleString('en-US'); }
  function todayStr() { return ymd(new Date()); }
  function track(name, extra) {
    if (!root.gtag) return;
    var p = { room_id: roomId || '', nights: sel && sel.co ? nightsBetween(sel.ci, sel.co) : 0 };
    for (var k in extra || {}) p[k] = extra[k];
    root.gtag('event', name, p);
  }
  function cur() { return cache[src] || null; }
  function isSingle() { return src !== MONTHLY_SRC; } // one-room mode (room pages)
  function room() { var d = cur(); return d && d.rooms.filter(function (r) { return r.id === roomId; })[0]; }
  function blockedOf(r) { if (!r._set) r._set = new Set(r.blocked || []); return r._set; }

  function fmtDate(s, withYear) {
    var d = parse(s), w = S[lang].wd[d.getDay()];
    var y = d.getFullYear(), m = d.getMonth() + 1, day = d.getDate();
    if (lang === 'en') {
      var mn = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1];
      return w + ', ' + mn + ' ' + day + (withYear ? ', ' + y : '');
    }
    var core = (withYear ? y + '/' : '') + m + '/' + day;
    return lang === 'ja' ? core + '(' + w + ')' : core + '（' + w + '）';
  }
  function fmtRange() {
    var withYear = parse(sel.co).getFullYear() !== new Date().getFullYear() || parse(sel.ci).getFullYear() !== new Date().getFullYear();
    return fmtDate(sel.ci, withYear) + ' → ' + fmtDate(sel.co, withYear);
  }

  // ---------- data ----------
  // Keeps showing what is cached while it refreshes
  function load() {
    var url = src;
    loadFailed = false;
    render();
    fetch(url)
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (d) {
        cache[url] = d;
        if (url !== src) return; // switched mode meanwhile
        applyPendingCheckin(); render();
      })
      .catch(function () { if (url === src && !cur()) { loadFailed = true; render(); } });
  }

  // Room pages can open the modal from a day clicked on their own calendar
  function applyPendingCheckin() {
    var d0 = cur();
    if (!pendingCheckin || !d0 || !d0.rooms.length) return;
    var r = d0.rooms[0], day = pendingCheckin;
    pendingCheckin = null;
    roomId = r.id;
    sel = pickDay(null, day, blockedOf(r), todayStr()).sel;
    var now = new Date(), d = parse(day);
    monthOffset = Math.max(0, Math.min(MONTHS_AHEAD, (d.getFullYear() - now.getFullYear()) * 12 + d.getMonth() - now.getMonth()));
  }

  // ---------- render ----------
  function ensureModal() {
    if (modal) return;
    modal = document.createElement('div');
    modal.className = 'rs-modal';
    modal.hidden = true;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = '<div class="rs-panel"></div>';
    modal.addEventListener('click', onClick);
    modal.addEventListener('submit', onSubmit);
    document.body.appendChild(modal);
  }

  function render() {
    if (!modal || modal.hidden) return;
    // Keep anything typed in the email form across re-renders (guests stepper, language switch)
    var kept = {}, oldForm = modal.querySelector('.rs-form');
    if (oldForm) ['name', 'email', 'contact', 'note'].forEach(function (n) { kept[n] = oldForm.elements[n].value; });
    var html = '<button type="button" class="rs-close" data-act="close" aria-label="' + esc(T('close')) + '">&times;</button>';
    if (view === 'calendar') html += renderCalendar();
    else if (view === 'result') html += renderResult();
    else html += renderDone();
    modal.querySelector('.rs-panel').innerHTML = html;
    var newForm = modal.querySelector('.rs-form');
    if (newForm) for (var n in kept) newForm.elements[n].value = kept[n];
    modal.setAttribute('aria-label', T('title'));
  }

  function renderCalendar() {
    var data = cur(), single = isSingle();
    var head = single && data && data.rooms[0] ? [loc(data.rooms[0].name), T('title') + '｜' + T('sub')] : [T('title'), T('sub')];
    var h = '<div class="rs-head"><h2>' + esc(head[0]) + '</h2><p>' + esc(head[1]) + '</p></div>' +
      '<div class="rs-banner"><strong>' + esc(T('banner')) + '</strong><span>' + esc(T('bannerSub')) + '</span></div>';
    if (!data) {
      return h + '<p class="rs-msg">' + esc(T(loadFailed ? 'loadErr' : 'loading')) + '</p>';
    }
    if (!data.rooms.length) return h + '<p class="rs-msg">' + esc(T('empty')) + '</p>';

    var base = new Date(); base.setDate(1);
    var first = new Date(base.getFullYear(), base.getMonth() + monthOffset, 1);
    var y = first.getFullYear(), m = first.getMonth();
    var days = new Date(y, m + 1, 0).getDate();
    var fetched = data.rooms.map(function (r) { return r.fetchedAt || 0; }).reduce(function (a, b) { return Math.max(a, b); }, 0);
    var mins = fetched ? Math.max(0, Math.round((Date.now() - fetched) / 60000)) : null;

    h += '<div class="rs-monthbar">' +
      '<button type="button" class="rs-nav" data-act="prev"' + (monthOffset <= 0 ? ' disabled' : '') + ' aria-label="prev">&lsaquo;</button>' +
      '<span class="rs-month">' + esc(T('month', { y: y, m: m + 1 })) + '</span>' +
      '<button type="button" class="rs-nav" data-act="next"' + (monthOffset >= MONTHS_AHEAD ? ' disabled' : '') + ' aria-label="next">&rsaquo;</button></div>' +
      '<div class="rs-legend"><span><i class="rs-sw free"></i>' + esc(T('lgFree')) + '</span><span><i class="rs-sw booked"></i>' + esc(T('lgBooked')) +
      '</span><span><i class="rs-sw past"></i>' + esc(T('lgPast')) + '</span><span><i class="rs-sw sel"></i>' + esc(T('lgSel')) + '</span></div>' +
      (mins != null ? '<p class="rs-updated">' + esc(mins < 1 ? T('updatedNow') : T('updated', { n: mins })) + '</p>' : '');

    var today = todayStr();
    data.rooms.forEach(function (r) {
      var blocked = blockedOf(r);
      var mine = roomId === r.id ? sel : null;
      h += '<section class="rs-room' + (mine ? ' active' : '') + '">' +
        (single ? '' : '<div class="rs-room-head">' +
          (r.cover ? '<img src="' + esc(r.cover) + '" alt="" loading="lazy">' : '') +
          '<div><h3>' + esc(loc(r.name)) + '</h3>' +
          (r.price ? '<p class="rs-price">¥' + money(r.price) + esc(T('perMonth')) + '</p>' : '') + '</div></div>') +
        (r.noCalendar ? '<p class="rs-nocal">' + esc(T('noCal')) + '</p>' : '') +
        '<div class="rs-days">';
      for (var d = 1; d <= days; d++) {
        var day = y + '-' + pad(m + 1) + '-' + pad(d);
        var past = day < today, isBooked = blocked.has(day);
        var cls = past ? 'past' : isBooked ? 'booked' : 'free';
        var co = !past && isBooked && isCheckoutOnly(day, mine, blocked, today);
        if (co) cls = 'booked checkout';
        if (mine && (day === mine.ci || day === mine.co)) cls += ' edge';
        else if (mine && mine.co && day > mine.ci && day < mine.co) cls += ' inrange';
        var disabled = past || (isBooked && !co);
        var wd = S[lang].wd[parse(day).getDay()];
        h += '<button type="button" class="rs-day ' + cls + '" data-act="day" data-room="' + esc(r.id) + '" data-day="' + day + '"' +
          (disabled ? ' disabled' : '') + ' title="' + esc(fmtDate(day) + (isBooked ? ' · ' + T(co ? 'checkoutOk' : 'lgBooked') : '')) + '">' +
          d + '<small>' + esc(wd) + '</small></button>';
      }
      h += '</div></section>';
    });

    // Sticky selection bar
    var r0 = room();
    if (r0 && sel) {
      h += '<div class="rs-bar">';
      if (sel.co) {
        h += '<div class="rs-bar-text"><span class="rs-bar-label">' + esc(T('selected')) + '</span> <strong>' + esc(loc(r0.name)) + '</strong><br>' +
          esc(fmtRange()) + '・' + esc(T('nights', { n: nightsBetween(sel.ci, sel.co) })) + '</div>' +
          '<button type="button" class="rs-btn primary" data-act="next-step">' + esc(T('next')) + '</button>';
      } else {
        h += '<div class="rs-bar-text"><strong>' + esc(loc(r0.name)) + '</strong> ' + esc(fmtDate(sel.ci)) + ' →<br>' +
          '<span class="' + (hint === 'conflict' ? 'rs-warn' : '') + '">' + esc(hint === 'conflict' ? T('conflict') : T('pickCheckout')) + '</span></div>';
      }
      h += '</div>';
    } else if (hint === 'conflict') {
      h += '<div class="rs-bar"><span class="rs-warn">' + esc(T('conflict')) + '</span></div>';
    }
    return h;
  }

  function lineMessage() {
    var r = room(), n = nightsBetween(sel.ci, sel.co);
    return [
      T('msgHead'),
      T('room') + '：' + loc(r.name),
      T('dates') + '：' + fmtDate(sel.ci, true) + ' → ' + fmtDate(sel.co, true),
      T('nightsL') + '：' + T('nights', { n: n }),
      T('guests') + '：' + T('guestsN', { n: guests }),
      T('msgFoot') + ' ' + location.origin + location.pathname
    ].join('\n');
  }

  function renderResult() {
    var r = room(), n = nightsBetween(sel.ci, sel.co);
    var msg = lineMessage();
    var lineUrl = 'https://line.me/R/oaMessage/' + LINE_ID + '/?' + encodeURIComponent(msg);
    var row = function (k, v) { return '<div class="rs-row"><span>' + esc(k) + '</span><strong>' + v + '</strong></div>'; };
    return '<div class="rs-head"><h2>' + esc(T('resTitle')) + '</h2></div>' +
      '<div class="rs-card">' +
        row(T('room'), esc(loc(r.name))) +
        row(T('dates'), esc(fmtRange())) +
        row(T('nightsL'), esc(T('nights', { n: n }))) +
        '<div class="rs-row"><span>' + esc(T('guests')) + '</span><div class="rs-stepper">' +
          '<button type="button" data-act="guests-" aria-label="-"' + (guests <= 1 ? ' disabled' : '') + '>&minus;</button>' +
          '<strong>' + esc(T('guestsN', { n: guests })) + '</strong>' +
          '<button type="button" data-act="guests+" aria-label="+"' + (guests >= 20 ? ' disabled' : '') + '>+</button></div></div>' +
      '</div>' +
      '<a class="rs-btn line" href="' + esc(lineUrl) + '" target="_blank" rel="noopener" data-act="line">' + esc(T('lineBtn')) + '</a>' +
      '<div class="rs-howto">' +
        '<p><strong>' + esc(T('howMobileT')) + '</strong>' + esc(T('howMobile')) + '</p>' +
        '<p><strong>' + esc(T('howPcT')) + '</strong>' + esc(T('howPc')) + '</p>' +
        '<p class="rs-howto-foot">' + esc(T('howFoot')) + '</p></div>' +
      '<div class="rs-two">' +
        '<button type="button" class="rs-btn ghost" data-act="copy">' + esc(T('copy')) + '</button>' +
        '<a class="rs-btn ghost" href="' + LINE_ADD_FRIEND + '" target="_blank" rel="noopener" data-act="addfriend">' + esc(T('addFriend')) + '</a></div>' +
      '<label class="rs-label">' + esc(T('msgLabel')) + '</label>' +
      '<textarea class="rs-msgbox" readonly rows="6">' + esc(msg) + '</textarea>' +
      '<button type="button" class="rs-link" data-act="email-toggle" aria-expanded="' + emailOpen + '">' + esc(T('emailToggle')) + (emailOpen ? ' ▲' : ' ▼') + '</button>' +
      (emailOpen ? renderEmailForm() : '') +
      '<div class="rs-foot"><button type="button" class="rs-btn ghost" data-act="back">' + esc(T('back')) + '</button></div>';
  }

  function renderEmailForm() {
    return '<form class="rs-form" novalidate>' +
      '<label>' + esc(T('emailName')) + ' <span class="rs-req">*</span><input name="name" maxlength="100" autocomplete="name" required></label>' +
      '<label>' + esc(T('emailEmail')) + ' <span class="rs-req">*</span><input name="email" type="email" maxlength="200" autocomplete="email" required></label>' +
      '<label>' + esc(T('emailContact')) + '<input name="contact" maxlength="100"></label>' +
      '<label>' + esc(T('emailNote')) + '<textarea name="note" maxlength="1000" rows="3"></textarea></label>' +
      '<div class="rr-hp" aria-hidden="true"><input name="website" tabindex="-1" autocomplete="off"></div>' +
      '<p class="rs-warn rs-form-err" hidden></p>' +
      '<button type="submit" class="rs-btn primary">' + esc(T('emailSend')) + '</button></form>';
  }

  function renderDone() {
    return '<div class="rs-done"><div class="rs-check">✓</div><h2>' + esc(T('okTitle')) + '</h2><p>' + esc(T('okText')) + '</p>' +
      '<button type="button" class="rs-btn ghost" data-act="close">' + esc(T('close')) + '</button></div>';
  }

  // ---------- events ----------
  function onClick(e) {
    if (e.target === modal) return close();
    var el = e.target.closest('[data-act]');
    if (!el || el.disabled) return;
    var act = el.getAttribute('data-act');
    if (act === 'close') return close();
    if (act === 'prev') { monthOffset = Math.max(0, monthOffset - 1); return render(); }
    if (act === 'next') { monthOffset = Math.min(MONTHS_AHEAD, monthOffset + 1); return render(); }
    if (act === 'day') {
      var rid = el.getAttribute('data-room'), day = el.getAttribute('data-day');
      if (rid !== roomId) { roomId = rid; sel = null; }
      var r = room();
      if (!r) return;
      var res = pickDay(sel, day, blockedOf(r), todayStr());
      sel = res.sel; hint = res.error || '';
      return render();
    }
    if (act === 'next-step') { view = 'result'; emailOpen = false; render(); modal.scrollTop = 0; return; }
    if (act === 'back') { view = 'calendar'; render(); return; }
    if (act === 'guests-') { guests = Math.max(1, guests - 1); return render(); }
    if (act === 'guests+') { guests = Math.min(20, guests + 1); return render(); }
    if (act === 'line') { track('room_inquiry_line', { guests: guests }); return; }
    if (act === 'addfriend') { track('room_inquiry_add_friend'); return; }
    if (act === 'copy') {
      var box = modal.querySelector('.rs-msgbox');
      var done = function () { el.textContent = T('copied'); setTimeout(function () { if (el.isConnected) el.textContent = T('copy'); }, 2000); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(box.value).then(done, function () { box.select(); document.execCommand('copy'); done(); });
      else { box.select(); document.execCommand('copy'); done(); }
      track('room_inquiry_copy');
      return;
    }
    if (act === 'email-toggle') { emailOpen = !emailOpen; render(); return; }
  }

  function onSubmit(e) {
    e.preventDefault();
    var form = e.target, err = form.querySelector('.rs-form-err'), btn = form.querySelector('button[type=submit]');
    var v = function (n) { return form.elements[n].value.trim(); };
    var show = function (msg) { err.textContent = msg; err.hidden = false; };
    err.hidden = true;
    if (!v('name')) return show(T('errName'));
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v('email'))) return show(T('errEmail'));
    btn.disabled = true; btn.textContent = T('sending');
    fetch('/api/room-inquiries', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        propertyId: roomId, checkin: sel.ci, checkout: sel.co, guests: guests,
        name: v('name'), email: v('email'), contact: v('contact'), note: v('note'),
        website: form.elements.website.value, lang: lang
      })
    }).then(function (r) {
      if (r.status === 409) { show(T('errTaken')); load(); return; }
      if (!r.ok) throw new Error(r.status);
      track('room_inquiry_email', { guests: guests });
      view = 'done'; render(); modal.scrollTop = 0;
    }).catch(function () { show(T('errSend')); })
      .then(function () { if (btn.isConnected) { btn.disabled = false; btn.textContent = T('emailSend'); } });
  }

  function onKey(e) { if (e.key === 'Escape' && modal && !modal.hidden) close(); }

  function open(opts) {
    opts = opts || {};
    ensureModal();
    // Follow the page language (both pages keep it in localStorage 'lang')
    try { var l = localStorage.getItem('lang'); if (S[l]) lang = l; } catch (e) {}
    var url = opts.roomId ? '/api/room-status/' + encodeURIComponent(opts.roomId) : MONTHLY_SRC;
    var switched = url !== src;
    if (switched) { src = url; monthOffset = 0; }
    if (switched || view === 'done' || opts.checkin) { view = 'calendar'; sel = null; roomId = null; }
    hint = '';
    pendingCheckin = opts.checkin || null;
    applyPendingCheckin();
    modal.hidden = false;
    modal.scrollTop = 0;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKey);
    track('room_status_open');
    // One room must match the room page's own (30s-fresh) calendar, so always refresh it
    if (!cur() || isSingle()) load(); else render();
  }
  function close() {
    if (!modal) return;
    modal.hidden = true;
    document.body.style.overflow = '';
    document.removeEventListener('keydown', onKey);
  }
  function setLang(l) { if (S[l]) { lang = l; render(); } }

  root.RoomStatus = { open: open, close: close, setLang: setLang };
})(typeof window !== 'undefined' ? window : this);
