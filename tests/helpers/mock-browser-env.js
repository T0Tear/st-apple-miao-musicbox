/**
 * @module tests/helpers/mock-browser-env
 * @responsibility 纯 Node.js 零依赖浏览器 DOM / Shadow DOM / Web Audio / SillyTavern 宿主模拟测试基座，
 *   支持监听器计数审计（验证 destroy 零泄漏）、选择器匹配与双通道音频播放模拟
 */

class MockStyleDeclaration {
  constructor(owner) {
    this._owner = owner;
    this._props = new Map();
  }
  setProperty(name, val) {
    this._props.set(String(name), String(val));
  }
  getPropertyValue(name) {
    return this._props.get(String(name)) || '';
  }
  removeProperty(name) {
    this._props.delete(String(name));
  }
  get cssText() {
    const parts = [];
    for (const [k, v] of this._props.entries()) parts.push(`${k}:${v}`);
    for (const k of Object.keys(this)) {
      if (!k.startsWith('_') && typeof this[k] === 'string' && this[k]) {
        const kebab = k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        parts.push(`${kebab}:${this[k]}`);
      }
    }
    return parts.join(';');
  }
  set cssText(raw) {
    this._props.clear();
    String(raw || '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((pair) => {
        const idx = pair.indexOf(':');
        if (idx > 0) {
          const k = pair.slice(0, idx).trim();
          const v = pair.slice(idx + 1).trim();
          this._props.set(k, v);
          const camel = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this[camel] = v;
        }
      });
  }
}

class MockClassList {
  constructor(owner) {
    this._owner = owner;
    this._set = new Set();
  }
  _syncFromString(str) {
    this._set.clear();
    String(str || '')
      .split(/\s+/)
      .filter(Boolean)
      .forEach((c) => this._set.add(c));
  }
  _toString() {
    return Array.from(this._set).join(' ');
  }
  add(...tokens) {
    tokens.forEach((t) => {
      if (t) this._set.add(String(t));
    });
  }
  remove(...tokens) {
    tokens.forEach((t) => this._set.delete(String(t)));
  }
  contains(token) {
    return this._set.has(String(token));
  }
  toggle(token, force) {
    const t = String(token);
    const shouldHave = force !== undefined ? Boolean(force) : !this._set.has(t);
    if (shouldHave) this._set.add(t);
    else this._set.delete(t);
    return shouldHave;
  }
}

function matchesSingleSelector(node, sel) {
  if (!node || node.nodeType !== 1) return false;
  let s = sel.trim();
  if (!s) return false;

  // Handle attribute selectors [attr="val"] or [attr]
  const attrRegex = /\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g;
  let attrMatch;
  while ((attrMatch = attrRegex.exec(s)) !== null) {
    const attrName = attrMatch[1];
    const attrVal = attrMatch[2];
    if (!node.hasAttribute(attrName)) return false;
    if (attrVal !== undefined && node.getAttribute(attrName) !== attrVal) return false;
  }
  s = s.replace(attrRegex, '').trim();
  if (!s) return true;

  // Handle #id
  const idMatch = s.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (node.id !== idMatch[1]) return false;
    s = s.replace(idMatch[0], '');
  }

  // Handle .class1.class2
  const classMatches = s.match(/\.[a-zA-Z0-9_-]+/g);
  if (classMatches) {
    for (const cm of classMatches) {
      if (!node.classList.contains(cm.slice(1))) return false;
    }
    s = s.replace(/\.[a-zA-Z0-9_-]+/g, '');
  }

  s = s.trim();
  if (s && s !== '*') {
    if (node.tagName.toLowerCase() !== s.toLowerCase()) return false;
  }
  return true;
}

function matchesSelectorChain(node, fullSelector) {
  const groups = String(fullSelector || '')
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean);
  for (const grp of groups) {
    const parts = grp.split(/\s+/).filter(Boolean);
    if (parts.length === 1) {
      if (matchesSingleSelector(node, parts[0])) return true;
    } else if (parts.length > 1) {
      if (!matchesSingleSelector(node, parts[parts.length - 1])) continue;
      let cur = node.parentNode;
      let idx = parts.length - 2;
      while (cur && idx >= 0) {
        if (matchesSingleSelector(cur, parts[idx])) idx--;
        cur = cur.parentNode;
      }
      if (idx < 0) return true;
    }
  }
  return false;
}

export class MockEventTarget {
  constructor() {
    this._listeners = new Map();
  }
  addEventListener(type, fn, capture = false) {
    if (typeof fn !== 'function') return;
    const key = `${type}::${Boolean(capture)}`;
    if (!this._listeners.has(key)) this._listeners.set(key, new Set());
    this._listeners.get(key).add(fn);
  }
  removeEventListener(type, fn, capture = false) {
    const key = `${type}::${Boolean(capture)}`;
    const set = this._listeners.get(key);
    if (set) {
      set.delete(fn);
      if (set.size === 0) this._listeners.delete(key);
    }
  }
  totalListenerCount() {
    let n = 0;
    for (const s of this._listeners.values()) n += s.size;
    return n;
  }
  dispatchEvent(ev) {
    if (!ev.target) ev.target = this;
    for (const cap of [true, false]) {
      const key = `${ev.type}::${cap}`;
      const set = this._listeners.get(key);
      if (set) {
        for (const fn of Array.from(set)) {
          fn.call(this, ev);
          if (ev._immediateStopped) return !ev.defaultPrevented;
        }
      }
    }
    if (ev.bubbles !== false && this.parentNode && typeof this.parentNode.dispatchEvent === 'function') {
      if (!ev._propagationStopped) {
        this.parentNode.dispatchEvent(ev);
      }
    }
    return !ev.defaultPrevented;
  }
}

export class MockTextNode {
  constructor(text) {
    this.nodeType = 3;
    this.nodeValue = String(text ?? '');
    this.parentNode = null;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v ?? '');
  }
  cloneNode() {
    return new MockTextNode(this.nodeValue);
  }
}

export class MockElement extends MockEventTarget {
  constructor(tagName, ownerDocument) {
    super();
    this.nodeType = 1;
    this.tagName = String(tagName || 'DIV').toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this.style = new MockStyleDeclaration(this);
    this.classList = new MockClassList(this);
    this.shadowRoot = null;
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.selected = false;
    this.dataset = new Proxy(
      {},
      {
        get: (_, prop) => {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
          return this.getAttribute(attr) ?? undefined;
        },
        set: (_, prop, val) => {
          const attr = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
          this.setAttribute(attr, String(val));
          return true;
        }
      }
    );
  }

  get id() {
    return this._attrs.get('id') || '';
  }
  set id(v) {
    if (v === '' || v === null || v === undefined) this._attrs.delete('id');
    else this._attrs.set('id', String(v));
  }

  get className() {
    return this.classList._toString();
  }
  set className(v) {
    this.classList._syncFromString(v);
    this._attrs.set('class', this.classList._toString());
  }

  get children() {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get firstElementChild() {
    return this.children[0] || null;
  }

  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.childNodes.forEach((c) => { c.parentNode = null; });
    this.childNodes = [];
    const s = String(v ?? '');
    if (s.length > 0) {
      this.appendChild(new MockTextNode(s));
    }
  }

  get innerHTML() {
    return this._rawInnerHtml || this.textContent;
  }
  set innerHTML(html) {
    this._rawInnerHtml = String(html ?? '');
    this.childNodes.forEach((c) => { c.parentNode = null; });
    this.childNodes = [];
    const trimmed = this._rawInnerHtml.trim();
    if (trimmed.startsWith('<svg')) {
      const svgNode = new MockElement('svg', this.ownerDocument);
      svgNode._rawInnerHtml = trimmed;
      this.appendChild(svgNode);
    } else if (trimmed) {
      this.appendChild(new MockTextNode(trimmed));
    }
  }

  setAttribute(name, val) {
    const k = String(name);
    const v = String(val);
    if (k === 'class') {
      this.classList._syncFromString(v);
    } else if (k === 'style') {
      this.style.cssText = v;
    } else if (k === 'value') {
      this.value = v;
    }
    this._attrs.set(k, v);
  }
  getAttribute(name) {
    const k = String(name);
    if (k === 'class') return this.className;
    if (k === 'style') return this.style.cssText;
    return this._attrs.has(k) ? this._attrs.get(k) : null;
  }
  hasAttribute(name) {
    if (name === 'class') return this.className.length > 0;
    return this._attrs.has(String(name));
  }
  removeAttribute(name) {
    const k = String(name);
    if (k === 'class') this.classList._syncFromString('');
    this._attrs.delete(k);
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  replaceChildren(...nodes) {
    this.childNodes.forEach((c) => { c.parentNode = null; });
    this.childNodes = [];
    for (const n of nodes) {
      if (n === null || n === undefined) continue;
      if (typeof n === 'string' || typeof n === 'number') {
        this.appendChild(new MockTextNode(String(n)));
      } else {
        this.appendChild(n);
      }
    }
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  insertBefore(newNode, refNode) {
    if (!refNode) return this.appendChild(newNode);
    if (newNode === refNode) return newNode;
    if (newNode.parentNode && typeof newNode.parentNode.removeChild === 'function') {
      newNode.parentNode.removeChild(newNode);
    }
    const idx = this.childNodes.indexOf(refNode);
    newNode.parentNode = this;
    if (idx >= 0) this.childNodes.splice(idx, 0, newNode);
    else this.childNodes.push(newNode);
    return newNode;
  }
  insertAdjacentElement(pos, elNode) {
    if (pos === 'afterend' && this.parentNode) {
      const siblings = this.parentNode.childNodes;
      const idx = siblings.indexOf(this);
      const next = siblings[idx + 1] || null;
      this.parentNode.insertBefore(elNode, next);
      return elNode;
    }
    return this.appendChild(elNode);
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  cloneNode(deep = false) {
    const copy = new MockElement(this.tagName, this.ownerDocument);
    for (const [k, v] of this._attrs.entries()) copy.setAttribute(k, v);
    copy._rawInnerHtml = this._rawInnerHtml;
    if (deep) {
      for (const c of this.childNodes) {
        copy.appendChild(c.cloneNode(true));
      }
    }
    return copy;
  }
  attachShadow() {
    const sr = new MockElement('#shadow-root', this.ownerDocument);
    sr.activeElement = null;
    this.shadowRoot = sr;
    return sr;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 320, bottom: 48, width: 320, height: 48 };
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (matchesSelectorChain(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (matchesSelectorChain(child, selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  querySelectorAll(selector) {
    const results = [];
    const walk = (parent) => {
      for (const child of parent.children) {
        if (matchesSelectorChain(child, selector)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }
  click() {
    const ev = {
      type: 'click',
      target: this,
      bubbles: true,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this._propagationStopped = true; },
      stopImmediatePropagation() { this._immediateStopped = true; this._propagationStopped = true; }
    };
    this.dispatchEvent(ev);
  }
  focus() {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  }
  select() {}
  scrollIntoView() {}
}

class MockTemplateElement extends MockElement {
  constructor(ownerDocument) {
    super('TEMPLATE', ownerDocument);
    this.content = new MockElement('#document-fragment', ownerDocument);
  }
  get innerHTML() {
    return this.content.innerHTML;
  }
  set innerHTML(v) {
    this.content.innerHTML = v;
  }
}

export class MockAudioElement extends MockEventTarget {
  constructor(src = '') {
    super();
    this.src = src;
    this.volume = 1;
    this.muted = false;
    this.paused = true;
    this.currentTime = 0;
    this.duration = 120;
    this.error = null;
    this.preload = 'auto';
    this.buffered = {
      length: 1,
      start: () => 0,
      end: () => 120
    };
  }
  load() {}
  async play() {
    this.paused = false;
    this.dispatchEvent({ type: 'playing', bubbles: false });
  }
  pause() {
    this.paused = true;
    this.dispatchEvent({ type: 'pause', bubbles: false });
  }
  removeAttribute(attr) {
    if (attr === 'src') this.src = '';
  }
}

export class MockAudioContext {
  constructor() {
    this.state = 'running';
    this.currentTime = 0;
    this.destination = {};
  }
  createGain() {
    return {
      gain: {
        value: 1,
        setValueAtTime(v) { this.value = v; },
        cancelScheduledValues() {}
      },
      connect() {},
      disconnect() {}
    };
  }
  createBuffer(channels = 2, length = 22050, sampleRate = 44100) {
    return {
      numberOfChannels: channels,
      length,
      sampleRate,
      duration: length / sampleRate
    };
  }
  createBufferSource() {
    return {
      buffer: null,
      loop: false,
      onended: null,
      connect() {},
      disconnect() {},
      start() {},
      stop() {
        if (typeof this.onended === 'function') this.onended();
      }
    };
  }
  async resume() {
    this.state = 'running';
  }
  async close() {
    this.state = 'closed';
  }
  async decodeAudioData(arrayBuffer, onOk, onErr) {
    if (!arrayBuffer || arrayBuffer.byteLength < 8) {
      const err = new Error('Invalid audio data');
      if (onErr) onErr(err);
      throw err;
    }
    const buf = {
      duration: 95.5,
      numberOfChannels: 2,
      sampleRate: 44100,
      length: Math.round(95.5 * 44100)
    };
    if (onOk) onOk(buf);
    return buf;
  }
}

export function installMockBrowserEnv(stOverrides = {}) {
  const docTarget = new MockEventTarget();
  const winTarget = new MockEventTarget();

  const documentObj = Object.assign(docTarget, {
    readyState: 'complete',
    hidden: false,
    visibilityState: 'visible',
    activeElement: null,
    createElement(tag) {
      if (String(tag).toLowerCase() === 'template') {
        return new MockTemplateElement(documentObj);
      }
      if (String(tag).toLowerCase() === 'audio') {
        return new MockAudioElement();
      }
      return new MockElement(tag, documentObj);
    },
    createTextNode(txt) {
      return new MockTextNode(txt);
    },
    getElementById(id) {
      if (!id) return null;
      return documentObj.documentElement.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return documentObj.documentElement.querySelector(sel);
    },
    querySelectorAll(sel) {
      return documentObj.documentElement.querySelectorAll(sel);
    }
  });

  const htmlEl = new MockElement('HTML', documentObj);
  htmlEl.clientWidth = 390;
  htmlEl.clientHeight = 844;
  const headEl = new MockElement('HEAD', documentObj);
  const bodyEl = new MockElement('BODY', documentObj);

  // SillyTavern host anchor nodes
  const chatEl = new MockElement('DIV', documentObj);
  chatEl.id = 'chat';
  const sendFormEl = new MockElement('FORM', documentObj);
  sendFormEl.id = 'send_form';
  const extSettingsEl = new MockElement('DIV', documentObj);
  extSettingsEl.id = 'extensions_settings2';
  const wandMenuEl = new MockElement('DIV', documentObj);
  wandMenuEl.id = 'extensionsMenu';

  bodyEl.appendChild(chatEl);
  bodyEl.appendChild(sendFormEl);
  bodyEl.appendChild(extSettingsEl);
  bodyEl.appendChild(wandMenuEl);
  htmlEl.appendChild(headEl);
  htmlEl.appendChild(bodyEl);

  documentObj.documentElement = htmlEl;
  documentObj.head = headEl;
  documentObj.body = bodyEl;

  // SillyTavern EventSource mock
  const stListeners = new Map();
  const eventSource = {
    on(evt, fn) {
      if (!stListeners.has(evt)) stListeners.set(evt, new Set());
      stListeners.get(evt).add(fn);
    },
    removeListener(evt, fn) {
      const s = stListeners.get(evt);
      if (s) {
        s.delete(fn);
        if (s.size === 0) stListeners.delete(evt);
      }
    },
    emit(evt, payload) {
      const s = stListeners.get(evt);
      if (s) {
        for (const fn of Array.from(s)) fn(payload);
      }
    },
    listenerCount() {
      let total = 0;
      for (const s of stListeners.values()) total += s.size;
      return total;
    }
  };

  const stPrompts = new Map();
  const stContext = Object.assign(
    {
      chat: [],
      chatId: 'chat_test_001',
      characterId: 0,
      characters: [
        {
          name: '爱丽丝',
          avatar: 'alice.png',
          data: {
            extensions: {}
          }
        },
        {
          name: '塞拉菲娜',
          avatar: 'seraphina.png',
          data: {
            extensions: {}
          }
        }
      ],
      groups: [],
      groupId: null,
      chatMetadata: { variables: {} },
      extensionSettings: {},
      eventSource,
      eventTypes: {
        APP_READY: 'app_ready',
        CHARACTER_FIRST_LOAD: 'character_first_load',
        SETTINGS_LOADED_AFTER: 'settings_loaded_after',
        CHAT_CHANGED: 'chat_id_changed',
        GROUP_UPDATED: 'group_updated',
        CHARACTER_MESSAGE_RENDERED: 'character_message_rendered',
        USER_MESSAGE_RENDERED: 'user_message_rendered',
        MESSAGE_SWIPED: 'message_swiped',
        MESSAGE_EDITED: 'message_edited',
        MESSAGE_DELETED: 'message_deleted',
        CHARACTER_DELETED: 'character_deleted'
      },
      getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'test_csrf' }),
      setExtensionPrompt: (key, val) => {
        if (!val) stPrompts.delete(key);
        else stPrompts.set(key, val);
      },
      writeExtensionField: async (charId, fieldKey, val) => {
        const ch = stContext.characters[charId];
        if (ch) {
          ch.data = ch.data || {};
          ch.data.extensions = ch.data.extensions || {};
          if (val === null) delete ch.data.extensions[fieldKey];
          else ch.data.extensions[fieldKey] = val;
        }
      },
      saveSettingsDebounced: () => {}
    },
    stOverrides
  );

  const visualViewport = Object.assign(new MockEventTarget(), {
    width: 390,
    height: 844
  });

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.connected = false;
    }
    observe() {
      this.connected = true;
    }
    disconnect() {
      this.connected = false;
    }
  }

  const windowObj = Object.assign(winTarget, {
    document: documentObj,
    innerWidth: 390,
    innerHeight: 844,
    visualViewport,
    location: {
      origin: 'http://127.0.0.1:8000',
      href: 'http://127.0.0.1:8000/',
      reload: () => {}
    },
    CSS: {
      escape: (s) => String(s).replace(/["\\]/g, '\\$&')
    },
    getComputedStyle: () => ({
      color: 'rgb(243, 244, 248)',
      backgroundColor: 'rgb(23, 25, 38)',
      borderColor: 'rgba(255, 255, 255, 0.14)',
      borderBottomColor: 'rgb(139, 92, 246)',
      getPropertyValue: () => ''
    }),
    MutationObserver: MockMutationObserver,
    AudioContext: MockAudioContext,
    Audio: MockAudioElement,
    SillyTavern: {
      getContext: () => stContext
    }
  });

  globalThis.__AM_SKIP_AUTO_BOOT__ = true;
  globalThis.window = windowObj;
  globalThis.document = documentObj;
  globalThis.MutationObserver = MockMutationObserver;
  globalThis.AudioContext = MockAudioContext;
  globalThis.Audio = MockAudioElement;
  if (!globalThis.navigator) {
    globalThis.navigator = {};
  }

  if (typeof URL.createObjectURL !== 'function') {
    let blobSeq = 1;
    URL.createObjectURL = () => `blob:http://127.0.0.1:8000/mock_${blobSeq++}`;
    URL.revokeObjectURL = () => {};
  }

  return {
    window: windowObj,
    document: documentObj,
    stContext,
    stPrompts,
    eventSource,
    cleanup() {
      delete globalThis.window;
      delete globalThis.document;
      delete globalThis.MutationObserver;
      delete globalThis.AudioContext;
      delete globalThis.Audio;
    }
  };
}

/**
 * 构造具有合法 MP3 ID3v2 魔数头的模拟音频字节数组（通过二进制内容嗅探器验证）
 */
export function makeValidMp3Bytes(byteLength = 512) {
  const bytes = new Uint8Array(Math.max(256, byteLength));
  // 'ID3' header + version 3.0
  bytes[0] = 0x49;
  bytes[1] = 0x44;
  bytes[2] = 0x33;
  bytes[3] = 0x03;
  bytes[4] = 0x00;
  for (let i = 10; i < bytes.length; i++) {
    bytes[i] = (i * 31) & 0xff;
  }
  return bytes;
}
