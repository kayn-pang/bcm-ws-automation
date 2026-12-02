import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daysBetween, addDays, isValidDate, shiftNameDates, shiftTextDates, nextRoundName, projectFromName, guessWebinar } from '../src/rounds.js';

test('day maths on plain dates', () => {
  assert.equal(daysBetween('2026-11-25', '2026-12-09'), 14);
  assert.equal(daysBetween('2026-12-09', '2026-11-25'), -14);
  assert.equal(addDays('2026-12-28', 7), '2027-01-04');
  assert.equal(addDays('2028-02-27', 2), '2028-02-29');
  assert.equal(isValidDate('2026-02-30'), false);
  assert.equal(isValidDate('2026-02-28'), true);
});

test('dates in message names move', () => {
  assert.equal(shiftNameDates('05 · 23 Nov 8pm · 還有 2 日', '2026-11-25', 14), '05 · 7 Dec 8pm · 還有 2 日');
  assert.equal(shiftNameDates('Reminder 30 Dec', '2026-12-28', 7), 'Reminder 6 Jan');
  assert.equal(shiftNameDates('No date here', '2026-11-25', 14), 'No date here');
  // far from the webinar: probably not part of this round, left alone
  assert.equal(shiftNameDates('Since 3 Jun', '2026-11-25', 14), 'Since 3 Jun');
});

test('Chinese dates in the text move, with their weekday', () => {
  // 2026-11-25 is a Wednesday; 10 days later is Saturday 5 Dec
  const r = shiftTextDates('11 月 25 日（星期三）晚上 8 點，11月26日 星期四 重溫。還有 2 日！', '2026-11-25', 10);
  assert.equal(r.text, '12 月 5 日（星期六）晚上 8 點，12月6日 星期日 重溫。還有 2 日！');
  assert.deepEqual(r.changes, [
    { from: '11 月 25 日（星期三）', to: '12 月 5 日（星期六）' },
    { from: '11月26日 星期四', to: '12月6日 星期日' },
  ]);
  assert.deepEqual(r.unsure, []);

  assert.equal(shiftTextDates('12月30日(三) 見', '2026-12-28', 7).text, '1月6日(三) 見');
  assert.equal(shiftTextDates('11月29日(天)', '2026-11-25', 7).text, '12月6日(天)', 'keeps 天 for Sunday');
  assert.equal(shiftTextDates('', '2026-11-25', 7).text, '');
});

test('dates that cannot be moved safely are listed for a person to check', () => {
  const r = shiftTextDates('十一月二十五日、25/11、今個星期三見', '2026-11-25', 10);
  assert.equal(r.text, '十一月二十五日、25/11、今個星期三見');
  assert.deepEqual(r.unsure.sort(), ['25/11', '十一月二十五日', '星期三'].sort());
  // a whole number of weeks keeps every weekday right
  assert.deepEqual(shiftTextDates('今個星期三見', '2026-11-25', 14).unsure, []);
});

test('names for the next round', () => {
  assert.equal(nextRoundName('CRW21'), 'CRW22');
  assert.equal(nextRoundName('CRW09'), 'CRW10');
  assert.equal(nextRoundName('CRW21', new Set(['CRW22'])), 'CRW23');
  assert.equal(nextRoundName('Webinar'), 'Webinar 2');
  assert.equal(projectFromName('CRW21'), 'CRW');
  assert.equal(projectFromName('感情培訓 #3'), '感情培訓');
  assert.equal(projectFromName('Webinar'), 'Webinar');
});

test('guess the webinar from the LIVE message', () => {
  const msgs = [
    { name: '09 · 7pm · 最後通知', schedule: { type: 'once', date: '2026-11-25', times: ['19:00'] } },
    { name: '10 · 7:45pm · LIVE 開始', schedule: { type: 'once', date: '2026-11-25', times: ['19:45'] } },
  ];
  assert.deepEqual(guessWebinar(msgs), { date: '2026-11-25', time: '19:45' });
  assert.equal(guessWebinar(msgs.slice(0, 1)), null);
});
