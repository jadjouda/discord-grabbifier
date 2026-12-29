(() => {
  const makeDocx = DMT_docx;
  delete window.DMT_docx;
  const realFetch = window.fetch;

  // ---- Sign-in: reuse the header Discord's own page sends. Kept in this variable only, sent only to discord.com. ----
  let token = null;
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
    if (/^authorization$/i.test(name) && isApi(xhrUrls.get(this))) token = value;
    return setRequestHeader.apply(this, arguments);
  };
  window.fetch = function (input, init) {
    try {
      const auth = new Headers(init?.headers ?? input?.headers).get('authorization');
      if (auth && isApi(input?.url ?? input)) token = auth;
    } catch { /* never break Discord's own request */ }
    return realFetch.apply(this, arguments);
  };

  // ---- Discord API ----
  let job = null; // AbortController of the running job
  const sleep = ms => new Promise((resolve, reject) => {
    const { signal } = job;
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });

  class ApiError extends Error {
    constructor(status, body) {
      super(body?.message || `Discord answered with error ${status}`);
      this.status = status;
    }
  }

  // Wait only as long as Discord's rate-limit headers ask. Without headers, use the fixed pause. Each refusal adds a delay, and each success takes a little back.
  let limits = null, slowdown = 0;
  const pause = fixed => {
    const left = limits?.get('x-ratelimit-remaining'), reset = Number(limits?.get('x-ratelimit-reset-after'));
    const wait = left == null || !(reset >= 0) ? fixed : Number(left) > 0 ? 250 : Math.max(250, reset * 1000);
    return sleep(wait + slowdown);
  };

  async function api(method, path) {
    for (let failures = 0; ;) {
      job.signal.throwIfAborted();
      if (!token) throw new Error('Not connected yet. Log in, reload this Discord tab and try again.');
      let res;
      try {
        res = await realFetch(`/api/v9${path}`, { method, headers: { Authorization: token }, signal: job.signal });
      } catch (err) {
        job.signal.throwIfAborted();
        if (++failures > 5) throw err;
        await sleep(2000 * failures);
        continue;
      }
      limits = res.headers;
      if (res.ok && res.status !== 202) slowdown *= 0.97;
      if (res.status === 204) return null;
      const body = await res.json().catch(() => null);
      if (res.status === 429 || res.status === 202) { // slow down, or search index still being built
        const seconds = body?.retry_after || Number(res.headers.get('retry-after')) || 3;
        if (res.status === 429) {
          slowdown += 500;
          console.info(`Grabbifier: Discord asked to wait ${seconds}s (${res.headers.get('x-ratelimit-scope') ?? 'no scope'}), extra delay now ${Math.round(slowdown)}ms`);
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

  const search = (scope, params) => api('GET',
    `/${scope.dm ? 'channels' : 'guilds'}/${scope.id}/messages/search?` +
    new URLSearchParams({ include_nsfw: true, sort_by: 'timestamp', ...params }));

  // Yields pages of one author's messages. Pages by message ID because offsets stop at 9,975.
  async function* pages(scope, authorId, order, cursor) {
    const key = order === 'asc' ? 'min_id' : 'max_id';
    for (let empty = 0; ;) {
      const data = await search(scope, { author_id: authorId, sort_order: order, ...(cursor && { [key]: cursor }) });
      const hits = data.messages.map(group => group.find(m => m.hit) ?? group[0])
        .filter(m => m.author.id === authorId);
      if (!hits.length) {
        // Discord sometimes returns an empty page while more results exist.
        if (!data.total_results || ++empty > 3) {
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
      await pause(1500);
    }
  }

  // One-to-one DMs: reading the history gives 100 messages per request, and search only 25.
  async function* dmPages(scope, authorId) {
    for (let after = '0'; ;) {
      const messages = await api('GET', `/channels/${scope.id}/messages?limit=100&after=${after}`);
      if (!messages.length) return;
      messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      const hits = messages.filter(m => m.author.id === authorId);
      if (hits.length) yield { hits, threads: [] };
      after = messages.at(-1).id;
      await pause(1000);
    }
  }

  const nameOf = u => u.global_name ? `${u.global_name} (${u.username})` : u.username;
  const dmName = c => c.name || c.recipients.map(nameOf).join(', ') || 'Unnamed group';
  const snowflakeNow = () => String(BigInt(Date.now() - 1420070400000) << 22n);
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
    button, input, select { font: inherit; color: inherit; border-radius: 10px; border: 1px solid transparent; padding: 10px 12px; transition: background .12s, border-color .12s; }
    button { cursor: pointer; background: var(--field); border-color: var(--line); font-weight: 500; }
    button:hover:enabled { background: #30333b; } button:active:enabled { transform: scale(.98); }
    button:disabled, select:disabled, input:disabled { opacity: .45; cursor: default; }
    :focus-visible { outline: 2px solid var(--gold); outline-offset: 2px; }
    input:not([type=checkbox]), select { width: 100%; background: var(--field); border-color: #6f737f; }
    input:not([type=checkbox]):focus { border-color: var(--gold); outline: 0; } input::placeholder { color: #989ca8; }
    input[type=checkbox] { margin: 0; width: 17px; height: 17px; flex: none; accent-color: var(--gold); }
    .main, .danger { width: 100%; font-weight: 650; border: 0; padding: 12px; color: var(--ink); }
    .main { background: var(--gold); } .main:hover:enabled { background: #ffd866; }
    .danger { background: var(--red); } .danger:hover:enabled { background: #ff8b80; }
    p { margin: 0; color: var(--soft); } h2 { font-size: 23px; font-weight: 850; letter-spacing: -.02em; line-height: 1; margin: -8px 0 0; flex: 1; }
    header { position: relative; display: flex; align-items: center; height: 84px; padding: 0 12px 0 104px; margin-bottom: 16px; background: var(--gold); color: var(--ink); flex: none; }
    header::after { content: ''; position: absolute; inset: auto 0 0; height: 8px; background: repeating-linear-gradient(-45deg, var(--ink) 0 10px, var(--gold) 10px 20px); }
    header svg { position: absolute; left: 18px; top: 0; width: 72px; height: 72px; overflow: visible; }
    header .left, header .right { transform-box: view-box; transform-origin: 64px 36px; }
    .busy header svg { animation: drop 1.4s ease-in-out infinite; }
    .busy header .left { animation: gripLeft 1.4s ease-in-out infinite; } .busy header .right { animation: gripRight 1.4s ease-in-out infinite; }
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
    @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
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

  const footer = h('footer', { hidden: true }, bar, status, stop);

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

  const collectTab = h('section', { id: 'collect' },
    h('label', { className: 'field', htmlFor: 'person', textContent: 'Exact username or user ID' }), person,
    h('div', { className: 'row' }, recent, people, pick), save);
  const deleteTab = h('section', { id: 'delete', hidden: true },
    list, count, confirmBox);
  const tabs = [['Grab messages', collectTab], ['Delete mine', deleteTab]].map(([textContent, section]) => {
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
    h('nav', { role: 'tablist' }, ...tabs), collectTab, deleteTab, footer);
  showTab(collectTab);
  root.append(panel);
  // Sent by background.js when the toolbar icon is clicked. Cancelling the event tells it the panel is here.
  window.addEventListener('discord-grabbifier-toggle', e => {
    e.preventDefault();
    panel.hidden = !panel.hidden;
    if (!panel.hidden && !collectTab.hidden) person.focus();
  });
  // Discord moves focus to its chat box when it sees key presses.
  for (const type of ['keydown', 'keypress', 'keyup', 'paste']) host.addEventListener(type, e => e.stopPropagation());

  const boxes = () => [...list.querySelectorAll('input')];
  let counted = null; // what the confirmation covers: { me, scopes, before }
  const resetConfirm = () => { counted = null; confirmBox.hidden = true; confirmText.value = ''; refresh(); };
  function refresh() {
    const busy = Boolean(job);
    for (const el of [count, recent, people, pick, person, confirmText, ...boxes()]) el.disabled = busy;
    del.disabled = busy || !counted || confirmText.value.trim() !== 'DELETE';
    save.disabled = busy || !person.value.trim();
    stop.hidden = !busy;
    panel.classList.toggle('busy', busy);
  }
  confirmText.oninput = person.oninput = refresh;

  async function run(task) {
    if (job) return;
    job = new AbortController();
    slowdown = 0;
    refresh();
    try { await task(); }
    catch (err) { say(err.message); }
    finally { job = null; refresh(); }
  }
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
    const before = snowflakeNow(); // anything sent after this count is left alone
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

  save.onclick = () => run(async () => {
    const chat = openChat(), scope = await scopeOf(chat);
    const target = await findPerson(person.value.trim(), chat, scope);
    const channels = new Map();
    if (!scope.dm) for (const c of await api('GET', `/guilds/${scope.id}/channels`)) channels.set(c.id, c.name);
    const entries = [];
    let problem = '';
    try {
      const recentPages = [{ at: Date.now(), count: 0 }]; // the time left follows the last 20 pages
      let total = 0;
      for await (const { hits, threads, left } of scope.recipients?.length === 1 ? dmPages(scope, target.id) : pages(scope, target.id, 'asc')) {
        total ||= left ?? 0;
        target.name = nameOf(hits[0].author);
        for (const t of threads) channels.set(t.id, t.name);
        for (const m of hits) entries.push({
          time: new Date(m.timestamp).toLocaleString(),
          place: scope.dm ? '' : `#${channels.get(m.channel_id) ?? m.channel_id}`,
          text: messageText(m),
          url: `https://discord.com/channels/${scope.dm ? '@me' : scope.id}/${m.channel_id}/${m.id}`,
        });
        recentPages.push({ at: Date.now(), count: entries.length });
        if (recentPages.length > 21) recentPages.shift();
        const [from] = recentPages;
        const minutes = Math.ceil((Date.now() - from.at) / (entries.length - from.count) * (total - entries.length) / 60000);
        say(`Grabbed ${entries.length.toLocaleString()} ${total ? `of about ${total.toLocaleString()} ` : ''}messages from ${target.name}…` +
          (entries.length >= 100 && minutes > 0 ? `\nAbout ${minutes} min left. Stop saves what you have so far.` : ''), total ? entries.length / total : undefined);
      }
    } catch (err) {
      problem = err.message; // keep what was collected so far
    }
    if (!entries.length) return say(problem || `No messages from ${target.name} found in ${scope.name}.`);
    const note = problem ? `\nIncomplete: ${problem}` : '';
    const blob = await makeDocx(`Messages from ${target.name}`,
      `${scope.name}\n${entries.length.toLocaleString()} messages, oldest first. Saved ${new Date().toLocaleString()}.${note}`, entries);
    const url = URL.createObjectURL(blob);
    h('a', { href: url, download: `${target.name} - ${scope.name}`.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 120) + '.docx' }).click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    say(`Grabbed ${entries.length.toLocaleString()} messages to your downloads.${note}`);
  });

  person.onkeydown = e => { if (e.key === 'Enter' && !save.disabled) save.click(); };

  const mount = () => document.body.append(host);
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
