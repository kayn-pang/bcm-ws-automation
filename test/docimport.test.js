import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDocument, htmlToBlocks } from '../src/docimport/parse.js';
import { findDate, findTime } from '../src/docimport/dates.js';
import { docExportUrl, fileNameFrom } from '../src/docimport/fetch.js';

const NOW = new Date('2026-11-18T02:00:00Z'); // Wed 18 Nov 2026, 10:00 in Hong Kong
const opts = { timezone: 'Asia/Hong_Kong', now: NOW };
const drive = (id, name) => `<a class="c8" href="https://www.google.com/url?q=https://drive.google.com/file/d/${id}/view?usp%3Ddrive_link&amp;sa=D&amp;source=editors&amp;ust=1&amp;usg=x">${name}</a>`;

// Shaped like Google Docs' "File → Download → Web page" / export?format=html output.
const EXPORT_HTML = `<html><head><meta content="text/html; charset=UTF-8" http-equiv="content-type">
<style type="text/css">ol{margin:0;padding:0}.c1{font-weight:700;font-size:20pt}.c5{text-decoration:line-through;font-weight:700}.c0{font-weight:400}.c9{text-decoration:line-through}</style></head>
<body class="c12 doc-content">
<h1 class="c4" id="h.a"><span class="c1">DEMO12 WhatsApp Broadcasts</span></h1>
<h1 class="c4" id="h.b"><span class="c1">Schedule</span></h1><p class="c3"><span class="c0">TBC</span></p>
<h1 class="c4" id="h.c"><span class="c1">20 Nov (Fri) @ 12pm</span></h1>
<ul class="c2 lst-kix_a-0 start"><li class="c3 li-bullet-0"><span class="c0">Attach image: </span><span>${drive('1TestSpecialTool000000000000000CC', 'Special Tool.jpeg')}</span></li>
<li class="c3 li-bullet-0"><span class="c0">Caption image</span></li></ul>
<a id="t.0"></a><table class="c11"><tr class="c10"><td class="c7" colspan="1" rowspan="1">
<p class="c6"><span class="c0">Welcome to the training&nbsp;🎉</span></p><p class="c6 c13"><span class="c0"></span></p>
<p class="c6"><span class="c0">Download your bonus: </span><span>${'<a href="https://www.google.com/url?q=https://drive.google.com/file/d/1TestBonusFile00000000000000000AA/view&amp;sa=D">https://drive.google.com/file/d/1TestBonusFile00000000000000000AA/view</a>'}</span></p>
<p class="c6"><span class="c0">See you on 25 Nov at 8pm!</span></p></td></tr></table>
<h1 class="c4" id="h.d"><span class="c1">24 Nov (Tue) &ndash; 1 Day Left</span></h1>
<p class="c3"><span class="c1">Message #1 @ 1pm</span></p>
<ul class="c2"><li class="c3"><span class="c0">Attach video: </span>${drive('1TestCountdownVid0000000000000DD', 'Countdown_v2.mp4')}</li></ul>
<table><tr><td><p><span>Tomorrow we go live.</span></p></td></tr></table>
<table><tr><td><p><span>P.S. Bring a notebook.</span></p></td></tr></table>
<p class="c3"><span class="c1">Message #2 @ (after the Zoom ends)</span></p>
<table><tr><td><p><span>Thanks for joining tonight!</span></p></td></tr></table>
<h1 class="c4"><span class="c1">27 Nov (Fri) @ 12pm</span></h1>
<ul><li><span>Make sure Meta Data image shows thumbnail like this:</span><span><img alt="" src="https://lh7-rt.googleusercontent.com/docsz/AD_4nXexample?key=abc" style="width: 400px"></span></li>
<li><span>(NO IMAGE - REMOVE SEO META DATA PICTURE TOO)</span></li></ul>
<table><tr><td><p><span>FAQ: everything about the replay</span></p><p><span>https://example.com/replay</span></p></td></tr></table>
<h1 class="c4"><span class="c5">30 Oct (Fri) @ 1pm (Last 2 Days)</span></h1>
<table><tr><td><p><span class="c9">Old reminder</span></p></td></tr></table>
<h1 class="c4"><span class="c1">5 Jan @ 7:45pm</span></h1>
<p><span>Happy new year! A short note with no caption box.</span></p>
</body></html>`;

test('reads a Google Docs export: dates, times, captions, Drive files and notes', () => {
  const r = parseDocument({ html: EXPORT_HTML }, opts);
  assert.equal(r.flow, 'DEMO12');
  assert.deepEqual(r.docNotes, ['TBC']);
  const by = Object.fromEntries(r.messages.map((m) => [m.name, m]));
  assert.deepEqual(Object.keys(by), [
    '01 · 20 Nov 12pm · Welcome to the training 🎉',
    '02 · 24 Nov 1pm · Tomorrow we go live.',
    '03 · 24 Nov · after the Zoom ends',
    '04 · 27 Nov 12pm · FAQ: everything about the…',
    '30 Oct 1pm · Last 2 Days',
    '05 · 5 Jan 7:45pm · Happy new year! A short no…',
  ]);

  const welcome = by['01 · 20 Nov 12pm · Welcome to the training 🎉'];
  assert.equal(welcome.date, '2026-11-20');
  assert.equal(welcome.time, '12:00');
  assert.equal(welcome.include, true);
  // paragraphs keep their line breaks, the link inside the caption stays text (not the attachment)
  assert.equal(welcome.text, 'Welcome to the training 🎉\n\nDownload your bonus: https://drive.google.com/file/d/1TestBonusFile00000000000000000AA/view\nSee you on 25 Nov at 8pm!');
  assert.deepEqual(welcome.media, { source: 'drive', driveId: '1TestSpecialTool000000000000000CC', fileName: 'Special Tool.jpeg', kind: 'image', url: undefined });

  const live = by['02 · 24 Nov 1pm · Tomorrow we go live.'];
  assert.equal(live.text, 'Tomorrow we go live.\n\nP.S. Bring a notebook.');
  assert.equal(live.media.kind, 'video');

  const after = by['03 · 24 Nov · after the Zoom ends'];
  assert.equal(after.manual, true);
  assert.equal(after.time, null);
  assert.match(after.warnings.join(), /Send now/);

  const faq = by['04 · 27 Nov 12pm · FAQ: everything about the…'];
  assert.equal(faq.media, null, 'an example screenshot is not attached');
  assert.equal(faq.linkPreview, false, '"NO IMAGE - REMOVE SEO" turns the link preview off');
  assert.ok(faq.notes.some((n) => /Make sure Meta Data/.test(n)));

  const old = by['30 Oct 1pm · Last 2 Days'];
  assert.equal(old.struck, true);
  assert.equal(old.include, false);

  const ny = by['05 · 5 Jan 7:45pm · Happy new year! A short no…'];
  assert.equal(ny.date, '2027-01-05', 'a January date late in the year is next year');
  assert.equal(ny.text, 'Happy new year! A short note with no caption box.');
});

test('reads what you copy out of a Google Doc and paste (inline styles)', () => {
  const html = `<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1">
    <h1 dir="ltr"><span style="font-size:20pt;font-weight:700;">21 Nov (Sat) @ 6pm</span></h1>
    <ul><li dir="ltr" aria-level="1"><p dir="ltr" role="presentation"><span style="font-weight:400;">Attach image: </span><a href="https://drive.google.com/file/d/1TestMockupFile0000000000000000BB/view"><span style="text-decoration:underline;">FREE-Mockup.jpg</span></a></p></li></ul>
    <div dir="ltr" align="left"><table><colgroup><col width="602"></colgroup><tbody><tr><td><p dir="ltr"><span style="font-weight:400;">Line one with </span><span style="font-weight:700;">bold</span><span style="font-weight:400;"> word</span></p><p dir="ltr"><span>Line two</span></p></td></tr></tbody></table></div>
    <h1 dir="ltr"><span style="font-weight:700;text-decoration:line-through;">22 Nov @ 1pm</span></h1>
    <div><table><tbody><tr><td><p><span>skipped</span></p></td></tr></tbody></table></div>
  </b>`;
  const r = parseDocument({ html }, opts);
  assert.equal(r.messages.length, 2);
  const [m, struck] = r.messages;
  assert.equal(m.text, 'Line one with bold word\nLine two');
  assert.equal(m.media.fileName, 'FREE-Mockup.jpg');
  assert.equal(m.date, '2026-11-21');
  assert.equal(m.time, '18:00');
  assert.equal(struck.struck, true);
});

test('a message box under a heading without a date becomes a "Send now" message', () => {
  const html = `<h1>Plan</h1><table><tr><td><p>Overview, not a message</p></td></tr></table>
    <h1>28 Nov (Sat) @ 7:30pm</h1><table><tr><td><p>We start in 30 minutes!</p></td></tr></table>
    <h1>Webinar Zoom End</h1><table><tr><td><p>Thank you for joining tonight!</p></td></tr></table>
    <ul><li>Post in all communities</li></ul>
    <h1>Links</h1><p>https://example.com</p>`;
  const r = parseDocument({ html }, opts);
  assert.equal(r.messages.length, 2);
  const end = r.messages[1];
  assert.equal(end.text, 'Thank you for joining tonight!');
  assert.equal(end.manual, true);
  assert.equal(end.date, null);
  assert.equal(end.include, true);
  assert.match(end.name, /^02 · Webinar Zoom End$/);
  assert.deepEqual(end.notes, ['Post in all communities']);
  assert.deepEqual(r.docNotes, ['Overview, not a message', 'https://example.com']);
});

test('reads a Markdown / plain text export too', () => {
  const md = [
    '# **CRW21 WhatsApp Broadcasts**',
    '# **19 Nov (Thu) @ 1pm**',
    '* Attach video:  ',
    '  [CRW21 Whatsapp.mp4](https://drive.google.com/file/d/1TestCampaignVideo000000000000EE/view?usp=drive_link)',
    '* Caption video:',
    '| 🚨 提提大家：有關培訓的重要通知  |',
    '| ----- |',
    '',
    '# **28 Nov (Sat) (Last Day)**',
    '**Message \\#2 @ 9:00pm**',
    '* **NO IMAGE**',
    '| ⚠️ 最後 3 小時 [https\\://heroladies.com/cert](https://heroladies.com/cert) |',
    '| ----- |',
  ].join('\n');
  const r = parseDocument({ text: md }, opts);
  assert.equal(r.flow, 'CRW21');
  assert.equal(r.messages.length, 2);
  assert.equal(r.messages[0].media.fileName, 'CRW21 Whatsapp.mp4');
  assert.equal(r.messages[0].media.kind, 'video');
  assert.equal(r.messages[0].past, false);
  assert.equal(r.messages[1].time, '21:00');
  assert.equal(r.messages[1].text, '⚠️ 最後 3 小時 https://heroladies.com/cert');
  assert.equal(r.messages[1].linkPreview, false);
});

test('dates and times in English and Chinese', () => {
  const cases = [
    ['19 Nov (Thu) @ 1pm', [10, 19], '13:00'],
    ['Message #3 @ 7:45pm', null, '19:45'],
    ['2026-12-01 09:30', [11, 1], '09:30'],
    ['11月25日（星期三）晚上8點', [10, 25], '20:00'],
    ['19/11 下午3點半', [10, 19], '15:30'],
    ['Nov 19, 2026 at 12 noon', [10, 19], '12:00'],
    ['26 Nov (Thu) @ 12pm (1 Day After)', [10, 26], '12:00'],
    ['28 Nov (Sat) (Last Day)', [10, 28], null],
  ];
  for (const [text, md, time] of cases) {
    const d = findDate(text);
    assert.deepEqual(d ? [d.month, d.day] : null, md, text);
    assert.equal(findTime(text, d), time, text);
  }
});

test('Google Docs links become export links; other links are refused', () => {
  assert.equal(docExportUrl('https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit?usp=sharing'),
    'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/export?format=html');
  assert.equal(docExportUrl('https://docs.google.com/document/u/1/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit'),
    'https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/export?format=html');
  assert.match(docExportUrl('https://docs.google.com/document/d/e/2PACX-1vabc/pub'), /\/pub\?embedded=true$/);
  assert.throws(() => docExportUrl('http://127.0.0.1:3001/api/state'), /Google Doc/);
  assert.throws(() => docExportUrl('https://drive.google.com/file/d/1TestCampaignVideo000000000000EE/view'), /not a Google Doc/);
  assert.throws(() => docExportUrl('not a link'), /not a link/);
  assert.equal(fileNameFrom('attachment; filename="a.jpg"; filename*=UTF-8\'\'%E6%BD%9B%E5%9C%A8.jpg'), '潛在.jpg');
  assert.equal(fileNameFrom('attachment; filename="Special Tool.jpeg"'), 'Special Tool.jpeg');
});

test('the HTML reader copes with unclosed tags and entities', () => {
  const { blocks } = htmlToBlocks('<p>One &amp; two<p>Three<ul><li>a<li>b &#x1F600;</ul><table><tr><td>x<td>y</table>');
  assert.deepEqual(blocks.map((b) => [b.type, b.text]), [['p', 'One & two'], ['p', 'Three'], ['li', 'a'], ['li', 'b 😀'], ['table', 'x\n\ny']]);
});
