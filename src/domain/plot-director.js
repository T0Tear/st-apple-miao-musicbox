/**
 * @module src/domain/plot-director
 * @layer Domain Services (Layer 3B)
 * @responsibility 三级剧情配乐联动引擎（1. 显式 [BGM:] 标签 -> 2. 状态栏 & MVU 变量表达式 -> 3. 零 Token 关键词情绪感应）与 AI 导演提示词注入
 * @dependencies ../core/constants.js, ../core/utils.js
 * @publicExports unwrapMvuTuple, stripNonNarrativeBlocks, flattenObjectVars, matchSingleSceneCondition,
 *   evaluateTrackSceneRule, normTagText, createPlotDirectorService
 */

import {
  BUILTIN_FOLDERS,
  LEGACY_BUILTIN_REMAP,
  GLOBAL_CHAR_FAV_FOLDER_ID,
  PROMPT_INJECT_ID
} from '../core/constants.js?v=1.2.15';
import {
  isUnsafeObjKey,
  sanitizeBuiltinOverridesMap
} from '../core/utils.js?v=1.2.15';

export function unwrapMvuTuple(arr) {
  if (Array.isArray(arr) && arr.length === 2 && typeof arr[1] === 'string') {
    const v = arr[0];
    if (typeof v === 'number' || typeof v === 'boolean') return { isTuple: true, value: v };
    if (typeof v === 'string') {
      const d = arr[1];
      if (d.length >= 8 || /[\s，。,.、：:;；()（）]/.test(d)) return { isTuple: true, value: v };
      return { isTuple: true, value: v, ambiguousAlt: d };
    }
  }
  return { isTuple: false };
}

export function stripNonNarrativeBlocks(raw) {
  let t = String(raw || '');
  t = t.replace(/<!--[\s\S]*?-->/g, ' ');
  t = t.replace(/<(think|thinking|thought|reasoning|UpdateVariable|StatusPlaceHolderImpl)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  const closeRe = /<\/(?:think|thinking|thought|reasoning)\s*>/gi;
  let lastClose = -1;
  let mm;
  while ((mm = closeRe.exec(t)) !== null) lastClose = closeRe.lastIndex;
  if (lastClose > 0) t = t.slice(lastClose);
  t = t.replace(/<(?:think|thinking|thought|reasoning|UpdateVariable)\b[^>]*>[\s\S]*$/i, ' ');
  return t;
}

export function flattenObjectVars(obj, prefix = '', out = {}) {
  if (!obj || typeof obj !== 'object') return out;
  const keys = Object.keys(obj);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (isUnsafeObjKey(k)) continue;
    const val = obj[k];
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      flattenObjectVars(val, fullKey, out);
    } else if (Array.isArray(val)) {
      const tup = unwrapMvuTuple(val);
      const arrVal = tup.isTuple ? tup.value : val.join(',');
      out[fullKey.toLowerCase()] = arrVal;
      if (out[k.toLowerCase()] === undefined) out[k.toLowerCase()] = arrVal;
      if (tup.ambiguousAlt !== undefined) {
        if (!Object.prototype.hasOwnProperty.call(out, '__alt')) {
          Object.defineProperty(out, '__alt', { value: {}, enumerable: false });
        }
        out.__alt[fullKey.toLowerCase()] = tup.ambiguousAlt;
        if (out.__alt[k.toLowerCase()] === undefined) out.__alt[k.toLowerCase()] = tup.ambiguousAlt;
      }
    } else if (val !== undefined) {
      out[fullKey.toLowerCase()] = val;
      if (out[k.toLowerCase()] === undefined) {
        out[k.toLowerCase()] = val;
      }
    }
  }
  return out;
}

export function matchSingleSceneCondition(condStr, sceneCtx) {
  const cond = String(condStr || '').trim();
  if (!cond) return false;
  const rawTextSource = String(sceneCtx.rawText || sceneCtx.flatText || '');

  const opMatch = cond.match(/^([^><=!~:：]+?)\s*(>=|<=|!=|==|=|>|<|~|:|：)\s*(.+)$/);
  if (opMatch) {
    const rawKey = opMatch[1].trim().toLowerCase();
    const op = opMatch[2];
    const targetRaw = opMatch[3].trim().replace(/^["']|["']$/g, '');

    let actual = sceneCtx.vars[rawKey];
    if (actual === undefined && sceneCtx.vars[opMatch[1].trim()] !== undefined) {
      actual = sceneCtx.vars[opMatch[1].trim()];
    }
    if (actual === undefined) {
      const allKeys = Object.keys(sceneCtx.vars);
      for (let i = 0; i < allKeys.length; i++) {
        if (allKeys[i].toLowerCase().endsWith(`.${rawKey}`)) {
          actual = sceneCtx.vars[allKeys[i]];
          break;
        }
      }
    }

    if (actual === undefined) {
      if (op === ':' || op === '：' || op === '=' || op === '~') {
        const escK = rawKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const escV = targetRaw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`${escK}\\s*[:：=]\\s*[^\\n\\]】]{0,12}${escV}`, 'i');
        return re.test(rawTextSource);
      }
      return false;
    }

    const numActual = Number(actual);
    const numTarget = Number(targetRaw);
    const bothNumeric =
      !Number.isNaN(numActual) &&
      !Number.isNaN(numTarget) &&
      targetRaw !== '' &&
      String(actual).trim() !== '';

    if (op === '>') return bothNumeric && numActual > numTarget;
    if (op === '<') return bothNumeric && numActual < numTarget;
    if (op === '>=') return bothNumeric && numActual >= numTarget;
    if (op === '<=') return bothNumeric && numActual <= numTarget;
    if (op === '!=') {
      return bothNumeric
        ? numActual !== numTarget
        : String(actual).trim().toLowerCase() !== targetRaw.toLowerCase();
    }
    const altVal =
      sceneCtx.vars.__alt && sceneCtx.vars.__alt[rawKey] !== undefined
        ? String(sceneCtx.vars.__alt[rawKey])
        : null;
    if (op === '~' || op === ':' || op === '：') {
      return (
        String(actual).toLowerCase().includes(targetRaw.toLowerCase()) ||
        (altVal !== null && altVal.toLowerCase().includes(targetRaw.toLowerCase()))
      );
    }
    if (bothNumeric) return numActual === numTarget;
    return (
      String(actual).trim().toLowerCase() === targetRaw.toLowerCase() ||
      (altVal !== null && altVal.trim().toLowerCase() === targetRaw.toLowerCase())
    );
  }

  const tokenLow = cond.toLowerCase();
  const vals = Object.values(sceneCtx.vars);
  for (let i = 0; i < vals.length; i++) {
    if (String(vals[i]).toLowerCase().includes(tokenLow)) return true;
  }
  const escCond = cond.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headerRe = new RegExp(`[\\[【(（<][^\\]】)）>\\n]{0,40}${escCond}[^\\]】)）>\\n]{0,40}[\\]】)）>]`, 'i');
  return headerRe.test(rawTextSource);
}

export function evaluateTrackSceneRule(ruleText, sceneCtx) {
  if (!ruleText || !String(ruleText).trim()) return 0;
  const orGroups = String(ruleText)
    .split(/[,，;；\n]+/)
    .map((g) => g.trim())
    .filter(Boolean);
  let bestSpecificity = 0;
  for (let i = 0; i < orGroups.length; i++) {
    const andParts = orGroups[i]
      .split(/\s*(?:\+|&&|&)\s*/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (andParts.length === 0) continue;
    const allMatched = andParts.every((p) => matchSingleSceneCondition(p, sceneCtx));
    if (allMatched && andParts.length > bestSpecificity) {
      bestSpecificity = andParts.length;
    }
  }
  return bestSpecificity;
}

export function normTagText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\[\]【】「」『』()（）<>\s"'“”‘’]+/g, '');
}

export function createPlotDirectorService({
  store,
  getChatContext,
  getEffectivePoolAsync,
  getCharacterTracksAsync,
  isWantPlaying = () => true,
  playTrack,
  onPlayTrack,
  onFloorRollbackNeeded,
  onDecorateChatTags
}) {
  const triggerPlayTrack = playTrack || onPlayTrack;

  function getFolderMetaById(folderId) {
    const st = store.getState();
    const isRetiredFav = folderId === GLOBAL_CHAR_FAV_FOLDER_ID;
    const mapped = isRetiredFav ? 'default' : (LEGACY_BUILTIN_REMAP[folderId] || folderId);
    return (
      (!isRetiredFav && (st.allFolders || []).find((f) => f.id === folderId || f.id === mapped)) ||
      BUILTIN_FOLDERS.find((f) => f.id === mapped) ||
      BUILTIN_FOLDERS[0]
    );
  }

  function getFolderMetaByIdForScope(folderId, scopeKey) {
    const st = store.getState();
    const rawId = folderId || 'default';
    const isRetiredFav = rawId === GLOBAL_CHAR_FAV_FOLDER_ID;
    const mapped = isRetiredFav ? 'default' : (LEGACY_BUILTIN_REMAP[rawId] || rawId);
    const customMatch = isRetiredFav
      ? null
      : (st.allFolders || []).find((f) => !f.builtin && f.id !== GLOBAL_CHAR_FAV_FOLDER_ID && (f.id === rawId || f.id === mapped));
    if (customMatch) return customMatch;
    const baseBuiltin = BUILTIN_FOLDERS.find((b) => b.id === mapped);
    if (baseBuiltin) {
      const effScope = scopeKey || '__GLOBAL__';
      const scopeOvMap =
        st.scopedBuiltinOverridesMap && !isUnsafeObjKey(effScope) && st.scopedBuiltinOverridesMap[effScope]
          ? st.scopedBuiltinOverridesMap[effScope]
          : {};
      const ov = Object.prototype.hasOwnProperty.call(scopeOvMap, baseBuiltin.id) ? scopeOvMap[baseBuiltin.id] : null;
      return ov
        ? Object.assign(
            {},
            baseBuiltin,
            sanitizeBuiltinOverridesMap({ [baseBuiltin.id]: ov })[baseBuiltin.id] || {},
            { id: baseBuiltin.id, builtin: true }
          )
        : baseBuiltin;
    }
    return getFolderMetaById(rawId);
  }

  function clearAiDirectorPrompt() {
    try {
      const ctx = getChatContext();
      if (ctx && typeof ctx.setExtensionPrompt === 'function') {
        ctx.setExtensionPrompt(PROMPT_INJECT_ID, '', 1, 0, false, 0);
      }
    } catch (_) {}
  }

  function syncAiDirectorPrompt(bgmPool) {
    clearAiDirectorPrompt();
    const st = store.getState();
    if (!st.settings.enableAiTagInject) return;
    if (!bgmPool || bgmPool.length === 0) return;

    const ctx = getChatContext();
    if (!ctx || typeof ctx.setExtensionPrompt !== 'function') return;

    const CAP = 60;
    const sanitizePromptToken = (s, maxLen = 40) =>
      String(s || '')
        .replace(/[\r\n\t\u0000-\u001f\[\]【】「」『』<>()（）]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen) || '未命名';

    const bgmStr = bgmPool
      .slice(0, CAP)
      .map((t) => {
        const fMeta = getFolderMetaByIdForScope(t.mood || 'default', t.charKey || '__GLOBAL__');
        return `「${sanitizePromptToken(t.title, 42)}」(${sanitizePromptToken(fMeta.label, 20)})`;
      })
      .join('、');

    let more = '';
    if (bgmPool.length > CAP) {
      const cats = [];
      bgmPool.forEach((t) => {
        const lb = sanitizePromptToken(getFolderMetaByIdForScope(t.mood || 'default', t.charKey || '__GLOBAL__').label, 20);
        if (!cats.includes(lb)) cats.push(lb);
      });
      more = `（另有 ${bgmPool.length - CAP} 首未列出，也可直接写分类名，如 [BGM: ${cats[0] || '日常'}]）`;
    }

    const promptText = `[动态配乐导演指令：当前可用BGM曲目为：${bgmStr}${more}。当剧情氛围发生明显转变时，请在回复末尾附上 [BGM: 曲目名] 切换背景音乐；若氛围未变则无需附带标签。]`;
    try {
      ctx.setExtensionPrompt(PROMPT_INJECT_ID, promptText, 1, 0, false, 0);
    } catch (_) {}
  }

  function findTrackByWantedTag(pool, wanted) {
    const w = normTagText(wanted);
    if (!w || !Array.isArray(pool)) return null;
    const exact = pool.find((t) => normTagText(t.title) === w);
    if (exact) return exact;
    if (w.length >= 2) {
      const contains = pool
        .filter((t) => {
          const tl = normTagText(t.title);
          return tl.length >= 2 && tl.includes(w);
        })
        .sort((a, b) => String(a.title).length - String(b.title).length);
      if (contains.length > 0) return contains[0];

      const inside = pool
        .filter((t) => {
          const tl = normTagText(t.title);
          return tl.length >= 2 && w.includes(tl);
        })
        .sort((a, b) => String(b.title).length - String(a.title).length);
      if (inside.length > 0) return inside[0];
    }
    const cat = pool.filter((t) => {
      const lbl = normTagText(getFolderMetaByIdForScope(t.mood || 'default', t.charKey || '__GLOBAL__').label);
      return (w.length >= 2 && lbl.includes(w)) || normTagText(t.mood) === w;
    });
    if (cat.length === 0) return null;
    const stNow = store.getState();
    const curPlaying = stNow.currentTrack;
    if (curPlaying && stNow.isPlaying) {
      const keepCur = cat.find((t) => t && t.id === curPlaying.id);
      if (keepCur) return keepCur;
    }
    return cat[Math.floor(Math.random() * cat.length)];
  }

  function collectMvuAndSceneContext(latestRawText) {
    const varMap = {};
    try {
      const ctx = getChatContext();
      if (ctx && ctx.chatMetadata && typeof ctx.chatMetadata.variables === 'object') {
        flattenObjectVars(ctx.chatMetadata.variables, '', varMap);
      }
      if (ctx && Array.isArray(ctx.chat) && ctx.chat.length > 0) {
        for (let ci = ctx.chat.length - 1; ci >= 0; ci--) {
          const msg = ctx.chat[ci];
          if (msg && msg.variables) {
            const swipeId = msg.swipe_id || 0;
            const vObj = Array.isArray(msg.variables) ? msg.variables[swipeId] : msg.variables;
            if (vObj && typeof vObj === 'object') {
              flattenObjectVars(vObj, '', varMap);
              if (vObj.stat_data && typeof vObj.stat_data === 'object') {
                flattenObjectVars(vObj.stat_data, '', varMap);
              }
              break;
            }
          }
        }
      }
    } catch (_) {}

    const text = String(latestRawText || '');
    const kvRegex = /(?:^|[\s\[【(（|｜;；,，])(时间|时段|地点|场景|位置|天气|状态|心情|time|location|place|weather|scene|mood)\s*[:：]\s*([^\]】)）|｜;；,，\n<]{1,24})/gi;
    let m;
    while ((m = kvRegex.exec(text)) !== null) {
      varMap[m[1].trim().toLowerCase()] = m[2].trim();
    }
    return { vars: varMap, rawText: text };
  }

  async function evaluatePlotText(rawInputText) {
    if (!rawInputText || typeof rawInputText !== 'string') return false;
    const st = store.getState();
    // 单曲循环严格锁歌与手动暂停锁：只要用户已暂停或未处于期望播放态，忽略一切自动剧情/状态栏/关键词切歌
    if (st.settings && st.settings.loopMode === 'single' && st.currentTrack) return false;
    if (!isWantPlaying()) return false;

    const rawText = stripNonNarrativeBlocks(rawInputText);
    if (!rawText.trim()) return false;

    const pool = await getEffectivePoolAsync();
    if (pool.length === 0) return false;

    // 1. 显式 [BGM: xxx] / 【BGM: xxx】 / <bgm>xxx</bgm> 或 [BGM_MOOD: xxx] 标签
    const bgmTag = rawText.match(
      /(?:\[BGM(?:_MOOD)?\s*[:：]\s*([^\]\n]+)\]|【BGM(?:_MOOD)?\s*[:：]\s*([^】\n]+)】|<bgm>\s*([^<\n]+)\s*<\/bgm>)/i
    );
    if (bgmTag) {
      const wanted = (bgmTag[1] || bgmTag[2] || bgmTag[3] || '').trim().toLowerCase();
      if (wanted && !/^(stop|off|none|无|静音|停止|关闭)$/.test(wanted)) {
        let matched = findTrackByWantedTag(pool, wanted);
        if (!matched && typeof getCharacterTracksAsync === 'function') {
          const charFallbackPool = await getCharacterTracksAsync();
          if (Array.isArray(charFallbackPool) && charFallbackPool.length > 0) {
            matched = findTrackByWantedTag(charFallbackPool, wanted);
          }
        }
        if (matched && triggerPlayTrack) {
          await triggerPlayTrack(matched, '剧情指令');
          return true;
        }
      }
    }

    // 2. 状态栏 / MVU 变量规则联动
    if (st.settings.enableSceneMvuSync) {
      const sceneCtx = collectMvuAndSceneContext(rawText);
      let bestRuleTrack = null;
      let bestSpec = 0;
      for (let i = 0; i < pool.length; i++) {
        const spec = evaluateTrackSceneRule(pool[i].sceneRule, sceneCtx);
        if (spec > bestSpec) {
          bestSpec = spec;
          bestRuleTrack = pool[i];
        }
      }
      if (bestRuleTrack && triggerPlayTrack) {
        await triggerPlayTrack(bestRuleTrack, '状态栏联动');
        return true;
      }
    }

    // 3. 零 Token 关键词情绪感应
    if (!st.settings.enableKeywordSwitch) return false;
    const cleanTextLow = rawText.replace(/<[^>]+>/g, ' ').toLowerCase();
    const threshold = Math.max(1, Number(st.settings.keywordThreshold) || 2);

    let bestTrack = null;
    let bestScore = 0;
    for (let i = 0; i < pool.length; i++) {
      const trk = pool[i];
      if (!trk.keywords) continue;
      const words = String(trk.keywords)
        .split(/[,，、;\n]+/)
        .map((w) => w.trim())
        .filter(Boolean);
      let score = 0;
      for (let j = 0; j < words.length; j++) {
        if (cleanTextLow.includes(words[j].toLowerCase())) score++;
      }
      if (score >= threshold && score > bestScore) {
        bestScore = score;
        bestTrack = trk;
      }
    }

    if (bestTrack && triggerPlayTrack) {
      const curSt = store.getState();
      if (curSt.currentTrack && curSt.currentTrack.id === bestTrack.id && curSt.isPlaying) return false;
      if (
        curSt.currentTrack &&
        (curSt.currentTrack.mood || 'default') === (bestTrack.mood || 'default') &&
        curSt.isPlaying
      ) {
        const curWords = String(curSt.currentTrack.keywords || '')
          .split(/[,，、;\n]+/)
          .map((w) => w.trim())
          .filter(Boolean);
        let curScore = 0;
        for (let k = 0; k < curWords.length; k++) {
          if (cleanTextLow.includes(curWords[k].toLowerCase())) curScore++;
        }
        if (curScore >= bestScore) return false;
      }
      const fMeta = getFolderMetaByIdForScope(bestTrack.mood || 'default', bestTrack.charKey || '__GLOBAL__');
      await triggerPlayTrack(bestTrack, `剧情感应 · ${fMeta.label}`);
      return true;
    }

    return false;
  }

  async function inspectLatestMessageAndSwitch() {
    try {
      if (onDecorateChatTags) onDecorateChatTags();
      const ctx = getChatContext();
      const st = store.getState();
      if (ctx && Array.isArray(ctx.chat)) {
        if (ctx.chat.length < st.lastKnownMsgCount && onFloorRollbackNeeded) {
          await onFloorRollbackNeeded();
          return;
        }
        store.setState({ lastKnownMsgCount: ctx.chat.length }, 'plot:msg_count');
      }

      let lastAiIdx = -1;
      if (ctx && Array.isArray(ctx.chat)) {
        for (let ci = ctx.chat.length - 1; ci >= 0; ci--) {
          const cm = ctx.chat[ci];
          if (cm && !cm.is_user && !cm.is_system) {
            lastAiIdx = ci;
            break;
          }
        }
      }
      if (lastAiIdx >= 0) {
        const last = ctx.chat[lastAiIdx];
        if (last && last.mes) await evaluatePlotText(last.mes);
      }
    } catch (err) {
      console.warn('[苹果喵音乐盒] 读取最新楼层失败:', err);
    }
  }

  return {
    getFolderMetaById,
    getFolderMetaByIdForScope,
    clearAiDirectorPrompt,
    syncAiDirectorPrompt,
    findTrackByWantedTag,
    collectMvuAndSceneContext,
    evaluatePlotText,
    inspectLatestMessageAndSwitch
  };
}
