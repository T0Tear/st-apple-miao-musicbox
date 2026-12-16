/**
 * @module src/ui/primitives/dom
 * @layer UI Presentation (Layer 5)
 * @responsibility 安全 DOM 构造器（零非授信 innerHTML）、跨主流浏览器（Chrome/Edge/Firefox/Safari/移动端 WebView）受控静态 SVG 解析缓存、按 Key 增量列表对账器
 * @dependencies None
 * @publicExports el, textNode, svgEl, clearChildren, replaceChildrenSafe, patchKeyedList
 */

const svgTemplateCache = new Map();

function getDoc() {
  if (typeof globalThis.document !== 'undefined' && globalThis.document) {
    return globalThis.document;
  }
  throw new Error('DOM Document is unavailable in current environment');
}

export function textNode(str) {
  return getDoc().createTextNode(str === undefined || str === null ? '' : String(str));
}

export function clearChildren(node) {
  if (!node) return;
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

export function replaceChildrenSafe(container, children) {
  if (!container) return;
  clearChildren(container);
  appendChildren(container, children);
}

function appendChildren(parent, children) {
  if (children === undefined || children === null || children === false) return;
  if (Array.isArray(children)) {
    for (let i = 0; i < children.length; i++) {
      appendChildren(parent, children[i]);
    }
    return;
  }
  if (typeof children === 'string' || typeof children === 'number') {
    parent.appendChild(textNode(String(children)));
    return;
  }
  if (children && typeof children === 'object' && typeof children.nodeType === 'number') {
    parent.appendChild(children);
  }
}

/**
 * 安全创建 DOM 元素：所有文本内容一律走 `createTextNode` / `textContent`，杜绝 XSS 注入
 */
export function el(tag, attrs = null, children = null) {
  const doc = getDoc();
  const node = doc.createElement(tag);

  if (attrs && typeof attrs === 'object') {
    const keys = Object.keys(attrs);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = attrs[k];
      if (v === undefined || v === null || v === false) continue;

      if (k === 'className' || k === 'class') {
        node.className = String(v);
      } else if (k === 'text') {
        node.textContent = String(v);
      } else if (k === 'style' && typeof v === 'object') {
        const sKeys = Object.keys(v);
        for (let si = 0; si < sKeys.length; si++) {
          const sk = sKeys[si];
          const sv = v[sk];
          if (sv !== undefined && sv !== null) {
            node.style[sk] = String(sv);
          }
        }
      } else if (k === 'style' && typeof v === 'string') {
        node.setAttribute('style', v);
      } else if (k === 'dataset' && typeof v === 'object') {
        const dKeys = Object.keys(v);
        for (let di = 0; di < dKeys.length; di++) {
          const dk = dKeys[di];
          const dv = v[dk];
          if (dv !== undefined && dv !== null && dv !== false) {
            const attrName = 'data-' + dk.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
            node.setAttribute(attrName, String(dv));
          }
        }
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (k === 'value' && (tag === 'input' || tag === 'textarea' || tag === 'select')) {
        node.value = String(v);
      } else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'multiple' || k === 'readOnly') {
        node[k] = Boolean(v);
      } else if (v === true) {
        node.setAttribute(k, '');
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }

  if (children !== undefined && children !== null) {
    appendChildren(node, children);
  }
  return node;
}

/**
 * 仅用于解析 `palettes.js` 中的静态内置 SVG 图标常量，带脚本与事件属性硬拦截，兼容 Safari/Firefox/旧版 WebView
 */
export function svgEl(trustedSvgMarkup) {
  const markup = String(trustedSvgMarkup || '').trim();
  if (!markup.startsWith('<svg') || /<script|on[a-z]+\s*=/i.test(markup)) {
    return el('span');
  }
  const doc = getDoc();
  let cached = svgTemplateCache.get(markup);
  if (!cached) {
    const tpl = doc.createElement('template');
    tpl.innerHTML = markup;
    cached = tpl.content ? tpl.content.firstElementChild : tpl.firstElementChild;
    if (!cached && typeof globalThis.DOMParser === 'function') {
      try {
        const withXmlns = markup.includes('xmlns=')
          ? markup
          : markup.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ');
        const parsed = new globalThis.DOMParser().parseFromString(withXmlns, 'image/svg+xml');
        if (parsed && parsed.documentElement && parsed.documentElement.tagName.toLowerCase() === 'svg') {
          cached = doc.importNode ? doc.importNode(parsed.documentElement, true) : parsed.documentElement;
        }
      } catch (_) {}
    }
    if (cached) {
      svgTemplateCache.set(markup, cached);
    }
  }
  return cached ? cached.cloneNode(true) : el('span');
}

/**
 * 按唯一 Key 对容器内的子元素执行增量对账（Keyed Reconciliation）
 */
export function patchKeyedList(container, items, getKey, createNode, updateNode) {
  if (!container) return;
  const list = Array.isArray(items) ? items : [];
  const existingByKey = new Map();

  for (let i = 0; i < container.children.length; i++) {
    const child = container.children[i];
    const k = child.getAttribute && child.getAttribute('data-am-key');
    if (k) existingByKey.set(k, child);
  }

  const nextKeys = new Set();
  const desiredNodes = [];

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const key = String(getKey(item, i));
    nextKeys.add(key);

    let node = existingByKey.get(key);
    if (node) {
      if (typeof updateNode === 'function') {
        updateNode(node, item, i);
      }
    } else {
      node = createNode(item, i);
      if (node && node.setAttribute) {
        node.setAttribute('data-am-key', key);
      }
    }
    if (node) desiredNodes.push(node);
  }

  existingByKey.forEach((oldNode, key) => {
    if (!nextKeys.has(key) && oldNode.parentNode === container) {
      container.removeChild(oldNode);
    }
  });

  // 移除没有 data-am-key 的残留占位（如空状态提示 .empty）
  for (let i = container.children.length - 1; i >= 0; i--) {
    const c = container.children[i];
    if (!c.getAttribute || !c.getAttribute('data-am-key')) {
      container.removeChild(c);
    }
  }

  for (let i = 0; i < desiredNodes.length; i++) {
    const desired = desiredNodes[i];
    const currentAtPos = container.children[i] || null;
    if (currentAtPos !== desired) {
      container.insertBefore(desired, currentAtPos);
    }
  }
}
