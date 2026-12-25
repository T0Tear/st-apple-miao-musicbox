/**
 * @module src/integrations/chat-chip-decorator
 * @layer Host Integrations (Layer 4)
 * @responsibility 聊天楼层 `[BGM: 曲目名]` 胶囊可视化渲染器（支持 card 精美胶囊 / hide 隐藏 / raw 原始文本，点击即刻回听）
 * @dependencies (none)
 * @publicExports CHAT_CHIP_STYLE_ID, createChatChipDecorator
 */

export const CHAT_CHIP_STYLE_ID = 'st-bgm-studio-chat-chip-style';

export function createChatChipDecorator({
  store,
  getChipColorScheme,
  onBindIframeUnlockTargets,
  getEffectivePoolAsync,
  getCharacterTracksAsync,
  findTrackByWantedTag,
  playTrack,
  stopPlayback,
  unlockDecks,
  notify
}) {
  let chatObserver = null;
  let debounceTimer = null;
  let unhookClick = null;
  let unhookVis = null;
  let pendingHiddenDecorate = false;
  const dirtyMesBlocks = new Set();

  function injectChatChipStyles() {
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    if (!doc || !doc.head) return;
    const prev = doc.getElementById(CHAT_CHIP_STYLE_ID);
    if (prev) prev.remove();

    const st = store.getState();
    const scheme = getChipColorScheme
      ? getChipColorScheme()
      : { accentSoft: 'rgba(139,92,246,0.23)', accentFg: '#ddd6fe', accent: '#8b5cf6' };
    const isHideMode = st.settings.tagDisplayMode === 'hide';

    const styleEl = doc.createElement('style');
    styleEl.id = CHAT_CHIP_STYLE_ID;
    styleEl.textContent = isHideMode
      ? '.stbgm-floor-chip { display: none !important; }'
      : [
          `.stbgm-floor-chip { display: inline-flex; align-items: center; gap: 4px; margin: 2px 4px; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; background: ${scheme.accentSoft}; color: ${scheme.accentFg}; border: 1px solid ${scheme.accent}; cursor: pointer; user-select: none; vertical-align: baseline; transition: transform 0.15s, filter 0.15s; }`,
          '.stbgm-floor-chip:hover { transform: translateY(-1px); filter: brightness(1.12); }'
        ].join('\n');
    doc.head.appendChild(styleEl);
  }

  function decorateChatMessageTags(onlyDirty = false) {
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    if (!doc || typeof doc.querySelectorAll !== 'function') return;
    if (doc.hidden) {
      if (!onlyDirty) dirtyMesBlocks.clear();
      pendingHiddenDecorate = true;
      return;
    }

    const mode = store.getState().settings.tagDisplayMode;
    let mesBlocks = null;
    if (onlyDirty && dirtyMesBlocks.size > 0) {
      mesBlocks = Array.from(dirtyMesBlocks);
      dirtyMesBlocks.clear();
    } else {
      dirtyMesBlocks.clear();
      mesBlocks = doc.querySelectorAll('#chat .mes_text');
    }
    if (!mesBlocks || mesBlocks.length === 0) return;

    if (mode === 'raw') {
      mesBlocks.forEach((block) => {
        block.__stbgmLastCleanTxt = undefined;
        const chips = block.querySelectorAll('.stbgm-floor-chip[data-stbgm-raw]');
        chips.forEach((chip) => {
          const rawTxt = chip.getAttribute('data-stbgm-raw') || '';
          if (chip.parentNode) chip.parentNode.replaceChild(doc.createTextNode(rawTxt), chip);
        });
      });
      return;
    }

    const tagRegex = /(?:\[BGM(?:_MOOD)?\s*[:：]\s*([^\]\n]+)\]|【BGM(?:_MOOD)?\s*[:：]\s*([^】\n]+)】|<bgm>\s*([^<\n]+)\s*<\/bgm>)/gi;

    mesBlocks.forEach((block) => {
      const txt = block.textContent;
      if (!txt || block.__stbgmLastCleanTxt === txt) return;
      if (!/(?:BGM|<bgm)/i.test(txt)) {
        block.__stbgmLastCleanTxt = txt;
        return;
      }
      if (typeof doc.createTreeWalker !== 'function' || typeof globalThis.NodeFilter === 'undefined') return;
      const walker = doc.createTreeWalker(block, globalThis.NodeFilter.SHOW_TEXT, null);
      const targetNodes = [];
      let node;
      while ((node = walker.nextNode())) {
        const parentTag = node.parentElement ? node.parentElement.tagName : '';
        if (parentTag === 'CODE' || parentTag === 'PRE' || parentTag === 'SCRIPT' || parentTag === 'STYLE' || parentTag === 'TEXTAREA') {
          continue;
        }
        if (node.parentElement && node.parentElement.classList && node.parentElement.classList.contains('stbgm-floor-chip')) {
          continue;
        }
        tagRegex.lastIndex = 0;
        if (tagRegex.test(node.nodeValue)) targetNodes.push(node);
      }

      targetNodes.forEach((txtNode) => {
        const raw = txtNode.nodeValue;
        tagRegex.lastIndex = 0;
        const frag = doc.createDocumentFragment();
        let lastIdx = 0;
        let m;
        while ((m = tagRegex.exec(raw)) !== null) {
          if (m.index > lastIdx) frag.appendChild(doc.createTextNode(raw.slice(lastIdx, m.index)));
          const valName = (m[1] || m[2] || m[3] || '').trim();
          if (valName) {
            const span = doc.createElement('span');
            span.className = 'stbgm-floor-chip';
            span.setAttribute('data-stbgm-name', valName);
            span.setAttribute('data-stbgm-raw', m[0]);
            span.title = `点击回听此楼层配乐：${valName}`;
            // 纯 textContent 渲染，100% 免疫聊天楼层标签 XSS
            span.textContent = `💿 ${valName}`;
            frag.appendChild(span);
          }
          lastIdx = m.index + m[0].length;
        }
        if (lastIdx < raw.length) frag.appendChild(doc.createTextNode(raw.slice(lastIdx)));
        if (txtNode.parentNode) txtNode.parentNode.replaceChild(frag, txtNode);
      });
    });
  }

  function mount() {
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    const win = typeof globalThis.window !== 'undefined' ? globalThis.window : null;
    if (!doc || !win) return;

    injectChatChipStyles();

    const onFloorChipClick = async (ev) => {
      const chip = ev.target && ev.target.closest ? ev.target.closest('.stbgm-floor-chip') : null;
      if (!chip) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (unlockDecks) unlockDecks();
      const wanted = (chip.getAttribute('data-stbgm-name') || '').trim().toLowerCase();
      if (!wanted) return;
      if (/^(stop|off|none|静音|停止|关闭)$/.test(wanted)) {
        if (stopPlayback) stopPlayback(true);
        return;
      }
      const pool = await getEffectivePoolAsync();
      let found = findTrackByWantedTag(pool, wanted);
      if (!found && typeof getCharacterTracksAsync === 'function') {
        const charPool = await getCharacterTracksAsync();
        if (Array.isArray(charPool) && charPool.length > 0) {
          found = findTrackByWantedTag(charPool, wanted);
        }
      }
      if (found) {
        await playTrack(found, '楼层回听', { forceReplay: true, skipFloorRecord: true });
      } else if (notify) {
        notify(`当前可用曲库中未找到匹配曲目：${chip.getAttribute('data-stbgm-name')}`, 'warning');
      }
    };

    doc.addEventListener('click', onFloorChipClick, true);
    unhookClick = () => doc.removeEventListener('click', onFloorChipClick, true);

    const onVisChange = () => {
      if (!doc.hidden && pendingHiddenDecorate) {
        pendingHiddenDecorate = false;
        decorateChatMessageTags(true);
      }
    };
    doc.addEventListener('visibilitychange', onVisChange);
    unhookVis = () => doc.removeEventListener('visibilitychange', onVisChange);

    if (typeof win.MutationObserver === 'function') {
      let currentChatRoot = doc.getElementById('chat') || doc.body;
      if (currentChatRoot) {
        chatObserver = new win.MutationObserver((records) => {
          const exactChatEl = doc.getElementById('chat');
          if (exactChatEl && currentChatRoot !== exactChatEl && chatObserver) {
            try {
              chatObserver.disconnect();
              chatObserver.observe(exactChatEl, { childList: true, subtree: true });
              currentChatRoot = exactChatEl;
            } catch (_) {}
          }
          if (store.getState().settings.tagDisplayMode === 'raw') return;
          if (Array.isArray(records)) {
            for (let i = 0; i < records.length; i++) {
              const rec = records[i];
              const t = rec && rec.target;
              const elTarget = t && t.nodeType === 1 ? t : (t && t.parentElement ? t.parentElement : null);
              if (elTarget && typeof elTarget.closest === 'function') {
                const hitMes = elTarget.closest('.mes_text');
                if (hitMes) {
                  dirtyMesBlocks.add(hitMes);
                  continue;
                }
              }
              if (elTarget && typeof elTarget.querySelectorAll === 'function' && rec.addedNodes && rec.addedNodes.length > 0) {
                const nested = elTarget.querySelectorAll('.mes_text');
                for (let j = 0; j < nested.length; j++) dirtyMesBlocks.add(nested[j]);
              }
            }
          }
          if (doc.hidden) {
            pendingHiddenDecorate = true;
            return;
          }
          if (debounceTimer) return;
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            decorateChatMessageTags(true);
          }, 240);
        });
        chatObserver.observe(currentChatRoot, { childList: true, subtree: true });
      }
    }
  }

  function destroy() {
    pendingHiddenDecorate = false;
    if (unhookVis) {
      unhookVis();
      unhookVis = null;
    }
    if (unhookClick) {
      unhookClick();
      unhookClick = null;
    }
    if (chatObserver) {
      try { chatObserver.disconnect(); } catch (_) {}
      chatObserver = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    const doc = typeof globalThis.document !== 'undefined' ? globalThis.document : null;
    if (doc) {
      const s = doc.getElementById(CHAT_CHIP_STYLE_ID);
      if (s) s.remove();
    }
  }

  return {
    mount,
    destroy,
    injectChatChipStyles,
    decorateChatMessageTags
  };
}
