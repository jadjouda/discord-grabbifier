(() => {
  const makeRtf = DMT_rtf, ai = DMT_ai, makeZip = DMT_zip;
  delete window.DMT_rtf;
  delete window.DMT_ai;
  delete window.DMT_zip;
  const realFetch = window.fetch;

  // ---- Sign-in: reuse the header Discord's own page sends. Kept in this tab only, sent only to discord.com. ----
  const accounts = new Map(); // by user ID, only logins Discord has confirmed
  let current = null; // the one Discord is using now
  // Linked logins survive a reload, because Discord may reload when switching. The browser clears this when the tab closes.
  const store = window.sessionStorage;
  const saved = new Set(JSON.parse(store.getItem('grabbifier-accounts') ?? '[]').flat().filter(token => token.includes('.'))); // before 1.10 this held [id, token] pairs
  const remember = () => store.setItem('grabbifier-accounts', JSON.stringify([...saved]));
  const checking = new Set(), refused = new Set();
  let latest = null; // the login Discord used last

  // For checks outside a job. Returns the response, whatever its status.
  const ask = async (token, path) => {
    for (let tries = 0; ; tries++) {
      const res = await realFetch(`/api/v9${path}`, { headers: { Authorization: token } });
      if (res.status !== 429 || tries === 3) return res;
      await new Promise(resolve => setTimeout(resolve, (Number(res.headers.get('retry-after')) || 1) * 1000));
    }
  };
  const unlink = account => {
    accounts.delete(account.id);
    saved.delete(account.token);
    refused.add(account.token);
    if (current === account) current = null;
    remember();
  };
  // Discord also sends logins that failed or expired, so an account only counts once Discord says who it is.
  async function link(token) {
    if (checking.has(token) || refused.has(token)) return;
    checking.add(token);
    try {
      const res = await ask(token, '/users/@me');
      if (res.status === 401 || res.status === 403) {
        refused.add(token);
        saved.delete(token);
      } else if (res.ok) {
        const user = await res.json();
        const known = accounts.get(user.id);
        if (known) saved.delete(known.token); // signed in again: same account, new login
        const account = Object.assign(known ?? { id: user.id, limits: null, slowdown: 0, here: null, note: '' }, { token, name: nameOf(user) });
        accounts.set(user.id, account);
        saved.add(token);
        if (latest === token) current = account;
        checkPlace();
      }
      remember();
    } catch { /* offline: tried again the next time Discord uses this login */ }
    finally { checking.delete(token); refresh(); }
  }
  const signedIn = value => {
    const token = String(value ?? '');
    if (!token.includes('.')) return;
    latest = token;
    const known = [...accounts.values()].find(a => a.token === token);
    if (!known) link(token);
    else if (known !== current) { current = known; checkPlace(); }
  };
  const isApi = url => {
    try { const u = new URL(url, location.href); return u.origin === location.origin && u.pathname.startsWith('/api/'); }
    catch { return false; }
  };
  const xhrUrls = new WeakMap();
  const { open, setRequestHeader } = XMLHttpRequest.prototype;
  XMLHttpRequest.prototype.open = function (method, url) {
    xhrUrls.set(this, url);
    return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (/^authorization$/i.test(name) && isApi(xhrUrls.get(this))) signedIn(value);
    return setRequestHeader.apply(this, arguments);
  };
  window.fetch = function (input, init) {
    try {
      const auth = new Headers(init?.headers ?? input?.headers).get('authorization');
      if (auth && isApi(input?.url ?? input)) signedIn(auth);
    } catch { /* never break Discord's own request */ }
    return realFetch.apply(this, arguments);
  };

  // ---- Discord API ----
  let job = null; // AbortController of the running job
  // Chrome fires a hidden or covered tab's timers as rarely as once a minute, but not a worker's. Whichever is first ends the wait.
  let ticker = null, ticks = 0;
  try { ticker = new Worker(URL.createObjectURL(new Blob(['onmessage = ({ data: [id, ms] }) => setTimeout(() => postMessage(id), ms)']))); }
  catch { /* the page forbids workers: the normal timer still works */ }
  const sleep = ms => new Promise((resolve, reject) => {
    const { signal } = job, id = ++ticks;
    if (signal.aborted) return reject(signal.reason);
    const end = settle => {
      clearTimeout(timer);
      ticker?.removeEventListener('message', onTick);
      signal.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = () => end(() => reject(signal.reason));
    const onTick = e => { if (e.data === id) end(resolve); };
    const timer = setTimeout(() => end(resolve), ms);
    ticker?.addEventListener('message', onTick);
    ticker?.postMessage([id, ms]);
    signal.addEventListener('abort', onAbort);
  });

  class ApiError extends Error {
    constructor(status, body) {
      super(body?.message || `Discord answered with error ${status}`);
      this.status = status;
    }
  }

  // Wait only as long as Discord's rate-limit headers ask. Without headers, keep requests the fixed time apart. Each refusal adds a delay, and each success takes a little back. Kept per account.
  let held = 0; // how long Discord has made this job wait, in ms
  const pause = (fixed, { limits, slowdown, asked } = current) => {
    const left = limits?.get('x-ratelimit-remaining'), reset = Number(limits?.get('x-ratelimit-reset-after'));
    const wait = left == null || !(reset >= 0) ? Math.max(250, fixed - (Date.now() - asked)) : Number(left) > 0 ? 250 : Math.max(250, reset * 1000);
    return sleep(wait + slowdown);
  };

  async function api(method, path, account = current) {
    for (let failures = 0; ;) {
      job.signal.throwIfAborted();
      if (!account) throw new Error('Not connected yet. Log in, reload this Discord tab and try again.');
      let res;
      account.asked = Date.now();
      try {
        res = await realFetch(`/api/v9${path}`, { method, headers: { Authorization: account.token }, signal: job.signal });
      } catch (err) {
        job.signal.throwIfAborted();
        if (++failures > 12) throw err; // about 2.5 minutes offline
        await sleep(2000 * failures);
        continue;
      }
      account.limits = res.headers;
      if (res.ok && res.status !== 202) account.slowdown *= 0.9;
      if (res.status === 204) return null;
      const body = await res.json().catch(() => null);
      if (res.status === 429 || res.status === 202) { // slow down, or search index still being built
        const seconds = body?.retry_after || Number(res.headers.get('retry-after')) || 3;
        if (res.status === 429) {
          if (res.headers.get('x-ratelimit-scope') !== 'shared') account.slowdown += 500; // shared: caused by everyone, so going slower does not help
          held += seconds * 1000;
          console.info(`Grabbifier: Discord asked to wait ${seconds}s (${res.headers.get('x-ratelimit-scope') ?? 'no scope'}), extra delay now ${Math.round(account.slowdown)}ms`);
        }
        await sleep(seconds * 1000 + 250);
      } else if (res.status >= 500 && ++failures <= 5) {
        await sleep(2000 * failures);
      } else if (!res.ok) {
        throw new ApiError(res.status, body);
      } else {
        return body;
      }
    }
  }

  const search = (scope, params, account) => api('GET',
    `/${scope.dm ? 'channels' : 'guilds'}/${scope.id}/messages/search?` +
    new URLSearchParams({ include_nsfw: true, sort_by: 'timestamp', ...params }), account);

  // Yields pages of one author's messages. Pages by message ID because offsets stop at 9,975.
  async function* pages(scope, authorId, order, cursor, bounds, account) {
    const key = order === 'asc' ? 'min_id' : 'max_id';
    for (let empty = 0; ;) {
      const data = await search(scope, { author_id: authorId, sort_order: order, ...bounds, ...(cursor && { [key]: cursor }) }, account);
      const hits = data.messages.map(group => group.find(m => m.hit) ?? group[0])
        .filter(m => m.author.id === authorId);
      if (!hits.length) {
        // Discord sometimes returns an empty page while more results exist.
        if (!data.total_results || ++empty > 8) {
          if (data.total_results) throw new Error(`Discord stopped returning results with about ${data.total_results} left. Try again later.`);
          return;
        }
        await sleep(3000);
        continue;
      }
      empty = 0;
      yield { hits, threads: data.threads ?? [], left: data.total_results };
      const ids = hits.map(m => BigInt(m.id));
      cursor = String(ids.reduce((a, b) => ((order === 'asc') === (b > a) ? b : a)));
      await pause(1500, account);
    }
  }

  // Splits one grab evenly between any number of accounts. Two accounts share a part by reading it from both ends until they meet,
  // so 2 accounts need no cut, 3 or 4 need one, and so on. An account that finishes early helps with another part, and if one fails the others cover it.
  async function splitGrab(scope, authorId, after, end, total, team, onPage) {
    const first = after ?? scope.id; // nothing is older than the server or group itself
    const parts = Math.ceil(team.length / 2);
    const cuts = await Promise.all(Array.from({ length: parts - 1 }, async (_, i) => {
      const account = team[i], wanted = Math.round(total * 2 * (i + 1) / team.length);
      // Ask for that message by position. Discord allows that up to 9,975 from either end.
      const fromEnd = wanted > total / 2, offset = fromEnd ? total - wanted : wanted;
      if (offset <= 9975) {
        const { messages } = await search(scope, { author_id: authorId, min_id: first, max_id: end, sort_order: fromEnd ? 'desc' : 'asc', offset }, account);
        const found = messages[0]?.find(m => m.hit) ?? messages[0]?.[0];
        await pause(1500, account);
        if (found) return BigInt(found.id);
      }
      // Otherwise narrow the date down by counting.
      let low = BigInt(first), high = BigInt(end), cut;
      for (let step = 0; step < 12; step++) {
        cut = (low + high) / 2n;
        const { total_results: older } = await search(scope, { author_id: authorId, min_id: first, max_id: String(cut) }, account);
        if (Math.abs(older - wanted) <= Math.max(25, total * 0.03)) break;
        if (older < wanted) low = cut; else high = cut;
        await pause(1500, account);
      }
      return cut;
    }));
    cuts.sort((a, b) => (a < b ? -1 : 1));
    // Still to grab in each part: the IDs between low and high.
    const todo = Array.from({ length: parts }, (_, i) => ({
      low: i ? cuts[i - 1] - 1n : BigInt(first), high: cuts[i] ?? BigInt(end), up: false, down: false, done: false }));

    const walk = async (account, part, up) => {
      for await (const page of pages(scope, authorId, up ? 'asc' : 'desc', String(up ? part.low : part.high), null, account)) {
        const hits = page.hits.filter(m => BigInt(m.id) > part.low && BigInt(m.id) < part.high);
        for (const { id } of hits) {
          if (up) part.low = BigInt(id) > part.low ? BigInt(id) : part.low;
          else part.high = BigInt(id) < part.high ? BigInt(id) : part.high;
        }
        if (hits.length) onPage({ ...page, hits }, account);
        if (part.done || hits.length < page.hits.length) break;
      }
      part.done = true;
    };
    let working = team, failure;
    const work = async account => {
      for (;;) {
        const open = todo.filter(p => !p.done);
        const part = open.find(p => !p.up && !p.down) ?? open.find(p => !p.up || !p.down);
        if (!part) return;
        const side = part.up ? 'down' : 'up';
        part[side] = true;
        account.busy = true;
        try { await walk(account, part, side === 'up'); }
        catch (err) {
          job.signal.throwIfAborted();
          failure = err;
          working = working.filter(a => a !== account);
          Object.assign(account, { here: false, note: `stopped: ${err.message}` });
          return;
        } finally { part[side] = account.busy = false; showAccounts(); }
      }
    };
    while (todo.some(p => !p.done)) { // again if the only accounts on a part failed after the others had finished
      if (!working.length) throw failure;
      await Promise.all(working.map(work));
    }
  }

  // One-to-one DMs: reading the history gives 100 messages per request, and search only 25.
  async function* dmPages(scope, authorId, after = '0', end) {
    for (;;) {
      const messages = await api('GET', `/channels/${scope.id}/messages?limit=100&after=${after}`);
      if (!messages.length) return;
      messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      const inRange = messages.filter(m => !end || BigInt(m.id) < BigInt(end));
      const hits = inRange.filter(m => m.author.id === authorId);
      if (hits.length) yield { hits, threads: [] };
      if (inRange.length < messages.length) return;
      after = messages.at(-1).id;
      await pause(1000);
    }
  }

  const nameOf = u => u.global_name ? `${u.global_name} (${u.username})` : u.username;
  const dmName = c => c.name || c.recipients.map(nameOf).join(', ') || 'Unnamed group';
  // The message ID Discord would give something sent at this time.
  const snowflakeAt = ms => String(BigInt(Math.max(0, ms - 1420070400000)) << 22n);
  const UNDELETABLE = new Set([1, 2, 3, 4, 5, 21]); // system messages, per Discord's message type table

  // ---- Panel ----
  const h = (tag, props = {}, ...children) => {
    const el = Object.assign(document.createElement(tag), props);
    el.append(...children);
    return el;
  };
  // The same drawing as the toolbar icon: an arcade claw grabbing a speech bubble. C is the claw color, B the bubble color.
  const CLAW = [
    ["path", {"d": "M64 0V30", "stroke": "C", "stroke-width": "9"}],
    ["rect", {"x": "42", "y": "26", "width": "44", "height": "17", "rx": "6", "fill": "C"}],
    ["path", {"d": "M49 60h30a9 9 0 0 1 9 9v14a9 9 0 0 1-9 9H67L55 103V92H49a9 9 0 0 1-9-9V69a9 9 0 0 1 9-9Z", "fill": "B"}],
    ["path", {"d": "M48 40 22 62l4 32 14 12", "stroke": "C", "fill": "none", "stroke-width": "10", "stroke-linecap": "round", "stroke-linejoin": "round", "class": "left"}],
    ["path", {"d": "M80 40l26 22-4 32-14 12", "stroke": "C", "fill": "none", "stroke-width": "10", "stroke-linecap": "round", "stroke-linejoin": "round", "class": "right"}],
  ];
  const drawIcon = (svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), bubble = 'currentColor') => {
    svg.setAttribute('viewBox', '8 0 112 112');
    svg.setAttribute('aria-hidden', 'true');
    svg.replaceChildren(...CLAW.map(([tag, attributes]) => {
      const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, { C: 'currentColor', B: bubble }[value] ?? value);
      return el;
    }));
    return svg;
  };
  const host = h('div');
  const root = host.attachShadow({ mode: 'closed' });
  const css = new CSSStyleSheet();
  css.replaceSync(`
    :host { all: initial; position: fixed; right: 16px; top: 16px; z-index: 99999; font: 14px/1.45 system-ui, sans-serif; color: #f4f4f6; color-scheme: dark;
      --gold: #ffc933; --ink: #17140a; --line: #34363e; --field: #23252b; --soft: #b4b7c1; --red: #ff6a5c; }
    [hidden] { display: none !important; }
    * { box-sizing: border-box; }
    #panel { width: 348px; max-height: calc(100vh - 32px); display: flex; flex-direction: column; overflow: hidden;
      background: #18191e; border: 1px solid var(--line); border-radius: 18px; box-shadow: 0 24px 60px #000b, 0 2px 8px #0006; animation: open .18s cubic-bezier(.2, .8, .3, 1); }
    @keyframes open { from { opacity: 0; transform: translateY(-8px) scale(.98); } }
    button, input, select, textarea { font: inherit; color: inherit; border-radius: 10px; border: 1px solid transparent; padding: 10px 12px; transition: background .12s, border-color .12s; }
    button { cursor: pointer; background: var(--field); border-color: var(--line); font-weight: 500; }
    button:hover:enabled { background: #30333b; } button:active:enabled { transform: scale(.98); }
    button:disabled, select:disabled, input:disabled, textarea:disabled { opacity: .45; cursor: default; }
    :focus-visible { outline: 2px solid var(--gold); outline-offset: 2px; }
    input:not([type=checkbox]), select, textarea { width: 100%; background: var(--field); border-color: #6f737f; }
    input:not([type=checkbox]):focus { border-color: var(--gold); outline: 0; } textarea { resize: vertical; min-height: 84px; } footer a { width: 100%; font-size: 13px; color: var(--gold); }
    input::placeholder, textarea::placeholder { color: #989ca8; }
    input[type=checkbox] { margin: 0; width: 17px; height: 17px; flex: none; accent-color: var(--gold); }
    .main, .danger { width: 100%; font-weight: 650; border: 0; padding: 12px; color: var(--ink); }
    .main { background: var(--gold); } .main:hover:enabled { background: #ffd866; }
    .danger { background: var(--red); } .danger:hover:enabled { background: #ff8b80; }
    p { margin: 0; color: var(--soft); } h2 { font-size: 23px; font-weight: 850; letter-spacing: -.02em; line-height: 1; margin: -8px 0 0; flex: 1; }
    header { position: relative; display: flex; align-items: center; height: 84px; padding: 0 12px 0 104px; margin-bottom: 16px; background: var(--gold); color: var(--ink); flex: none; }
    header::after { content: ''; position: absolute; inset: auto 0 0; height: 8px; background: repeating-linear-gradient(-45deg, var(--ink) 0 10px, var(--gold) 10px 20px); }
    header svg { position: absolute; left: 18px; top: 0; width: 72px; height: 72px; overflow: visible; }
    header .left, header .right { transform-box: view-box; transform-origin: 64px 36px; }
    header svg { --beat: 2.8s; animation: drop var(--beat) ease-in-out infinite; } .busy header svg { --beat: 1.2s; }
    header .left { animation: gripLeft var(--beat) ease-in-out infinite; } header .right { animation: gripRight var(--beat) ease-in-out infinite; }
    @keyframes drop { 0%, 100% { transform: translateY(-14px); } 50% { transform: none; } }
    @keyframes gripLeft { 0%, 100% { transform: rotate(14deg); } 50% { transform: none; } }
    @keyframes gripRight { 0%, 100% { transform: rotate(-14deg); } 50% { transform: none; } }
    #close { background: none; border: 0; width: 32px; height: 32px; padding: 0; font-size: 22px; line-height: 1; margin-top: -8px; }
    #close:hover:enabled { background: #0002; } #close:focus-visible { outline-color: var(--ink); }
    nav { display: flex; gap: 4px; margin: 0 16px; padding: 4px; background: #0f1013; border-radius: 12px; }
    nav button { flex: 1; background: none; border: 0; border-radius: 9px; padding: 7px 4px; font-size: 13px; color: var(--soft); }
    nav button[aria-selected=true] { background: var(--gold); color: var(--ink); font-weight: 650; }
    section { padding: 16px; display: flex; flex-direction: column; gap: 12px; overflow: auto; }
    label.field { font-size: 13px; font-weight: 600; margin-bottom: -6px; }
    ul { list-style: none; margin: -4px 0 0; padding: 0; font-size: 13px; flex: none; } li { display: flex; gap: 8px; padding: 2px 0; }
    li::before { content: '○'; color: var(--soft); } li.on::before { content: '●'; color: #5fd38a; }
    li b { font-weight: 600; overflow-wrap: anywhere; } li span { flex: 1; text-align: right; color: var(--soft); }
    label.check { display: flex; gap: 10px; align-items: center; font-size: 13px; }
    .row { display: flex; gap: 8px; } .row > * { flex: 1; min-width: 0; padding: 8px; font-size: 13px; }
    #list { max-height: 236px; overflow: auto; background: var(--field); border: 1px solid var(--line); border-radius: 12px; padding: 6px; flex: none; }
    #list label { display: flex; gap: 10px; align-items: center; padding: 8px; border-radius: 8px; cursor: pointer; overflow-wrap: anywhere; } #list label:hover { background: #31343c; }
    #list .all { font-weight: 650; }  #list label:not(.all) { padding-left: 24px; }
    #confirm { display: flex; flex-direction: column; gap: 10px; background: #321c1b; border-radius: 12px; padding: 14px; flex: none; } #confirm p { color: #ffd9d9; }
    footer { border-top: 1px solid var(--line); padding: 14px 16px; display: flex; flex-wrap: wrap; gap: 10px 12px; align-items: flex-start; }
    footer button { padding: 6px 12px; font-size: 13px; }
    #status { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: #f4f4f6; max-height: 130px; overflow: auto; }
    progress { width: 100%; height: 10px; appearance: none; border-radius: 5px; overflow: hidden; }
    progress::-webkit-progress-bar { background: #0f1013; } progress::-webkit-progress-value { background: repeating-linear-gradient(-45deg, #e0a800 0 8px, var(--gold) 8px 16px); transition: width .3s; }
    @media (prefers-reduced-motion: reduce) { *:not(header svg, header svg *) { animation: none !important; transition: none !important; } }
  `);
  root.adoptedStyleSheets = [css];

  const status = h('p', { id: 'status', role: 'status', textContent: '' });
  const bar = h('progress', { hidden: true, ariaLabel: 'Progress' });
  const say = (text, done) => { // done: 0 to 1, or left out when unknown
    status.textContent = text;
    bar.hidden = done === undefined;
    bar.value = Math.min(done ?? 0, 1);
    footer.hidden = false;
  };
  const stop = h('button', { textContent: 'Stop', hidden: true, onclick: () => job?.abort(new Error('Stopped.')) });

  const again = h('a', { hidden: true, textContent: 'AI file missing? Save it again' });
  const footer = h('footer', { hidden: true }, bar, status, stop, again);

  const list = h('div', { id: 'list', hidden: true });
  const count = h('button', { className: 'main', hidden: true, textContent: 'Count my messages' });
  const confirmText = h('input', { ariaLabel: 'Type DELETE to confirm', placeholder: 'Type DELETE' });
  const del = h('button', { className: 'danger', textContent: 'Delete permanently', disabled: true });
  const confirmNote = h('p');
  const confirmBox = h('div', { id: 'confirm', hidden: true }, confirmNote, confirmText, del);

  const person = h('input', { id: 'person', placeholder: 'name or 123456789012345678', spellcheck: false, autocomplete: 'off' });
  const recent = h('button', { textContent: 'Recent people' });
  const people = h('select', { ariaLabel: 'Recent people', hidden: true });
  const pick = h('button', { textContent: 'Pick from chat' });
  const save = h('button', { className: 'main', textContent: 'Grab their messages', disabled: true });
  const from = h('input', { type: 'date', ariaLabel: 'From date (optional)' });
  const to = h('input', { type: 'date', ariaLabel: 'To date (optional)' });
  const split = h('input', { type: 'checkbox', checked: true });
  const splitNote = h('span');
  const replies = h('input', { type: 'checkbox' });
  const accountList = h('ul', { ariaLabel: 'Linked accounts' });

  const collectTab = h('section', { id: 'collect' },
    h('label', { className: 'field', htmlFor: 'person', textContent: 'Username or user ID' }), person,
    h('div', { className: 'row' }, recent, people, pick),
    h('label', { className: 'field', textContent: 'From / to (optional)' }),
    h('div', { className: 'row' }, from, to),
    h('label', { className: 'check' }, replies, 'Load the messages they replied to (slower)'),
    h('label', { className: 'check' }, split, splitNote), accountList, save);
  const numbers = h('textarea', { id: 'numbers', placeholder: 'G-KXQT: 12, 40, 97', spellcheck: false });
  const around = h('button', { className: 'main', textContent: 'Get messages around them', disabled: true });
  const contextTab = h('section', { id: 'context', hidden: true },
    h('label', { className: 'field', htmlFor: 'numbers', textContent: 'Message numbers from your AI' }), numbers, around);
  const deleteTab = h('section', { id: 'delete', hidden: true },
    list, count, confirmBox);
  const tabs = [['Grab', collectTab], ['Get context', contextTab], ['Delete mine', deleteTab]].map(([textContent, section]) => {
    const tab = h('button', { textContent, role: 'tab', onclick: () => { showTab(section); if (section === deleteTab && list.hidden) run(loadPlaces); } });
    tab.section = section;
    return tab;
  });
  const showTab = section => tabs.forEach(tab => {
    tab.section.hidden = tab.section !== section;
    tab.ariaSelected = String(tab.section === section);
  });
  const panel = h('div', { id: 'panel', hidden: true, role: 'dialog', ariaLabel: 'Discord Grabbifier' },
    h('header', {}, drawIcon(undefined, '#fff'), h('h2', { textContent: 'Grabbifier' }),
      h('button', { id: 'close', textContent: '×', ariaLabel: 'Close', onclick: () => { panel.hidden = true; } })),
    h('nav', { role: 'tablist' }, ...tabs), collectTab, contextTab, deleteTab, footer);
  showTab(collectTab);
  root.append(panel);
  // Sent by background.js when the toolbar icon is clicked. Cancelling the event tells it the panel is here.
  window.addEventListener('discord-grabbifier-toggle', e => {
    e.preventDefault();
    panel.hidden = !panel.hidden;
    checkPlace();
    if (!panel.hidden && !collectTab.hidden) person.focus();
  });
  // Discord moves focus to its chat box when it sees key presses.
  for (const type of ['keydown', 'keypress', 'keyup', 'paste']) host.addEventListener(type, e => e.stopPropagation());

  const boxes = () => [...list.querySelectorAll('input')];
  let counted = null; // what the confirmation covers: { me, scopes, before }
  const resetConfirm = () => { counted = null; confirmBox.hidden = true; confirmText.value = ''; refresh(); };
  function refresh() {
    const busy = Boolean(job);
    for (const el of [count, recent, people, pick, person, from, to, replies, numbers, confirmText, ...boxes()]) el.disabled = busy;
    del.disabled = busy || !counted || confirmText.value.trim() !== 'DELETE';
    save.disabled = busy || !person.value.trim();
    around.disabled = busy || !numbers.value.trim();
    split.disabled = busy;
    showAccounts();
    stop.hidden = !busy;
    panel.classList.toggle('busy', busy);
  }
  confirmText.oninput = person.oninput = numbers.oninput = refresh;
  refresh();

  // The list shows what Discord answered for each account, and during a grab what each one is really doing.
  function showAccounts() {
    const all = [...accounts.values()], able = all.filter(a => a.here).length, busy = all.filter(a => a.busy).length;
    split.hidden = all.length < 2;
    splitNote.textContent = busy ? `${busy} of ${all.length} linked accounts grabbing now.` :
      !all.length ? 'Waiting for Discord to confirm your account…' :
      all.length === 1 ? '1 account linked. To go faster, switch to your other accounts in Discord. Each one links itself.' :
      all.some(a => a.here === null) ? `${all.length} accounts linked.` :
      able < 2 ? `Only ${able} of ${all.length} linked accounts can grab here.` :
      `${able} of ${all.length} linked accounts can grab here. Each takes about ${able === 2 ? 'half' : `1/${able}`}.`;
    accountList.replaceChildren(...all.map(a => h('li', { className: a.busy || (!busy && a.here) ? 'on' : '' }, h('b', { textContent: a.name }), h('span', { textContent: a.note }))));
  }
  // Asks Discord, for each account, whether it can see the open server or chat.
  let placeCheck = 0, checkedPlace = null;
  const openPlace = () => {
    const [, guild, channel] = location.pathname.match(/^\/channels\/(@me|\d+)(?:\/(\d+))?/) ?? [];
    const isServer = Boolean(guild) && guild !== '@me';
    return { guild, channel, isServer, key: isServer ? guild : channel };
  };
  async function checkPlace() {
    if (job || panel.hidden) return;
    const check = ++placeCheck, { guild, channel, isServer, key } = openPlace();
    checkedPlace = key;
    const all = [...accounts.values()];
    for (const a of all) Object.assign(a, { here: null, note: isServer || channel ? 'checking…' : 'open a server to check' });
    showAccounts();
    if (!isServer && !channel) return;
    await Promise.all(all.map(async a => {
      let here = null, note = 'could not check';
      try {
        const res = await ask(a.token, isServer ? '/users/@me/guilds' : `/channels/${channel}`);
        if (res.status === 401) return unlink(a);
        const body = await res.json();
        if (isServer && res.ok) here = body.some(g => g.id === guild);
        else if (res.ok) here = body.type !== 1 || a === current; // one-to-one DMs are always grabbed by one account
        else if (res.status === 403 || res.status === 404) here = false;
        if (here !== null) note = here ? 'ready' : isServer ? 'not in this server' : 'cannot help in this chat';
      } catch { /* offline */ }
      if (check === placeCheck) Object.assign(a, { here, note });
    }));
    showAccounts();
  }
  const checkIfMoved = () => { if (openPlace().key !== checkedPlace) checkPlace(); };
  window.navigation?.addEventListener('currententrychange', checkIfMoved);
  for (const token of saved) link(token);

  async function run(task) {
    if (job) return;
    job = new AbortController();
    held = 0;
    for (const account of accounts.values()) account.slowdown = 0;
    refresh();
    try { await task(); }
    catch (err) { say(err.message); }
    finally { job = null; refresh(); checkIfMoved(); }
  }
  window.addEventListener('discord-grabbifier-busy', e => { if (job) e.preventDefault(); }); // background.js then holds back an update
  window.addEventListener('beforeunload', e => { if (job) e.preventDefault(); });

  // ---- Delete my messages ----
  async function loadPlaces() {
    say('Loading…');
    const guilds = await api('GET', '/users/@me/guilds');
    const dms = await api('GET', '/users/@me/channels');
    const item = scope => {
      const box = h('input', { type: 'checkbox', onchange: resetConfirm });
      box.scope = scope;
      return h('label', {}, box, ` ${scope.name}`);
    };
    const group = (title, scopes) => {
      const items = scopes.map(item);
      const all = h('input', { type: 'checkbox', onchange: () => {
        for (const label of items) label.firstChild.checked = all.checked;
        resetConfirm();
      } });
      for (const label of items) {
        label.addEventListener('change', () => { all.checked = items.every(l => l.firstChild.checked); });
      }
      return [h('label', { className: 'all' }, all, title), ...items];
    };
    list.replaceChildren(
      ...group('All servers', guilds.map(g => ({ id: g.id, name: g.name, dm: false }))),
      ...group('All DMs', dms.map(c => ({ id: c.id, name: dmName(c), dm: true }))));
    list.hidden = count.hidden = false;
    footer.hidden = true;
  }

  count.onclick = () => run(async () => {
    resetConfirm();
    const chosen = boxes().filter(b => b.checked && b.scope).map(b => b.scope);
    if (!chosen.length) return say('Tick at least one server or DM first.');
    const me = await api('GET', '/users/@me');
    const before = snowflakeAt(Date.now()); // anything sent after this count is left alone
    const scopes = [], problems = [];
    for (const [i, scope] of chosen.entries()) {
      say(`Counting ${i + 1} of ${chosen.length}: ${scope.name}`);
      try {
        const { total_results: total } = await search(scope, { author_id: me.id, max_id: before });
        if (total) scopes.push({ ...scope, total });
      } catch (err) {
        if (!(err instanceof ApiError) || err.status === 401) throw err;
        problems.push(`${scope.name}: ${err.message}`);
      }
      await sleep(1000);
    }
    const total = scopes.reduce((sum, s) => sum + s.total, 0);
    const lines = [...scopes.map(s => `${s.name}: ${s.total.toLocaleString()}`), ...problems.map(p => `Could not search ${p}`)];
    say([`${total.toLocaleString()} messages found`, ...lines].join('\n'));
    if (!total) return;
    counted = { me, scopes, before };
    confirmNote.textContent = `Permanently delete about ${total.toLocaleString()} messages? This takes at least ` +
      `${Math.ceil(total * 1.2 / 60).toLocaleString()} min with this tab open and visible.`;
    confirmBox.hidden = false;
  });

  del.onclick = () => run(async () => {
    const { me, scopes, before } = counted;
    resetConfirm();
    const total = scopes.reduce((sum, s) => sum + s.total, 0);
    let deleted = 0, skipped = 0;
    const problems = [];
    const summary = () => [`Deleted ${deleted.toLocaleString()} messages.`,
      ...(skipped ? [`${skipped.toLocaleString()} could not be deleted (system messages, archived threads, or no access).`] : []), ...problems].join('\n');
    try {
      if ((await api('GET', '/users/@me')).id !== me.id) throw new Error('You switched accounts. Count again.');
      for (const scope of scopes) {
        try {
          for await (const { hits } of pages(scope, me.id, 'desc', before)) {
            for (const m of hits) {
              if (UNDELETABLE.has(m.type)) { skipped++; continue; }
              try {
                await api('DELETE', `/channels/${m.channel_id}/messages/${m.id}`);
                deleted++;
              } catch (err) {
                if (![400, 403, 404].includes(err.status)) throw err;
                if (err.status !== 404) skipped++; // 404: already gone
              }
              say(`Deleting in ${scope.name}\n${deleted.toLocaleString()} deleted of about ${total.toLocaleString()}`, deleted / total);
              await sleep(1000);
            }
          }
        } catch (err) {
          if (job.signal.aborted || err.status === 401) throw err;
          problems.push(`${scope.name}: ${err.message}`);
        }
      }
      say(`Finished. ${summary()}\nCount again later to catch any leftovers.`);
    } catch (err) {
      say(`${err.message} ${summary()}`);
    }
  });

  // ---- Save one person's messages ----
  const openChat = () => {
    const [, guild, channel, thread] = location.pathname.match(/^\/channels\/(@me|\d+)\/(\d+)(?:\/threads\/(\d+))?/) ?? [];
    if (!channel) throw new Error('Open a server text channel or a DM first.');
    return { guild, channel: thread ?? channel };
  };
  async function scopeOf({ guild, channel }) {
    if (guild === '@me') {
      const c = await api('GET', `/channels/${channel}`);
      return { id: channel, dm: true, name: dmName(c), recipients: c.recipients };
    }
    return { id: guild, dm: false, name: (await api('GET', `/guilds/${guild}`)).name };
  }
  // Discord has no username lookup for normal accounts, so look through the people this account can already see.
  async function findPerson(typed, chat, scope) {
    if (/^\d{17,20}$/.test(typed)) return { id: typed, name: typed };
    const wanted = typed.replace(/^@/, '').replace(/#0$/, '').toLowerCase();
    // Bots and webhooks still have a #1234 tag, and their bare name can match someone else's username.
    const tagOf = u => (Number(u.discriminator ?? 0) || u.discriminator === '0000' ? `${u.username}#${u.discriminator}` : u.username).toLowerCase();
    const match = users => {
      const u = users.find(x => tagOf(x) === wanted);
      return u && { id: u.id, name: nameOf(u) };
    };
    say(`Looking for ${typed}…`);
    const known = match([...(scope.recipients ?? []), await api('GET', '/users/@me')]) ??
      match((await api('GET', '/users/@me/channels')).flatMap(c => c.recipients ?? [])) ??
      match((await api('GET', '/users/@me/relationships')).map(r => r.user));
    if (known) return known;
    // shortcut: reads only the newest 5,000 messages of the open channel, raise it if people are often missed.
    let before = '', read = 0;
    for (let page = 0; page < 50; page++) {
      const messages = await api('GET', `/channels/${chat.channel}/messages?limit=100${before && `&before=${before}`}`);
      const found = match(messages.map(m => m.author));
      if (found) return found;
      read += messages.length;
      if (messages.length < 100) break;
      before = messages.at(-1).id;
      say(`Looking for ${typed} in this channel. ${read.toLocaleString()} messages checked…`);
      await pause(1000);
    }
    throw new Error(`Could not find the username "${typed}" in the last ${read.toLocaleString()} messages here. ` +
      'Check the spelling, open a channel where they have talked, or use their ID: turn on Developer Mode in Discord\'s Advanced settings, then right-click them and choose Copy User ID.');
  }

  recent.onclick = () => run(async () => {
    const chat = openChat(), scope = await scopeOf(chat);
    const messages = await api('GET', `/channels/${chat.channel}/messages?limit=100`);
    const users = [...(scope.recipients ?? []), ...messages.filter(m => !m.webhook_id).map(m => m.author)];
    const latest = [...new Map(users.map(u => [u.id, u])).values()].slice(0, 10); // kept short on purpose
    people.replaceChildren(h('option', { value: '', textContent: 'Choose a person' }),
      ...latest.map(u => h('option', { value: u.id, textContent: nameOf(u) })));
    people.hidden = false;
    recent.hidden = true;
  });
  people.onchange = () => {
    person.value = people.value;
    people.hidden = true;
    recent.hidden = false;
    refresh();
  };

  const messageAt = el => el.closest?.('li[id^="chat-messages"]')?.id.match(/(\d+)-(\d+)$/)?.slice(1);
  async function chooseAuthorOf([channel, message]) {
    person.value = '';
    const near = await api('GET', `/channels/${channel}/messages?around=${message}&limit=5`);
    const found = near.find(m => m.id === message);
    if (!found) throw new Error('Could not read that message. Try another one.');
    person.value = found.author.id;
    say(`Chosen: ${nameOf(found.author)}`);
  }

  pick.onclick = () => {
    say('Now click a message from that person.');
    document.addEventListener('click', e => {
      if (e.composedPath().includes(host)) return say('Picking cancelled.');
      e.preventDefault();
      e.stopImmediatePropagation();
      run(async () => {
        const target = messageAt(e.target);
        if (!target) throw new Error('That was not a message. Press the button and try again.');
        await chooseAuthorOf(target);
      });
    }, { capture: true, once: true });
  };

  // ---- "Collect data" in Discord's own message menu ----
  const MENU_ITEMS = ['reply', 'forward', 'copy-text', 'mark-unread'] // Discord's names, e.g. id="message-actions-reply"
    .map(name => `[role="menu"] [role="menuitem"][id^="message"][id$="-${name}"]`).join();
  function addMenuItem(target) {
    const items = document.querySelectorAll(MENU_ITEMS);
    if (!items.length || document.getElementById('collect-data-item')) return;
    const last = [...items].filter(i => /-(reply|forward)$/.test(i.id)).at(-1) ?? items[0];
    const item = last.cloneNode(true); // a copy keeps Discord's own look, whatever its class names are today
    for (const el of [item, ...item.querySelectorAll('*')]) {
      el.removeAttribute('id');
      el.classList.remove(...[...el.classList].filter(c => /focused/i.test(c)));
    }
    item.id = 'collect-data-item';
    item.tabIndex = 0;
    item.removeAttribute('aria-label');
    const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    const texts = [];
    while (walker.nextNode()) if (walker.currentNode.data.trim()) texts.push(walker.currentNode);
    if (!texts.length) return;
    texts.forEach((node, i) => { node.data = i ? '' : 'Collect data'; });
    const svg = item.querySelector('svg');
    if (svg) drawIcon(svg);
    const highlight = on => () => { item.style.background = on ? 'rgb(151 151 159 / .2)' : ''; };
    item.onmouseenter = item.onfocus = highlight(true);
    item.onmouseleave = item.onblur = highlight(false);
    const choose = e => {
      e.preventDefault();
      e.stopPropagation();
      item.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })); // closes Discord's menu
      panel.hidden = false;
      checkPlace();
      if (job) return;
      showTab(collectTab);
      run(() => chooseAuthorOf(target)).then(() => { if (person.value) save.click(); });
    };
    item.onclick = choose;
    item.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') choose(e); };
    last.after(item);
  }
  // Watch for the menu only just after a click on a message, because Discord changes its page constantly.
  let watcher = null, watchTimer = 0;
  for (const type of ['click', 'contextmenu']) {
    document.addEventListener(type, e => {
      const target = messageAt(e.target);
      watcher?.disconnect();
      clearTimeout(watchTimer);
      if (!target) return;
      watcher = new MutationObserver(() => addMenuItem(target));
      watcher.observe(document.body, { childList: true, subtree: true });
      watchTimer = setTimeout(() => watcher.disconnect(), 3000);
    }, true);
  }

  const messageText = m => {
    const names = new Map((m.mentions ?? []).map(u => [u.id, u.global_name || u.username]));
    const body = src => [
      (src.content ?? '').replace(/<@!?(\d+)>/g, (all, id) => (names.has(id) ? `@${names.get(id)}` : all)).replace(/<a?(:\w+:)\d+>/g, '$1'),
      ...(src.attachments ?? []).map(a => `[File: ${a.filename}]`),
      ...(src.sticker_items ?? []).map(s => `[Sticker: ${s.name}]`),
      ...(src.poll ? [`[Poll: ${src.poll.question?.text ?? ''}]`] : []),
      ...(src.embeds ?? []).filter(e => e.title).map(e => `[Embed: ${e.title}]`),
    ];
    return [...body(m), ...(m.message_snapshots ?? []).flatMap(s => ['[Forwarded message]', ...body(s.message)])]
      .filter(Boolean).join('\n') || '[System message or no text]';
  };

  // The message a reply answers, as far as Discord sent it. DM history includes it. Server search does not.
  const replyOf = (m, guild) => {
    const { channel_id: channel, message_id: id } = m.message_reference ?? {};
    if (m.type !== 19 || !id) return;
    const original = m.referenced_message; // null: deleted. Missing: Discord did not look it up.
    if (original === null) return { text: 'a deleted message' };
    return { id: BigInt(id), text: original && `${nameOf(original.author)}: ${messageText(original)}`, url: `https://discord.com/channels/${guild}/${channel}/${id}` };
  };

  // Fetches the replied-to messages that are still missing. Each request reads 100 messages, so originals close together share one.
  async function loadOriginals(entries) {
    const missing = new Map(); // channel ID -> message ID -> the replies waiting for it
    for (const { reply } of entries) {
      if (!reply || reply.text) continue;
      const channel = reply.url.split('/').at(-2);
      if (!missing.has(channel)) missing.set(channel, new Map());
      const waiting = missing.get(channel);
      waiting.set(reply.id, [...(waiting.get(reply.id) ?? []), reply]);
    }
    const total = [...missing.values()].reduce((sum, waiting) => sum + waiting.size, 0);
    let done = 0;
    for (const [channel, waiting] of missing) {
      const ids = [...waiting.keys()].sort((a, b) => (a < b ? -1 : 1));
      while (ids.length) {
        say(`${done.toLocaleString()} of ${total.toLocaleString()} replied-to messages`, done / total);
        let messages;
        try {
          messages = await api('GET', `/channels/${channel}/messages?limit=100&after=${ids[0] - 1n}`);
        } catch (err) {
          if (![403, 404].includes(err.status)) throw err;
          done += ids.length; // no access to this channel any more
          break;
        }
        const byId = new Map(messages.map(m => [BigInt(m.id), m]));
        // Discord returned everything up to here, so an original that is not among them was deleted.
        const upTo = messages.length < 100 ? null : [...byId.keys()].reduce((a, b) => (b > a ? b : a));
        while (ids.length && (upTo === null || ids[0] <= upTo)) {
          const id = ids.shift(), m = byId.get(id);
          for (const reply of waiting.get(id)) reply.text = m ? `${nameOf(m.author)}: ${messageText(m)}` : 'a deleted message';
          done++;
        }
        await pause(1000);
      }
    }
  }

  const fileName = name => name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120);
  const download = (blob, name) => {
    const a = h('a', { href: URL.createObjectURL(blob), download: name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  };

  // Which message each number means, kept in this browser so numbers still work after a refresh. Holds IDs and channel names, no messages.
  const grabs = (mode, action) => new Promise((resolve, reject) => {
    const opening = indexedDB.open('grabbifier', 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore('grabs');
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const transaction = opening.result.transaction('grabs', mode);
      const request = action(transaction.objectStore('grabs'));
      transaction.oncomplete = () => { opening.result.close(); resolve(request.result); };
      transaction.onabort = () => { opening.result.close(); reject(transaction.error); };
    };
  });
  const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(4)), n => 'BCDFGHJKLMNPQRSTVWXZ'[n % 20]).join('');

  save.onclick = () => run(async () => {
    again.hidden = true;
    if (from.value && to.value && from.value > to.value) throw new Error('The "from" date is after the "to" date.');
    const after = from.value ? snowflakeAt(new Date(`${from.value}T00:00`)) : undefined;
    const end = to.value ? snowflakeAt(new Date(`${to.value}T24:00`)) : undefined; // includes the whole "to" day
    const range = from.value || to.value ? ` (${from.value || 'start'} to ${to.value || 'now'})` : '';
    const chat = openChat(), scope = await scopeOf(chat);
    const target = await findPerson(person.value.trim(), chat, scope);
    const channels = new Map();
    if (!scope.dm) for (const c of await api('GET', `/guilds/${scope.id}/channels`)) channels.set(c.id, c.name);
    const entries = [];
    let problem = '', team = null, solo = '';
    try {
      const started = Date.now();
      const recentPages = [{ at: Date.now(), count: 0 }]; // the time left follows the last 20 pages
      let total = 0;
      const add = ({ hits, threads, left }, account) => {
        account.grabbed += hits.length;
        account.note = `${account.grabbed.toLocaleString()} grabbed`;
        showAccounts();
        total ||= left ?? 0;
        target.name = nameOf(hits[0].author);
        for (const t of threads) channels.set(t.id, t.name);
        for (const m of hits) entries.push({
          id: BigInt(m.id),
          time: new Date(m.timestamp).toLocaleString(),
          place: scope.dm ? '' : `#${channels.get(m.channel_id) ?? m.channel_id}`,
          text: messageText(m),
          reply: replyOf(m, scope.dm ? '@me' : scope.id),
          url: `https://discord.com/channels/${scope.dm ? '@me' : scope.id}/${m.channel_id}/${m.id}`,
        });
        recentPages.push({ at: Date.now(), count: entries.length });
        if (recentPages.length > 21) recentPages.shift();
        const [from] = recentPages;
        const minutes = Math.ceil((Date.now() - from.at) / (entries.length - from.count) * (total - entries.length) / 60000);
        const waits = Math.min(100, Math.round(held / (Date.now() - started) * 100)); // shown only when it explains a slow grab
        say(`${entries.length.toLocaleString()} ${total ? `of ${total.toLocaleString()}` : 'messages'}${team ? ` with ${[...accounts.values()].filter(a => a.busy).length} of ${accounts.size} accounts` : ''}${solo}` +
          (entries.length >= 100 && minutes > 0 ? `\n${minutes} min left${waits >= 10 ? `, ${waits}% spent waiting on Discord` : ''}` : ''), total ? entries.length / total : undefined);
      };
      const oneToOne = scope.recipients?.length === 1; // other accounts cannot see these
      const main = current;
      placeCheck++; // the grab's own findings replace a check still running
      for (const a of accounts.values()) Object.assign(a, { grabbed: 0, note: a === main ? 'starting…' : 'not used' });
      if (accounts.size > 1 && split.checked && !oneToOne) {
        // Every account must see the same messages, or its share would have silent gaps.
        const stopAt = end ?? snowflakeAt(Date.now());
        say(`Checking ${accounts.size} accounts…`);
        const counts = await Promise.all([...accounts.values()].map(async account => {
          account.note = 'checking…';
          try {
            return [account, (await search(scope, { author_id: target.id, max_id: stopAt, ...(after && { min_id: after }) }, account)).total_results];
          } catch (err) {
            if (account === main) throw err;
            job.signal.throwIfAborted();
            if (err.status === 401) { unlink(account); solo = `\n${account.name} was logged out, so it was unlinked.`; }
            account.note = [403, 404].includes(err.status) ? 'cannot search here' : err.message;
            return [account, -1];
          }
        }));
        job.signal.throwIfAborted();
        total = counts.find(([account]) => account === main)[1];
        const able = counts.filter(([, count]) => count >= total).map(([account]) => account);
        for (const [account, count] of counts) {
          account.here = count >= total;
          if (account.here) account.note = 'starting…';
          else if (count >= 0) account.note = `sees only ${count.toLocaleString()} of ${total.toLocaleString()} messages`;
        }
        if (able.length < accounts.size) solo += `\n${accounts.size - able.length} of ${accounts.size} accounts not used. The list above says why.`;
        if (able.length > 1 && total) {
          team = able;
          await splitGrab(scope, target.id, after, stopAt, total, team, add);
        }
      }
      if (!team) {
        main.busy = true;
        for await (const page of oneToOne ? dmPages(scope, target.id, after, end) : pages(scope, target.id, 'asc', after, end && { max_id: end })) add(page, main);
      }
    } catch (err) {
      problem = err.message; // keep what was collected so far
      if (team) problem += ' Messages from parts of the period are missing.';
    }
    for (const a of accounts.values()) a.busy = false;
    entries.sort((a, b) => (a.id < b.id ? -1 : 1));
    const grabbed = new Map(entries.map(e => [e.id, e.text]));
    for (const { reply } of entries) if (reply && grabbed.has(reply.id)) reply.text ??= `${target.name}: ${grabbed.get(reply.id)}`;
    if (replies.checked && !job.signal.aborted) {
      try { await loadOriginals(entries); }
      catch (err) { problem = [problem, `Some replied-to messages are missing: ${err.message}`].filter(Boolean).join(' '); }
    }
    for (const { reply } of entries) if (reply) reply.text ??= 'a message that was not loaded';
    if (!entries.length) return say(problem || `No messages from ${target.name} found in ${scope.name}${range}.`);
    const note = problem ? `\nIncomplete: ${problem}` : '';
    const blob = makeRtf(`Messages from ${target.name}`,
      `${scope.name}${range}\n${entries.length.toLocaleString()} messages, oldest first. Saved ${new Date().toLocaleString()}.${note}`, entries);
    const name = fileName(`${target.name} - ${scope.name}${range}`);
    download(blob, `${name}.rtf`);
    const code = newCode();
    const files = ai.parts(`Discord messages from ${target.name} in ${scope.name}${range}. Grab code: G-${code}${note}`, code, entries);
    const single = files.length === 1;
    const aiFile = single ? new Blob([files[0][1]], { type: 'text/plain' }) : await makeZip(files);
    const aiName = `${name} - AI.${single ? 'txt' : 'zip'}`;
    download(aiFile, aiName);
    // Chrome asks before a page saves a second file. This link still works if that was refused or missed.
    again.onclick = e => { e.preventDefault(); download(aiFile, aiName); };
    again.href = '#';
    again.hidden = false;
    let memory = '';
    try {
      const refs = entries.map(e => e.url.split('/').slice(-2)); // [channel ID, message ID]
      const places = new Map(entries.map((e, i) => [refs[i][0], e.place]));
      await grabs('readwrite', store => store.put({ refs, places }, code));
    } catch (err) {
      memory = `\nGet context will not work for this grab: ${err.message}`;
    }
    say(`Grabbed ${entries.length.toLocaleString()} messages to your downloads.${solo}${note}${memory}`);
  });

  // ---- Get the conversation around chosen messages ----
  around.onclick = () => run(async () => {
    again.hidden = true;
    const asked = ai.parse(numbers.value);
    if (!asked.length) throw new Error('Paste the grab code and numbers, like G-KXQT: 12, 40, 97');
    const known = new Map(), wanted = [], problems = [];
    for (const [code, n] of asked) {
      if (!known.has(code)) {
        const grab = await grabs('readonly', store => store.get(code));
        if (!grab) problems.push(`This browser has no grab G-${code}.`);
        known.set(code, grab && { ...grab, numberOf: new Map(grab.refs.map(([, id], i) => [id, i + 1])) });
      }
      const grab = known.get(code), ref = grab?.refs[n - 1];
      if (ref) wanted.push({ code, n, grab, channel: ref[0], id: ref[1] });
      else if (grab) problems.push(`G-${code} has no message ${n}.`);
    }
    wanted.sort((a, b) => a.code.localeCompare(b.code) || a.channel.localeCompare(b.channel) || a.n - b.n);
    const blocks = [];
    try {
      for (const [i, { code, n, grab, channel, id }] of wanted.entries()) {
        say(`Getting ${i + 1} of ${wanted.length}…`, i / wanted.length);
        let messages;
        try {
          messages = await api('GET', `/channels/${channel}/messages?around=${id}&limit=21`);
        } catch (err) {
          if (!(err instanceof ApiError) || err.status === 401) throw err;
          problems.push(`G-${code} ${n}: ${err.message}`);
          continue;
        }
        messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
        if (!messages.some(m => m.id === id)) problems.push(`G-${code} ${n} was deleted.`);
        let block = blocks.at(-1);
        // Neighbouring messages share one block, so nothing is repeated.
        if (!block || block.code !== code || block.channel !== channel || !messages.length || BigInt(messages[0].id) > block.last) {
          block = { code, channel, asked: [], seen: {}, last: 0n, text: '' };
          blocks.push(block);
        }
        block.asked.push(n);
        for (const m of messages) {
          if (BigInt(m.id) <= block.last) continue;
          const reply = replyOf(m, '');
          if (reply) reply.text ??= 'a message that was not loaded';
          block.text += ai.line({ id: m.id, n: grab.numberOf.get(m.id), who: nameOf(m.author), place: grab.places.get(channel), text: messageText(m), reply }, block.seen);
          block.last = BigInt(m.id);
        }
        await pause(1000);
      }
    } catch (err) {
      problems.push(`Incomplete: ${err.message}`); // keep what was collected so far
    }
    const note = problems.map(p => `\n${p}`).join('');
    if (!blocks.length) return say(note.trim());
    download(new Blob([`Discord conversations around the chosen messages, up to 10 messages before and after each.${note}\n${ai.DATA}\n`,
      ...blocks.map(b => `\n######## Around G-${b.code}: ${b.asked.join(', ')} ########\n${b.text}`)], { type: 'text/plain' }),
      `Context ${[...new Set(blocks.map(b => `G-${b.code}`))].join(' ')}.txt`);
    say(`Saved the messages around ${blocks.reduce((sum, b) => sum + b.asked.length, 0)} of ${asked.length} numbers to your downloads.${note}`);
  });

  person.onkeydown = e => { if (e.key === 'Enter' && !save.disabled) save.click(); };

  const mount = () => document.body.append(host);
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
