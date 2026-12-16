// /monthly 「房間狀態」: per-room month calendars for the admin's monthly rooms
// (booked nights from GET /api/monthly/availability). Visitor picks check-in /
// check-out on a free range, sets guests, then sends the request to the official
// LINE (prefilled message) or by email (POST /api/room-inquiries).
//
// Page hooks (monthly.html): RoomStatus.open(), RoomStatus.setLang(lang).
// The pure date helpers are also exported for Node tests (module.exports).
(function (root) {
  'use strict';

  var LINE_ID = '@fgk8695x';
  var LINE_ADD_FRIEND = 'https://lin.ee/pGrA7Ej';
  var MONTHS_AHEAD = 5;      // this month + 5
  var MONTHLY_MIN_NIGHTS = 28;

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
      title: '房間狀態', sub: '月租房源空房日曆｜可切換月份',
      banner: '選房間與日期，直接傳官方 LINE 詢問', bannerSub: '點空房日期選入住日，再點一次選退房日',
      lgFree: '可選', lgBooked: '已訂', lgPast: '已過', lgSel: '已選',
      updated: '約 {n} 分鐘前更新', updatedNow: '剛剛更新',
      perMonth: ' / 月', noCal: '此房間未連動行事曆，可選日期僅供參考，檔期以官方 LINE 確認為準。',
      empty: '目前暫無月租房源，歡迎 LINE 洽詢。', loading: '載入中…', loadErr: '讀取失敗，請稍後再試。',
      pickCheckout: '請選擇退房日', conflict: '這段日期中間有已訂日期，請重新選擇。',
      checkoutOk: '可退房',
      selected: '已選', nights: '{n} 晚', next: '下一步', back: '上一步', close: '關閉',
      resTitle: '你的預訂需求', room: '房間', dates: '日期', nightsL: '晚數', guests: '人數', guestsN: '{n} 人',
      quoteTitle: '參考報價',
      quoteMonthly: '月租參考 ¥{p} / 月', quoteMonthlySub: '實際金額依日期與人數，由官方 LINE 或 Email 回覆。',
      quoteShort: '短住報價由官方 LINE 回覆。', quoteShortSub: '把需求傳到官方 LINE，我們會依日期與人數回覆報價。',
      lineBtn: '傳送到官方 LINE', lineNote: '會打開官方 LINE，訊息已幫你填好，按下傳送才會送出。',
      pcNote: '用電腦的話：先「複製訊息」，再加官方 LINE 好友，把訊息貼上傳送。',
      copy: '複製訊息', copied: '已複製！', addFriend: '加官方 LINE 好友', msgLabel: '訊息內容',
      emailToggle: '改用 Email 詢問', emailName: '姓名', emailEmail: 'Email', emailContact: '其他聯絡方式（LINE ID／電話，選填）',
      emailNote: '備註（選填）', emailSend: '送出 Email 詢問', sending: '送出中…',
      errName: '請填寫姓名。', errEmail: '請輸入正確的 Email。', errTaken: '這段日期剛剛被訂走了，請重新選擇日期。',
      errSend: '送出失敗，請稍後再試，或改用 LINE 詢問。',
      okTitle: '已收到你的詢問！', okText: '我們會盡快以 Email 回覆檔期與報價，謝謝。',
      msgHead: '【房間檔期詢問】', msgFoot: '（來自網站房間狀態）',
      wd: ['日', '一', '二', '三', '四', '五', '六'], month: '{y}年{m}月'
    },
    'ja': {
      title: '空室状況', sub: 'マンスリー物件の空室カレンダー｜月の切り替え可',
      banner: '部屋と日付を選んで、公式 LINE で問い合わせ', bannerSub: '空いている日をタップしてチェックイン日、もう一度タップでチェックアウト日',
      lgFree: '選択可', lgBooked: '予約済', lgPast: '過去', lgSel: '選択中',
      updated: '約 {n} 分前に更新', updatedNow: 'たった今更新',
      perMonth: ' / 月', noCal: 'この部屋はカレンダー未連携のため、空室は目安です。最終確認は公式 LINE にて行います。',
      empty: '現在マンスリー物件はありません。LINE でお気軽にお問い合わせください。', loading: '読み込み中…', loadErr: '読み込みに失敗しました。時間をおいて再度お試しください。',
      pickCheckout: 'チェックアウト日を選択してください', conflict: '期間内に予約済みの日があります。日付を選び直してください。',
      checkoutOk: '退室可',
      selected: '選択中', nights: '{n} 泊', next: '次へ', back: '戻る', close: '閉じる',
      resTitle: 'ご希望内容', room: '部屋', dates: '日程', nightsL: '泊数', guests: '人数', guestsN: '{n} 名',
      quoteTitle: '参考料金',
      quoteMonthly: 'マンスリー参考 ¥{p} / 月', quoteMonthlySub: '実際の料金は日程・人数により、公式 LINE またはメールでご案内します。',
      quoteShort: '短期滞在の料金は公式 LINE でご案内します。', quoteShortSub: 'ご希望を公式 LINE に送っていただければ、日程と人数に合わせてお見積りします。',
      lineBtn: '公式 LINE に送信', lineNote: '公式 LINE が開き、メッセージは入力済みです。送信ボタンを押すと送られます。',
      pcNote: 'パソコンの場合：「メッセージをコピー」して公式 LINE を友だち追加し、貼り付けて送信してください。',
      copy: 'メッセージをコピー', copied: 'コピーしました！', addFriend: '公式 LINE を友だち追加', msgLabel: 'メッセージ内容',
      emailToggle: 'メールで問い合わせる', emailName: 'お名前', emailEmail: 'メールアドレス', emailContact: 'その他の連絡先（LINE ID／電話・任意）',
      emailNote: '備考（任意）', emailSend: 'メールで送信', sending: '送信中…',
      errName: 'お名前を入力してください。', errEmail: '正しいメールアドレスを入力してください。', errTaken: 'この日程は先ほど予約が入りました。日付を選び直してください。',
      errSend: '送信に失敗しました。時間をおいて再度お試しいただくか、LINE でお問い合わせください。',
      okTitle: 'お問い合わせを受け付けました！', okText: '空室と料金をメールにて折り返しご連絡いたします。',
      msgHead: '【空室状況のお問い合わせ】', msgFoot: '（ウェブサイトの空室状況より）',
      wd: ['日', '月', '火', '水', '木', '金', '土'], month: '{y}年{m}月'
    },
    'en': {
      title: 'Room Availability', sub: 'Monthly-stay calendars · switch months',
      banner: 'Pick a room and dates, then ask us on LINE', bannerSub: 'Tap a free day for check-in, then tap again for check-out',
      lgFree: 'Available', lgBooked: 'Booked', lgPast: 'Past', lgSel: 'Selected',
      updated: 'Updated about {n} min ago', updatedNow: 'Just updated',
      perMonth: ' / month', noCal: 'This room has no synced calendar — dates are a guide only; we confirm availability on LINE.',
      empty: 'No monthly stays available right now — contact us on LINE.', loading: 'Loading…', loadErr: 'Could not load. Please try again later.',
      pickCheckout: 'Now choose your check-out day', conflict: 'Some nights in that range are booked. Please choose again.',
      checkoutOk: 'Check-out',
      selected: 'Selected', nights: '{n} nights', next: 'Next', back: 'Back', close: 'Close',
      resTitle: 'Your request', room: 'Room', dates: 'Dates', nightsL: 'Nights', guests: 'Guests', guestsN: '{n}',
      quoteTitle: 'Reference price',
      quoteMonthly: 'Monthly from ¥{p} / month', quoteMonthlySub: 'We will confirm the exact price for your dates and guests on LINE or by email.',
      quoteShort: 'Short-stay prices are quoted on LINE.', quoteShortSub: 'Send your request to our official LINE and we will reply with a quote.',
      lineBtn: 'Send to official LINE', lineNote: 'Opens our official LINE with the message filled in — it is only sent when you tap send.',
      pcNote: 'On a computer: copy the message, add our official LINE as a friend, then paste and send it.',
      copy: 'Copy message', copied: 'Copied!', addFriend: 'Add official LINE', msgLabel: 'Message',
      emailToggle: 'Ask by email instead', emailName: 'Name', emailEmail: 'Email', emailContact: 'Other contact (LINE ID / phone, optional)',
      emailNote: 'Notes (optional)', emailSend: 'Send email inquiry', sending: 'Sending…',
      errName: 'Please enter your name.', errEmail: 'Please enter a valid email address.', errTaken: 'Those dates were just booked. Please pick other dates.',
      errSend: 'Sending failed. Please try again later or ask us on LINE.',
      okTitle: 'We have received your inquiry!', okText: 'We will reply by email with availability and price soon.',
      msgHead: '[Room availability inquiry]', msgFoot: '(sent from the website)',
      wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], month: '{m}/{y}'
    }
  };

  // ---------- state ----------
  var lang = 'zh-TW';
  var data = null;        // API response
  var loadState = 'idle'; // idle | loading | ok | error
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
  function room() { return data && data.rooms.filter(function (r) { return r.id === roomId; })[0]; }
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
  function load() {
    loadState = 'loading';
    render();
    fetch('/api/monthly/availability')
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (d) { data = d; loadState = 'ok'; render(); })
      .catch(function () { loadState = 'error'; render(); });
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
    var h = '<div class="rs-head"><h2>' + esc(T('title')) + '</h2><p>' + esc(T('sub')) + '</p></div>' +
      '<div class="rs-banner"><strong>' + esc(T('banner')) + '</strong><span>' + esc(T('bannerSub')) + '</span></div>';
    if (loadState !== 'ok') {
      return h + '<p class="rs-msg">' + esc(T(loadState === 'error' ? 'loadErr' : 'loading')) + '</p>';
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
        '<div class="rs-room-head">' +
          (r.cover ? '<img src="' + esc(r.cover) + '" alt="" loading="lazy">' : '') +
          '<div><h3>' + esc(loc(r.name)) + '</h3>' +
          (r.price ? '<p class="rs-price">¥' + money(r.price) + esc(T('perMonth')) + '</p>' : '') + '</div></div>' +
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
      T('msgFoot') + ' ' + location.origin + '/monthly'
    ].join('\n');
  }

  function renderResult() {
    var r = room(), n = nightsBetween(sel.ci, sel.co);
    var monthly = n >= MONTHLY_MIN_NIGHTS && r.price;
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
      '<div class="rs-quote"><p class="rs-quote-title">' + esc(T('quoteTitle')) + '</p>' +
        '<p class="rs-quote-main">' + esc(monthly ? T('quoteMonthly', { p: money(r.price) }) : T('quoteShort')) + '</p>' +
        '<p class="rs-quote-sub">' + esc(monthly ? T('quoteMonthlySub') : T('quoteShortSub')) + '</p></div>' +
      '<a class="rs-btn line" href="' + esc(lineUrl) + '" target="_blank" rel="noopener" data-act="line">' + esc(T('lineBtn')) + '</a>' +
      '<p class="rs-note">' + esc(T('lineNote')) + '</p>' +
      '<p class="rs-note">' + esc(T('pcNote')) + '</p>' +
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
      '<div class="rs-hp" aria-hidden="true"><input name="website" tabindex="-1" autocomplete="off"></div>' +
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
      var r = data.rooms.filter(function (x) { return x.id === rid; })[0];
      if (!r) return;
      if (rid !== roomId) { roomId = rid; sel = null; }
      var res = pickDay(sel, day, blockedOf(r), todayStr());
      sel = res.sel; hint = res.error || '';
      if (sel && !sel.ci) sel = null;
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
      if (r.status === 409) { data = null; show(T('errTaken')); load(); return; }
      if (!r.ok) throw new Error(r.status);
      track('room_inquiry_email', { guests: guests });
      view = 'done'; render(); modal.scrollTop = 0;
    }).catch(function () { show(T('errSend')); })
      .then(function () { if (btn.isConnected) { btn.disabled = false; btn.textContent = T('emailSend'); } });
  }

  function onKey(e) { if (e.key === 'Escape' && modal && !modal.hidden) close(); }

  function open() {
    ensureModal();
    if (view === 'done') { view = 'calendar'; sel = null; roomId = null; }
    hint = '';
    modal.hidden = false;
    modal.scrollTop = 0;
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', onKey);
    track('room_status_open');
    if (!data || loadState === 'error') load(); else render();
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
