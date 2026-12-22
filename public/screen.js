import { scroll } from './vendor/motion-scroll.js';

// Shows the calls that board.ts sends. Everything here is made up except that a person is calling.
const $ = (id) => document.getElementById(id);
const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const eta = (m) =>
  m === null ? 'Coming' : m === 0 ? 'Coming now' : `Coming in about ${m}\u00a0min`;

/** The two digits of a token board: seven bars each, lit or dark. */
const BARS = [
  'M4 2h16l-3 4H7z',
  'M22 4v17l-4-3V8z',
  'M22 23v17l-4-4V26z',
  'M4 42h16l-3-4H7z',
  'M2 23v17l4-4V26z',
  'M2 4v17l4-3V8z',
  'M5 22l2-2h10l2 2-2 2H7z',
];
const LIT = [
  '012345',
  '12',
  '01346',
  '01236',
  '1256',
  '02356',
  '023456',
  '012',
  '0123456',
  '012356',
];
function digits(token) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 54 44');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', token === '' ? 'none' : token);
  [0, 1].forEach((place) => {
    const lit = LIT[token.padStart(2, '0')[place]] ?? '';
    BARS.forEach((d, bar) => {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      path.setAttribute('transform', `translate(${place * 30} 0)`);
      if (token !== '' && lit.includes(bar)) path.setAttribute('class', 'lit');
      svg.append(path);
    });
  });
  return svg;
}
document.querySelectorAll('.slot').forEach((slot) => slot.append(digits('')));

const STEP = {
  phone: () => 'The call began',
  spoke: () => 'Spoke to the agent',
  interrupted: () => 'Talked over the agent, which stopped to listen',
  hindi: () => 'Switched to Hindi',
  COMING: (c) => eta(c.minutes),
  CANNOT_COME: () => "Can't come. The alert moved on.",
  NO_ANSWER: () => 'No answer given. The alert moved on.',
};

/** Newest first. `began` is on this browser's clock. */
let calls = [];
let shownId = null;
let example = null;
let timers = [];

const shown = () => example ?? calls.find((c) => c.id === shownId) ?? null;

function render() {
  const c = shown();
  const state = c === null ? 'idle' : (c.answer ?? 'talking');
  const passed = state === 'CANNOT_COME' || state === 'NO_ANSWER';

  const token = c ? String(c.token) : '';
  if ($('alert').dataset.token !== token) {
    $('alert').dataset.token = token;
    $('alert').querySelector('svg')?.remove();
    $('alert').append(digits(token));
  }
  $('clock-label').textContent = passed
    ? 'until it moved on'
    : c?.answer
      ? 'to get an answer'
      : 'since the call began';
  const chain = $('chain');
  chain.dataset.at = c === null ? 'none' : passed ? 'second' : 'first';
  chain.toggleAttribute('data-live', state === 'talking' || passed);

  const [first, tone, second, note] = {
    idle: ['Waiting for a call', '', 'Standing by', 'Your answer will show here as you speak.'],
    talking: [
      'On the phone',
      'alert',
      'Standing by',
      'The agent is asking: are you coming, and when?',
    ],
    COMING: [
      eta(c?.minutes ?? null),
      'good',
      'Not needed',
      'The ward can see that help is on the way.',
    ],
    CANNOT_COME: [
      "Can't come",
      '',
      'Being alerted now',
      'No waiting for a timer. In a real alert, the next phone rings at once.',
    ],
    NO_ANSWER: [
      'Gave no answer',
      '',
      'Being alerted now',
      'Hanging up does not make the alert go quiet. It moves to the next person.',
    ],
  }[state];
  $('first-status').textContent = first;
  $('first').dataset.tone = tone;
  $('second-status').textContent = second;
  $('second').dataset.tone = passed ? 'alert' : '';
  $('note').textContent = (example ? 'Example, not a real call. ' : '') + note;

  $('log').hidden = c === null;
  // Several sentences in a row are one line.
  const steps = (c?.steps ?? []).filter((s, i, all) => s.step !== all[i - 1]?.step);
  $('steps').replaceChildren(
    ...steps.map((s) => {
      const li = document.createElement('li');
      const time = document.createElement('time');
      time.textContent = clock(s.after);
      li.append(time, STEP[s.step](c));
      return li;
    }),
  );

  const others = example ? [] : calls.filter((o) => o !== c);
  $('others-box').hidden = others.length === 0;
  $('others').replaceChildren(
    ...others.map((o) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = `Token ${o.token}: ${o.answer ? STEP[o.answer](o) : 'on the phone now'}`;
      b.addEventListener('click', () => {
        shownId = o.id;
        render();
      });
      li.append(b);
      return li;
    }),
  );
  $('example').textContent = example ? 'Stop the example' : "Can't call? Watch an example";
  tick();
}

function tick() {
  const c = shown();
  const end = c?.answer ? c.steps.at(-1).after : null;
  $('clock').textContent = c ? clock(end ?? Date.now() - c.began) : '0:00';
}
setInterval(tick, 250);

function stopExample() {
  timers.forEach(clearTimeout);
  timers = [];
  example = null;
}

function playExample() {
  const began = Date.now();
  example = { id: 'example', token: 42, began, answer: null, minutes: null, steps: [] };
  const at = (ms, step, answer = null) =>
    timers.push(
      setTimeout(() => {
        example.steps.push({ step, after: ms });
        example.answer = answer;
        render();
      }, ms),
    );
  at(0, 'phone');
  at(3000, 'interrupted');
  at(4000, 'spoke');
  at(9000, 'CANNOT_COME', 'CANNOT_COME');
}

$('example').addEventListener('click', () => {
  if (example) stopExample();
  else playExample();
  render();
});

// Fills a big screen with the board alone. Escape ends it.
$('projector').hidden = !document.fullscreenEnabled;
$('projector').addEventListener('click', () => $('board').requestFullscreen());

function connect() {
  const feed = new EventSource('events');
  feed.addEventListener('open', () => ($('link').textContent = 'Live'));
  feed.addEventListener('message', show);
  feed.addEventListener('error', () => {
    $('link').textContent = 'Reconnecting…';
    // The browser gives up for good when a restarting server answers with an error.
    if (feed.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
  });
}

function show(e) {
  const known = new Set(calls.map((c) => c.id));
  calls = JSON.parse(e.data).map((c) => ({ ...c, began: Date.now() - c.age }));
  // Follow a new call, unless the one on screen is still going.
  const current = calls.find((c) => c.id === shownId);
  const newest = calls[0];
  if (!current || (current.answer !== null && newest && !known.has(newest.id))) {
    shownId = newest?.id ?? null;
  }
  if (example && newest && !known.has(newest.id) && newest.answer === null) stopExample();
  render();
}
render();
connect();

// The red line: down the first doctor's lane, across at "I can't come", down the next one's.
const story = $('story');
const [track, done] = $('line').querySelectorAll('path');
$('token').append(digits('42'));
let bend = 0;
let across = 0;
let floor = 0;
let progress = 0;

function drawLine() {
  const box = story.getBoundingClientRect();
  const a = $('lane-1').getBoundingClientRect();
  const b = $('lane-2').getBoundingClientRect();
  const x = (lane) => lane.left - box.left + $('token').offsetWidth / 2;
  const r = 20;
  floor = b.bottom - box.top;
  bend = (a.bottom + b.top) / 2 - box.top;
  across = x(b) - x(a);
  const d = `M${x(a)} 0V${bend - r}q0 ${r} ${r} ${r}` + `H${x(b) - r}q${r} 0 ${r} ${r}V${floor}`;
  track.setAttribute('d', d);
  done.setAttribute('d', d);
  moveToken();
}

function moveToken() {
  if (floor === 0) return; // not measured yet
  // The token keeps pace with the reader, and hurries while it crosses.
  const y = progress * floor;
  const crossing = 180;
  const extra = across * Math.min(1, Math.max(0, (y - bend) / crossing));
  const length = track.getTotalLength();
  const at = Math.min(length, y + extra);
  done.style.strokeDasharray = `${at} ${length}`;
  const p = track.getPointAtLength(at);
  $('token').style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -50%)`;
  const box = story.getBoundingClientRect();
  story.querySelectorAll('.lane').forEach((lane) => {
    const second = lane.id === 'lane-2';
    lane.querySelectorAll('.plate, .stop').forEach((el) => {
      const top = el.getBoundingClientRect().top - box.top;
      el.toggleAttribute('data-reached', p.y >= top && (!second || p.y > bend + 1));
    });
  });
}

if (matchMedia('(prefers-reduced-motion: reduce)').matches) progress = 1;
else {
  scroll(
    (p) => {
      progress = p;
      moveToken();
    },
    { target: story, offset: ['start 0.6', 'end 0.6'] },
  );
}
new ResizeObserver(drawLine).observe(story);
